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
  mergeConnectedLines,
  pruneDeadEndStubs,
  compactRouteLines,
  splitAntimeridian,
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
    assert.equal(routes['alpha-oil-pipeline-xx'].lines.length, 1, 'contiguous override segments stitch into one continuous polyline');
    assert.ok(routes['alpha-oil-pipeline-xx'].lines[0].length >= 4);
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
    const connected = {
      type: 'Feature',
      properties: { ProjectID: 'P1', PipelineName: 'Alpha Oil Pipeline', SegmentName: '', RouteAccuracy: 'high', LengthMergedKm: '100' },
      geometry: { type: 'MultiLineString', coordinates: [[[20, 10], [20.5, 11]], [[20.5, 11], [21, 11]]] },
    };
    const res1 = matchRoutes([connected], [entry()]);
    assert.equal(res1.stats.straightOnly, 0);
    assert.equal(res1.routes['alpha-oil-pipeline-xx'].lines.length, 1);
    assert.deepEqual(res1.routes['alpha-oil-pipeline-xx'].lines[0], [[20, 10], [20.5, 11], [21, 11]]);

    const disconnected = {
      ...connected,
      geometry: { type: 'MultiLineString', coordinates: [[[20, 10], [20.5, 11]], [[20.6, 11], [21, 11]]] },
    };
    const res2 = matchRoutes([disconnected], [entry()]);
    assert.equal(res2.stats.straightOnly, 0);
    assert.equal(res2.routes['alpha-oil-pipeline-xx'].lines.length, 2);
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

  test('reach is measured to published segments so a simplified straight stretch through an endpoint still passes', () => {
    const f = {
      type: 'Feature',
      properties: { ProjectID: 'PSEG', PipelineName: 'Long Straight', SegmentName: '', RouteAccuracy: 'high', LengthMergedKm: '660' },
      geometry: { type: 'LineString', coordinates: [[0, 0], [2, 0], [4, 0], [4, 2]] },
    };
    const regEntry = entry({
      id: 'long-straight',
      name: 'Long Straight',
      lengthKm: 660,
      startPoint: { lat: 0, lon: 2 },
      endPoint: { lat: 2, lon: 4 },
    });
    const { routes, stats, overrideChecks } = matchRoutes([f], [regEntry], { 'long-straight': ['PSEG'] });
    assert.equal(stats.overrideTooFar, 0);
    assert.ok(routes['long-straight'], 'route retained even after collinear vertex (2,0) is simplified away');
    assert.equal(overrideChecks['long-straight'].endErrKm, 0);
  });

  test('rejects a route when compaction prunes the short segment reaching a registry end point', () => {
    /** @type {Array<Array<[number, number]>>} */
    const coords = Array.from({ length: 31 }, (_, i) => [[i + 1, 0], [i + 1, 0.5], [i + 1, 1]]);
    // Attached ~4 km dead-end stub branching from the T-junction [31, 0.5] to [31.036, 0.5].
    // Before pruning, endPoint [31.93, 0.5] sits ~99.4 km from the stub tip (inside 100 km);
    // once pruning removes the stub, reach grows to ~103.4 km (past both 100 km and 102 km gates).
    coords.push([[31, 0.5], [31.036, 0.5]]);
    const f = {
      type: 'Feature',
      properties: { ProjectID: 'PDENSE', PipelineName: 'Dense Net', SegmentName: '', RouteAccuracy: 'high', LengthMergedKm: '3500' },
      geometry: { type: 'MultiLineString', coordinates: coords },
    };
    const regEntry = entry({
      id: 'dense-net',
      name: 'Dense Net',
      lengthKm: 3500,
      startPoint: { lat: 0, lon: 1 },
      endPoint: { lat: 0.5, lon: 31.93 },
    });

    const curated = matchRoutes([f], [regEntry], { 'dense-net': ['PDENSE'] });
    assert.deepEqual(curated.routes, {}, 'curated route must be rejected after compaction drops the endpoint segment');
    assert.equal(curated.stats.overrideTooFar, 1);
    assert.ok(curated.overridesTooFar['dense-net'] > LOOSE_ENDPOINT_TOLERANCE_KM);

    const named = matchRoutes([f], [regEntry]);
    assert.deepEqual(named.routes, {}, 'name-matched route must also be rejected when compaction breaks reach');
    assert.equal(named.stats.rejectedByEndpoints, 1);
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
  test('a zero-length step mid-line is skipped without splitting the line', () => {
    assert.deepEqual(dropRepeatedSegments([[[0, 0], [1, 0], [1, 0], [2, 1]]]), [[[0, 0], [1, 0], [2, 1]]]);
  });
  test('with decimals, compares segments at that precision', () => {
    const out = dropRepeatedSegments([[[0, 0], [1, 1]], [[0.000001, 0], [1, 1.000001]], [[1, 1], [2, 0]]], 5);
    assert.deepEqual(out, [[[0, 0], [1, 1]], [[1, 1], [2, 0]]]);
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

  test('marks the lines of a GEM section inside its curated multi-segment route', () => {
    const ownSegment = feature({ ProjectID: 'P1', PipelineName: 'Alpha Oil Pipeline', RouteAccuracy: 'low' }, bentLine(20, 10, 20.5, 10.5));
    const otherSegment = feature({ ProjectID: 'P2', PipelineName: 'Other Segment' }, bentLine(20.5, 10.5, 21, 11));
    const section = entry({ id: 'alpha-oil-pipeline-xx', lengthKm: 50, endPoint: { lat: 10.5, lon: 20.5 } });
    const { routes, duplicates } = matchRoutes([ownSegment, otherSegment], [section, curated], { alpha: ['P1', 'P2'] });
    assert.deepEqual(duplicates, { 'alpha-oil-pipeline-xx': 'alpha' });
    const route = routes.alpha;
    const range = route.sections?.['alpha-oil-pipeline-xx'];
    assert.ok(range, 'the section is recorded on the curated route');
    assert.equal(range.accuracy, 'low', 'the section carries its own project grade');
    const inside = route.lines.slice(range.start, range.end);
    const outside = [...route.lines.slice(0, range.start), ...route.lines.slice(range.end)];
    assert.ok(inside.length > 0 && outside.length > 0);
    assert.ok(inside.flat().every(([lon]) => lon <= 20.5 + 1e-9), 'section lines come from its own project only');
    assert.ok(outside.flat().every(([lon]) => lon >= 20.5 - 1e-9), 'the rest of the route excludes the section');
  });

  test('a section shared by two curated routes is recorded on both', () => {
    // Druzhba north and south both start on the same Kuibyshev-Unecha-Mozyr trunk (#12322).
    const trunk = feature({ ProjectID: 'P1', PipelineName: 'Alpha Oil Pipeline', RouteAccuracy: 'low' }, bentLine(20, 10, 20.5, 10.5));
    const northLeg = feature({ ProjectID: 'P2', PipelineName: 'North Leg' }, bentLine(20.5, 10.5, 21, 11));
    const southLeg = feature({ ProjectID: 'P3', PipelineName: 'South Leg' }, bentLine(20.5, 10.5, 21, 10));
    const section = entry({ id: 'alpha-oil-pipeline-xx', lengthKm: 50, endPoint: { lat: 10.5, lon: 20.5 } });
    const south = entry({ id: 'beta', name: 'Beta (curated name)', endPoint: { lat: 10, lon: 21 } });
    const { routes, duplicates } = matchRoutes([trunk, northLeg, southLeg], [section, curated, south], { alpha: ['P1', 'P2'], beta: ['P1', 'P3'] });
    assert.deepEqual(duplicates, { 'alpha-oil-pipeline-xx': 'alpha' });
    for (const id of ['alpha', 'beta']) {
      const route = routes[id];
      const range = route.sections?.['alpha-oil-pipeline-xx'];
      assert.ok(range, `the section is recorded on ${id}`);
      assert.equal(range.accuracy, 'low');
      const inside = route.lines.slice(range.start, range.end);
      const outside = [...route.lines.slice(0, range.start), ...route.lines.slice(range.end)];
      assert.ok(inside.length > 0 && outside.length > 0);
      assert.ok(inside.flat().every(([lon]) => lon <= 20.5 + 1e-9), `${id} section lines come from the trunk only`);
      assert.ok(outside.flat().every(([lon]) => lon >= 20.5 - 1e-9), `the rest of ${id} excludes the trunk`);
    }
  });

  test('reports a shared section that one of its curated routes could not mark', () => {
    // South's own project already carries the trunk, so the section adds no lines there and
    // gets no range: the map could not skip it on south when it splits from north.
    const trunkLine = bentLine(20, 10, 20.5, 10.5);
    const trunk = feature({ ProjectID: 'P1', PipelineName: 'Alpha Oil Pipeline' }, trunkLine);
    const northLeg = feature({ ProjectID: 'P2', PipelineName: 'North Leg' }, bentLine(20.5, 10.5, 21, 11));
    const southLeg = { type: 'Feature', properties: { ProjectID: 'P3', PipelineName: 'South Leg', RouteAccuracy: 'high', LengthMergedKm: '200' },
      geometry: { type: 'MultiLineString', coordinates: [trunkLine, bentLine(20.5, 10.5, 21, 10)] } };
    const section = entry({ id: 'alpha-oil-pipeline-xx', lengthKm: 50, endPoint: { lat: 10.5, lon: 20.5 } });
    const south = entry({ id: 'beta', name: 'Beta (curated name)', endPoint: { lat: 10, lon: 21 } });
    const { routes, sectionsNotMarked } = matchRoutes([trunk, northLeg, southLeg], [section, curated, south], { alpha: ['P1', 'P2'], beta: ['P1', 'P3'] });
    assert.ok(routes.alpha.sections?.['alpha-oil-pipeline-xx'], 'north marks the section');
    assert.equal(routes.beta.sections?.['alpha-oil-pipeline-xx'], undefined, 'south has no range for it');
    assert.deepEqual(sectionsNotMarked, { 'alpha-oil-pipeline-xx': ['beta'] });
  });

  test('reports no unmarked sections when every curated route marks its shared section', () => {
    const trunk = feature({ ProjectID: 'P1', PipelineName: 'Alpha Oil Pipeline' }, bentLine(20, 10, 20.5, 10.5));
    const northLeg = feature({ ProjectID: 'P2', PipelineName: 'North Leg' }, bentLine(20.5, 10.5, 21, 11));
    const southLeg = feature({ ProjectID: 'P3', PipelineName: 'South Leg' }, bentLine(20.5, 10.5, 21, 10));
    const section = entry({ id: 'alpha-oil-pipeline-xx', lengthKm: 50, endPoint: { lat: 10.5, lon: 20.5 } });
    const south = entry({ id: 'beta', name: 'Beta (curated name)', endPoint: { lat: 10, lon: 21 } });
    const { sectionsNotMarked } = matchRoutes([trunk, northLeg, southLeg], [section, curated, south], { alpha: ['P1', 'P2'], beta: ['P1', 'P3'] });
    assert.deepEqual(sectionsNotMarked, {});
  });

  test('a section that joins the rest of its route mid-line stays attached to it', () => {
    // The trunk's junction vertex bends less than the simplify tolerance, so compacting the
    // trunk on its own would drop it and leave the section ~1 km off the trunk.
    const trunk = feature({ ProjectID: 'P2', PipelineName: 'Trunk' }, [[-1, 0], [0, 0.009], [1, 0]]);
    const branch = feature({ ProjectID: 'P1', PipelineName: 'Alpha Oil Pipeline' }, [[0, 0.009], [0, 0.5]]);
    const section = entry({ id: 'alpha-oil-pipeline-xx', startPoint: { lat: 0.009, lon: 0 }, endPoint: { lat: 0.5, lon: 0 } });
    const owner = entry({ id: 'alpha', name: 'Alpha (curated name)', startPoint: { lat: 0, lon: -1 }, endPoint: { lat: 0, lon: 1 } });
    const { routes } = matchRoutes([trunk, branch], [section, owner], { alpha: ['P1', 'P2'] });
    const route = routes.alpha;
    const range = route.sections?.['alpha-oil-pipeline-xx'];
    assert.ok(range, 'the branch is recorded as a section');
    const restKeys = new Set([...route.lines.slice(0, range.start), ...route.lines.slice(range.end)].flat().map((p) => p.join(',')));
    const sectionEnds = route.lines.slice(range.start, range.end).flatMap((l) => [l[0], l.at(-1)]);
    assert.ok(sectionEnds.some((p) => restKeys.has(p.join(','))), 'the section shares its junction vertex with the rest of the route');
  });

  test('a short bridge to a section is not pruned as a dead-end stub', () => {
    // Dense network: the trunk, a ~2 km bridge to the section, and 31 separate one-degree lines.
    // Compacting the trunk's project alone would see the bridge free at the section's end.
    const isolated = Array.from({ length: 31 }, (_, i) => [[10 + i * 2, 10], [11 + i * 2, 10]]);
    const rest = { type: 'Feature', properties: { ProjectID: 'P2', PipelineName: 'Trunk', RouteAccuracy: 'high', LengthMergedKm: '3000' },
      geometry: { type: 'MultiLineString', coordinates: [[[-1, 0], [0, 0], [1, 0]], [[0, 0], [0, 0.02]], ...isolated] } };
    const branch = feature({ ProjectID: 'P1', PipelineName: 'Alpha Oil Pipeline' }, [[-1, 0.02], [0, 0.02], [1, 0.02]]);
    const section = entry({ id: 'alpha-oil-pipeline-xx', startPoint: { lat: 0.02, lon: -1 }, endPoint: { lat: 0.02, lon: 1 } });
    const owner = entry({ id: 'alpha', name: 'Alpha (curated name)', startPoint: { lat: 0, lon: -1 }, endPoint: { lat: 0, lon: 1 } });
    const { routes } = matchRoutes([rest, branch], [section, owner], { alpha: ['P1', 'P2'] });
    assert.ok(routes.alpha.sections?.['alpha-oil-pipeline-xx'], 'the branch is recorded as a section');
    const hasBridge = routes.alpha.lines.some((l) => l.some((p, i) => i > 0 && [p, l[i - 1]].every(([lon]) => lon === 0) && new Set([p[1], l[i - 1][1]]).has(0.02)));
    assert.ok(hasBridge, 'the bridge between the trunk and the section is kept');
  });

  test('a single-project curated route records no sections', () => {
    const { routes } = matchRoutes([feature({ ProjectID: 'P1' }, line)], [gemCopy, curated], { alpha: ['P1'] });
    assert.equal(routes.alpha.sections, undefined);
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

describe('mergeConnectedLines and pruneDeadEndStubs', () => {
  test('stitches shapefile-exploded 2-vertex segments regardless of orientation', () => {
    const segs = [
      [[1, 0], [2, 0]],
      [[3, 0], [2, 0]], // reversed
      [[0, 0], [1, 0]],
    ];
    const merged = mergeConnectedLines(segs, 5);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].length, 4);
    assert.deepEqual(merged[0][0], [0, 0]);
    assert.deepEqual(merged[0].at(-1), [3, 0]);
  });

  test('continues straight trunk through a T-junction and keeps the perpendicular branch separate', () => {
    const segs = [
      [[0, 0], [1, 0]],
      [[1, 0], [2, 0]],
      [[1, 0], [1, 0.5]], // 90-degree branch
    ];
    const merged = mergeConnectedLines(segs, 5);
    assert.equal(merged.length, 2);
    const trunk = merged.find((l) => l.length === 3);
    const branch = merged.find((l) => l.length === 2);
    assert.ok(trunk, 'trunk continues straight through T-junction');
    assert.ok(branch, 'perpendicular side branch stays separate');
  });

  test('handles a 10,000-segment exploded chain quickly and simplifies it cleanly', () => {
    /** @type {Array<Array<[number, number]>>} */
    const segs = Array.from({ length: 10_000 }, (_, i) => [
      [20 + i * 0.0001, 10 + Math.sin((i / 10_000) * Math.PI) * 0.5],
      [20 + (i + 1) * 0.0001, 10 + Math.sin(((i + 1) / 10_000) * Math.PI) * 0.5],
    ]);
    const compacted = compactRouteLines(segs);
    assert.equal(compacted.length, 1);
    assert.ok(compacted[0].length < 50, `expected <50 simplified vertices, got ${compacted[0].length}`);
  });

  test('compactRouteLines peels short dead-end twigs on dense networks without breaking interior bridges', () => {
    // Build a dense synthetic network (>30 lines, >=200 km): two straight parallel trunks,
    // a 2.2 km interior bridge between straight sections, and 32 tiny 1 km dead-end spurs
    // (including dense multi-vertex tips inside one rounded grid cell).
    /** @type {Array<Array<[number, number]>>} */
    const lines = [
      [[0, 0], [1, 0], [2, 0], [3, 0]], // ~333 km straight trunk
      [[0, 0.02], [1, 0.02], [2, 0.02], [3, 0.02]], // parallel ~333 km straight trunk
      [[1, 0], [1, 0.02]], // ~2.2 km interior bridge connecting straight trunk interiors
    ];
    for (let i = 1; i <= 32; i++) {
      const x = +(0.05 * i).toFixed(3);
      lines.push([[x, 0], [x, -0.0091], [x, -0.0094]]); // ~1.0 km dead-end twig with clustered tip vertices
    }
    const compacted = compactRouteLines(lines);
    assert.ok(compacted.length < 10, `expected dead-end twigs pruned, got ${compacted.length} lines`);
    // The 2.2 km interior bridge (1,0)->(1,0.02) connects two straight trunks so it must survive
    // the full compactRouteLines() pipeline, not just pruneDeadEndStubs() in isolation.
    const hasBridge = compacted.some((l) =>
      l.some((p) => p[0] === 1 && p[1] === 0) && l.some((p) => p[0] === 1 && p[1] === 0.02),
    );
    assert.ok(hasBridge, 'interior bridge between straight trunks must survive compactRouteLines()');
  });

  test('pruneDeadEndStubs preserves short closed loops on dense networks', () => {
    /** @type {Array<Array<[number, number]>>} */
    const loop = [[0, 80], [0.04, 80], [0.04, 80.012], [0, 80.012], [0, 80]]; // ~4.2 km closed ring
    /** @type {Array<Array<[number, number]>>} */
    const lines = [loop];
    for (let i = 1; i <= 31; i++) {
      lines.push([[i, 0], [i, 1]]); // 31 disjoint ~111 km lines
    }
    const compacted = compactRouteLines(lines);
    const hasLoop = compacted.some((l) => l.length >= 4 && l[0][1] === 80 && l.at(-1)?.[1] === 80);
    assert.ok(hasLoop, 'closed loop must not be classified as a dead-end leaf');
  });

  test('compactRouteLines pins shared junction vertices during simplification so branches stay attached', () => {
    /** @type {Array<Array<[number, number]>>} */
    const lines = [
      [[-1, 0], [0, 0.009]],
      [[0, 0.009], [1, 0]],
      [[0, 0.009], [0, 0.1]],
    ];
    const compacted = compactRouteLines(lines);
    const trunk = compacted.find((l) => l.some((p) => p[0] === -1) && l.some((p) => p[0] === 1));
    assert.ok(trunk, 'trunk stitched across junction');
    assert.ok(
      trunk.some((p) => p[0] === 0 && p[1] === 0.009),
      'shared junction vertex [0, 0.009] must stay pinned on the simplified trunk',
    );
  });

  test('pruneDeadEndStubs leaves small networks untouched', () => {
    const small = [[[0, 0], [1, 0]], [[1, 0], [1, 0.01]]];
    assert.deepEqual(pruneDeadEndStubs(small, 5), small);
  });

  test('pruneDeadEndStubs leaves a many-line network under the total-length floor untouched', () => {
    // 31 ~1 km stubs attached along a trunk pass the line-count gate; only total length decides.
    const stubs = Array.from({ length: 31 }, (_, i) => {
      const x = +(0.04 * (i + 1)).toFixed(3);
      return [[x, 0], [x, 0.009]];
    });
    const trunk = (km) => [[0, 0], [km / 111.2, 0]];
    const short = [trunk(150), ...stubs];
    assert.deepEqual(pruneDeadEndStubs(short, 5), short, 'about 181 km in all: under the 200 km floor');
    const long = [trunk(250), ...stubs];
    assert.deepEqual(pruneDeadEndStubs(long, 5), [trunk(250)], 'about 281 km in all: stubs are pruned');
  });

  test('pruneDeadEndStubs preserves short bridges and interior pieces across grid boundaries and minor gaps', () => {
    /** @type {Array<Array<[number, number]>>} */
    const lines = [
      [[0, 0], [2, 0]], // ~222 km trunk A
      // 8 m grid-boundary split across .0005 and 150 m gap at the far end of a ~3 km interior piece:
      [[2.00007, 0], [2.027, 0]],
      [[2.0283, 0], [4, 0]], // ~219 km trunk B
      // Isolated ~2 km corridor segment disconnected at both ends (>2 km from everything):
      [[10, 10], [10.018, 10]],
      // Genuine short (<0.5 km) perpendicular dead-end twig attached to trunk A:
      [[1, 0], [1, 0.0025]],
    ];
    for (let i = 1; i <= 30; i++) {
      const x = +(0.05 * i).toFixed(3);
      lines.push([[x, 0], [x, -0.01]]); // genuine ~1.1 km dead-end twigs
    }
    const out = compactRouteLines(lines);
    assert.ok(
      out.some((l) => l.some((p) => p[0] > 2.005 && p[0] < 2.028)),
      'interior piece bounded by tiny grid/station gaps must not be pruned',
    );
    assert.ok(
      out.some((l) => l.some((p) => p[0] >= 10 && p[1] === 10)),
      'isolated corridor segment disconnected at both ends must not be pruned',
    );
    assert.ok(
      !out.some((l) => l.some((p) => p[0] === 1 && p[1] > 0.001)),
      'short (<0.5 km) perpendicular dead-end twig should still be pruned',
    );
  });

  test('a section compacted apart prunes only when its whole route would', () => {
    // The rest of the route is 31 contiguous edges of one line; compacted with the section it
    // is three lines, below the density floor, so a section's short branch must survive too.
    /** @type {Array<Array<[number, number]>>} */
    const rest = Array.from({ length: 31 }, (_, i) => [[i / 10, 0], [(i + 1) / 10, 0]]);
    /** @type {Array<Array<[number, number]>>} */
    const section = [[[0.15, 0], [0.15, 0.02]], [[10, 10], [10.1, 10]]];
    const keepsBranch = (/** @type {Array<Array<[number, number]>>} */ out) =>
      out.some((l) => l.some((p) => p[0] === 0.15 && p[1] === 0.02));
    assert.ok(keepsBranch(compactRouteLines([...rest, ...section])), 'the whole route keeps the branch');
    assert.ok(keepsBranch(compactRouteLines(section, rest)), 'the section compacted apart keeps the branch');
  });

  test('a section compacted apart prunes a stub its whole route would prune', () => {
    // The section's trunk edges meet the rest of the route at a junction, so the whole route
    // counts them separately: 31 lines, above the density floor, and the short twig goes.
    /** @type {Array<Array<[number, number]>>} */
    const section = [
      [[-1, 0], [0, 0]], [[0, 0], [1, 0]], [[0.5, 0], [0.5, 0.02]],
      ...Array.from({ length: 27 }, (_, i) => /** @type {Array<[number, number]>} */ ([[10 + 2 * i, 10], [11 + 2 * i, 10]])),
    ];
    /** @type {Array<Array<[number, number]>>} */
    const rest = [[[0, 0], [0, 0.5]], [[0, 0.5], [0, 1]]];
    const keepsTwig = (/** @type {Array<Array<[number, number]>>} */ out) =>
      out.some((l) => l.some((p) => p[0] === 0.5 && p[1] === 0.02));
    assert.ok(!keepsTwig(compactRouteLines([...section, ...rest])), 'the whole route prunes the twig');
    assert.ok(!keepsTwig(compactRouteLines(section, rest)), 'the section compacted apart prunes the twig');
  });

  test('a section compacted apart prunes an acute twig on an exploded anchor trunk', () => {
    // Raw 2-vertex segments in `rest` form one trunk. Without degree-2 merging `anchors`,
    // an adjacent segment of the same trunk appears as a separate polyline and anchors the twig tip.
    /** @type {Array<Array<[number, number]>>} */
    const trunkSegs = Array.from({ length: 20 }, (_, i) => [[i * 0.002, 0], [(i + 1) * 0.002, 0]]);
    /** @type {Array<Array<[number, number]>>} */
    const isolated = Array.from({ length: 35 }, (_, i) => [[10 + i * 2, 10], [11 + i * 2, 10]]);
    const rest = [...trunkSegs, ...isolated];
    /** @type {Array<Array<[number, number]>>} */
    const section = [[[0.004, 0], [0.013, 0.0024]], [[-5, -5], [-4, -5]]];
    const keepsTwig = (/** @type {Array<Array<[number, number]>>} */ out) =>
      out.some((l) => l.some((p) => p[0] === 0.013 && p[1] === 0.002));
    assert.ok(!keepsTwig(compactRouteLines([...rest, ...section])), 'the whole route prunes the acute twig');
    assert.ok(!keepsTwig(compactRouteLines(section, rest)), 'the section compacted apart prunes the acute twig');
  });

  test('repeated raw anchor segments do not inflate total network length past the pruning floor', () => {
    // 35 short lines (~38 km) plus a ~100 km trunk sit below the 200 km floor; repeating the
    // raw anchor segments four times pushes raw length past 200 km but leaves unique length under it.
    /** @type {Array<Array<[number, number]>>} */
    const tinySegs = Array.from({ length: 35 }, (_, i) => [[10 + i, 10], [10 + i + 0.01, 10]]);
    const rest = [...tinySegs, ...tinySegs, ...tinySegs, ...tinySegs];
    /** @type {Array<Array<[number, number]>>} */
    const section = [[[0, 0], [0.9, 0]], [[0.45, 0], [0.45, 0.02]]];
    const keepsTwig = (/** @type {Array<Array<[number, number]>>} */ out) =>
      out.some((l) => l.some((p) => p[0] === 0.45 && p[1] === 0.02));
    assert.ok(keepsTwig(compactRouteLines([...rest, ...section])), 'the whole route keeps the twig under 200 km');
    assert.ok(keepsTwig(compactRouteLines(section, rest)), 'the section compacted apart keeps the twig under 200 km');
  });

  test('merging anchor lines preserves junctions where the section meets them', () => {
    // Two anchor segments meet a branch of `section` at [-0.01, 0.008], so whole-route compaction
    // keeps the upper horizontal line separate and retains the short bridge whose tip sits 0.33 km
    // from it. Merging anchors without blocking `section` vertices would fold the upper line into
    // the anchor touching the bridge start and prune the bridge.
    /** @type {Array<Array<[number, number]>>} */
    const isolated = Array.from({ length: 35 }, (_, i) => [[10 + i * 2, 10], [11 + i * 2, 10]]);
    /** @type {Array<Array<[number, number]>>} */
    const rest = [
      [[-0.01, 0], [0, 0]],
      [[0, 0], [-0.01, 0.008]],
      [[-0.01, 0.008], [0.05, 0.008]],
      ...isolated,
    ];
    /** @type {Array<Array<[number, number]>>} */
    const section = [
      [[0, 0], [0.006, 0.005]],
      [[-0.01, 0.008], [-0.01, 0.1]],
      [[-5, -5], [-4, -5]],
    ];
    const keepsBridge = (/** @type {Array<Array<[number, number]>>} */ out) =>
      out.some((l) => l.some((p) => p[0] === 0.006 && p[1] === 0.005));
    assert.ok(keepsBridge(compactRouteLines([...section, ...rest])), 'the whole route keeps the bridge');
    assert.ok(keepsBridge(compactRouteLines(section, rest)), 'the section compacted apart keeps the bridge');
  });
});

describe('antimeridian (180° meridian) handling', () => {
  test('splitAntimeridian splits eastbound and westbound crossings cleanly at ±180°', () => {
    assert.deepEqual(splitAntimeridian([[179, 60], [-179, 62]]), [
      [[179, 60], [180, 61]],
      [[-180, 61], [-179, 62]],
    ]);
    assert.deepEqual(splitAntimeridian([[-179, 62], [179, 60]]), [
      [[-179, 62], [-180, 61]],
      [[180, 61], [179, 60]],
    ]);
    // Already-present ±180 boundary points are not duplicated.
    assert.deepEqual(splitAntimeridian([[179, 60], [180, 61], [-180, 61], [-179, 62]]), [
      [[179, 60], [180, 61]],
      [[-180, 61], [-179, 62]],
    ]);
  });

  test('routeReachKm wraps across ±180° instead of projecting the long way around the globe', () => {
    const reach = routeReachKm([[[179, 60], [-179, 60]]], { lon: 180, lat: 60 }, { lon: -179.5, lat: 60 });
    assert.ok(reach < 0.1, `expected ~0 km across antimeridian, got ${reach}`);
  });

  test('compactRouteLines keeps short pieces split at ±180° on dense networks without antimeridian wrap', () => {
    /** @type {Array<Array<[number, number]>>} */
    const lines = [
      // Crosses 180° with a short ~1 km stub on the west side before continuing east:
      [[178, 60], [179.98, 60.2], [-179.99, 60.2], [-178, 60]],
    ];
    for (let i = 1; i <= 32; i++) {
      const x = +(178 + 0.05 * i).toFixed(3);
      lines.push([[x, 60], [x, 59.99]]);
    }
    const compacted = compactRouteLines(lines);
    for (const l of compacted) {
      for (let i = 1; i < l.length; i++) {
        assert.ok(Math.abs(l[i][0] - l[i - 1][0]) <= 180, 'compacted piece must never wrap across ±180°');
      }
    }
    assert.ok(compacted.some((l) => l.some((p) => p[0] === 180)), 'east side reaches +180°');
    assert.ok(compacted.some((l) => l.some((p) => p[0] === -180)), 'west side resumes at -180°');
    assert.ok(
      routeReachKm(compacted, { lon: 178, lat: 60 }, { lon: -178, lat: 60 }) < 2,
      'both endpoints across the antimeridian remain reachable after compaction',
    );
  });
});

for (const { fuel, maxBytes } of [
  { fuel: 'oil', maxBytes: 300_000 },
  { fuel: 'gas', maxBytes: 600_000 },
]) {
  describe(`shipped ${fuel} routes file`, () => {
    const routesFile = JSON.parse(readFileSync(resolve(__dirname, `../src/data/pipeline-routes-${fuel}.json`), 'utf8'));
    const registry = JSON.parse(readFileSync(resolve(__dirname, `../scripts/data/pipelines-${fuel}.json`), 'utf8')).pipelines;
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

    test('every route section names a duplicate of a curated route listing its project, and a valid line range', () => {
      for (const [id, r] of Object.entries(routesFile.routes)) {
        for (const [sectionId, s] of Object.entries(r.sections ?? {})) {
          const owner = routesFile.duplicates?.[sectionId];
          assert.ok(owner, `${sectionId} is a section of ${id} but not a duplicate`);
          assert.ok(routesFile.routes[owner]?.sections?.[sectionId], `${sectionId} is a section of ${id} but not of ${owner}, the route it duplicates`);
          assert.ok(Number.isInteger(s.start) && Number.isInteger(s.end) && s.start >= 0 && s.start < s.end && s.end <= r.lines.length, `${id} section ${sectionId} has a bad range`);
          assert.ok(typeof s.accuracy === 'string' && s.accuracy, `${id} section ${sectionId} has no accuracy`);
        }
      }
    });

    test('every curated mapping id exists in the registry and parses', () => {
      for (const [id, v] of Object.entries(routeMap[fuel])) {
        assert.ok(registry[id], `mapping for unknown registry id ${id}`);
        assert.doesNotThrow(() => overrideSpec(v, id));
      }
    });

    test('every curated route is shipped and reaches its registry end points within its tolerance', () => {
      for (const [id, v] of Object.entries(routeMap[fuel])) {
        const r = routesFile.routes[id];
        assert.ok(r, `mapped route ${id} is missing from shipped ${fuel} routes file`);
        const reach = routeReachKm(r.lines, registry[id].startPoint, registry[id].endPoint);
        // Shipped lines are simplified to ~1 km, so allow that on top of the tolerance.
        assert.ok(reach <= /** @type {any} */ (overrideSpec(v, id)).toleranceKm + 2, `${id} is ${Math.round(reach)} km from a registry end point`);
      }
    });

    test('every name-matched route reaches its registry end points within the loose tolerance', () => {
      for (const [id, r] of Object.entries(routesFile.routes)) {
        if (routeMap[fuel][id]) continue; // curated mappings carry their own tolerance, checked above
        const reach = routeReachKm(r.lines, registry[id].startPoint, registry[id].endPoint);
        assert.ok(reach <= LOOSE_ENDPOINT_TOLERANCE_KM + 2, `${id} is ${Math.round(reach)} km from a registry end point`);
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

    test('every route has valid [lon, lat] vertices, no antimeridian wrap, and at least one real bend', () => {
      for (const [id, r] of Object.entries(routesFile.routes)) {
        assert.ok(r.lines.length >= 1, id);
        assert.ok(r.lines.length > 1 || r.lines.some((l) => l.length > 2), `${id} has no bend`);
        for (const l of r.lines) {
          for (let i = 0; i < l.length; i++) {
            const [lon, lat] = l[i];
            assert.ok(lon >= -180 && lon <= 180 && lat >= -90 && lat <= 90, `${id} vertex out of range`);
            if (i > 0) assert.ok(Math.abs(lon - l[i - 1][0]) <= 180, `${id} crosses antimeridian`);
          }
        }
      }
    });

    test('stays inside the size budget for an on-demand file', () => {
      const bytes = readFileSync(resolve(__dirname, `../src/data/pipeline-routes-${fuel}.json`)).length;
      assert.ok(bytes < maxBytes, `${fuel} routes file is ${bytes} bytes (budget ${maxBytes})`);
    });
  });
}

test('shipped oil and gas route ids are disjoint so merged loader has no key collisions', () => {
  const oil = JSON.parse(readFileSync(resolve(__dirname, '../src/data/pipeline-routes-oil.json'), 'utf8'));
  const gas = JSON.parse(readFileSync(resolve(__dirname, '../src/data/pipeline-routes-gas.json'), 'utf8'));
  const oilKeys = new Set([...Object.keys(oil.routes), ...Object.keys(oil.duplicates ?? {})]);
  const overlap = [...Object.keys(gas.routes), ...Object.keys(gas.duplicates ?? {})].filter((id) => oilKeys.has(id));
  assert.deepEqual(overlap, []);
});

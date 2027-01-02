import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  clusterDetections,
  computeThermalEscalationWatch,
  emptyThermalEscalationWatch,
  findNewHeatDetections,
} from '../scripts/lib/thermal-escalation.mjs';

function makeDetection(id, lat, lon, detectedAt, overrides = {}) {
  return {
    id,
    location: { latitude: lat, longitude: lon },
    brightness: overrides.brightness ?? 360,
    frp: overrides.frp ?? 30,
    satellite: overrides.satellite ?? 'VIIRS_SNPP_NRT',
    detectedAt,
    region: overrides.region ?? 'Ukraine',
    dayNight: overrides.dayNight ?? 'N',
  };
}

describe('thermal escalation model', () => {
  it('clusters nearby detections together by region', () => {
    const clusters = clusterDetections([
      makeDetection('a', 50.45, 30.52, 1),
      makeDetection('b', 50.46, 30.54, 2),
      makeDetection('c', 41.0, 29.0, 3, { region: 'Turkey' }),
    ]);

    assert.equal(clusters.length, 2);
    assert.equal(clusters[0].detections.length, 2);
    assert.equal(clusters[1].detections.length, 1);
  });

  it('takes cluster country and context from the detection country label', () => {
    const nowMs = Date.UTC(2026, 2, 17, 12, 0, 0);
    const result = computeThermalEscalationWatch([
      makeDetection('iq', 30.2813, 47.3688, nowMs - 60 * 60 * 1000, { region: 'Iraq' }),
      makeDetection('ae', 24.45, 54.38, nowMs - 60 * 60 * 1000, { region: 'United Arab Emirates' }),
      makeDetection('sea', 24.85722, 53.71148, nowMs - 60 * 60 * 1000, { region: 'Other' }),
    ], emptyThermalEscalationWatch(), { nowMs });
    const byRegion = Object.fromEntries(result.watch.clusters.map((c) => [c.regionLabel, c]));
    assert.equal(byRegion.Iraq.countryCode, 'IQ');
    assert.equal(byRegion.Iraq.countryName, 'Iraq');
    assert.equal(byRegion.Iraq.context, 'THERMAL_CONTEXT_CONFLICT_ADJACENT');
    assert.equal(byRegion['United Arab Emirates'].countryCode, 'AE');
    assert.equal(byRegion['United Arab Emirates'].context, 'THERMAL_CONTEXT_WILDLAND');
    assert.equal(byRegion.Other.countryCode, 'XX');
    assert.equal(byRegion.Other.context, 'THERMAL_CONTEXT_WILDLAND');
  });

  it('keeps a separate baseline for each country when clusters on both sides of a border share a cell', () => {
    const hour = 60 * 60 * 1000;
    const run1Ms = Date.UTC(2026, 2, 17, 12, 0, 0);
    const run2Ms = run1Ms + 3 * hour;
    const side = (prefix, region, lat, lon, count, frp, atMs) => Array.from({ length: count }, (_, i) =>
      makeDetection(`${prefix}${i}`, lat + i * 0.001, lon, atMs - hour, { region, frp }));
    const run1 = computeThermalEscalationWatch([
      ...side('iq', 'Iraq', 30.25, 47.4, 4, 20, run1Ms),
      ...side('ir', 'Iran', 30.3, 47.6, 4, 20, run1Ms),
    ], emptyThermalEscalationWatch(), { nowMs: run1Ms });
    const run2 = computeThermalEscalationWatch(
      side('iq2-', 'Iraq', 30.25, 47.4, 6, 140 / 6, run2Ms),
      run1.history,
      { nowMs: run2Ms },
    );
    const [iraq] = run2.watch.clusters;
    assert.equal(iraq.baselineExpectedCount, 4);
    assert.equal(iraq.baselineExpectedFrp, 80);
    assert.equal(iraq.frpDelta, 60);
  });

  it('takes the Lebanon context as conflict-adjacent', () => {
    const nowMs = Date.UTC(2026, 2, 17, 12, 0, 0);
    const result = computeThermalEscalationWatch([
      makeDetection('lb', 33.27, 35.4, nowMs - 60 * 60 * 1000, { region: 'Lebanon' }),
    ], emptyThermalEscalationWatch(), { nowMs });
    assert.equal(result.watch.clusters[0].countryCode, 'LB');
    assert.equal(result.watch.clusters[0].context, 'THERMAL_CONTEXT_CONFLICT_ADJACENT');
  });

  it('builds an elevated or stronger conflict-adjacent cluster from raw detections', () => {
    const nowMs = Date.UTC(2026, 2, 17, 12, 0, 0);
    const detections = [
      makeDetection('a', 50.45, 30.52, nowMs - 90 * 60 * 1000, { frp: 35 }),
      makeDetection('b', 50.46, 30.53, nowMs - 80 * 60 * 1000, { frp: 42, satellite: 'VIIRS_NOAA20_NRT' }),
      makeDetection('c', 50.47, 30.55, nowMs - 70 * 60 * 1000, { frp: 38 }),
      makeDetection('d', 50.45, 30.56, nowMs - 60 * 60 * 1000, { frp: 44 }),
      makeDetection('e', 50.44, 30.57, nowMs - 50 * 60 * 1000, { frp: 48 }),
    ];

    const previousHistory = {
      cells: {
        '50.5:30.5': {
          entries: [
            { observedAt: '2026-03-16T12:00:00.000Z', observationCount: 1, totalFrp: 10, status: 'THERMAL_STATUS_NORMAL' },
            { observedAt: '2026-03-15T12:00:00.000Z', observationCount: 1, totalFrp: 12, status: 'THERMAL_STATUS_NORMAL' },
          ],
        },
      },
    };

    const result = computeThermalEscalationWatch(detections, previousHistory, { nowMs });
    assert.equal(result.watch.clusters.length, 1);
    const cluster = result.watch.clusters[0];
    assert.equal(cluster.countryCode, 'UA');
    assert.equal(cluster.context, 'THERMAL_CONTEXT_CONFLICT_ADJACENT');
    assert.ok(['THERMAL_STATUS_ELEVATED', 'THERMAL_STATUS_SPIKE', 'THERMAL_STATUS_PERSISTENT'].includes(cluster.status));
    assert.ok(cluster.totalFrp > cluster.baselineExpectedFrp);
  });

  it('returns an empty watch shape when no data exists', () => {
    const empty = emptyThermalEscalationWatch();
    assert.deepEqual(empty.summary, {
      clusterCount: 0,
      elevatedCount: 0,
      spikeCount: 0,
      persistentCount: 0,
      conflictAdjacentCount: 0,
      highRelevanceCount: 0,
    });
    assert.equal(empty.clusters.length, 0);
  });

  it('does not page CWFIS prescribed burns as thermal emergencies', () => {
    const nowMs = Date.UTC(2026, 7, 13, 12, 0, 0);
    const prescribed = {
      ...makeDetection('cwfis:prescribed:2026_PC_2026JA2', 52.8813, -118.1002, nowMs, {
        region: 'Parks Canada',
        frp: 999,
        brightness: 400,
      }),
      kind: 'prescribed',
      emergency: false,
      source: 'cwfis',
    };
    const result = computeThermalEscalationWatch([prescribed], { cells: {} }, { nowMs });
    assert.equal(result.watch.clusters.length, 0);
  });

  it('compacts history to v2 tuples, prunes entries older than 7 days, and migrates v1 cells', () => {
    const day = 24 * 60 * 60 * 1000;
    const nowMs = Date.UTC(2026, 2, 20, 12, 0, 0);
    const previousHistory = {
      updatedAt: new Date(nowMs - 3 * 60 * 60 * 1000).toISOString(),
      cells: {
        // Legacy v1 object cell with both in-window (<7d) and expired (>7d) entries.
        '50.5:30.5': {
          entries: [
            { observedAt: new Date(nowMs - 10 * day).toISOString(), observationCount: 99, totalFrp: 999, status: 'THERMAL_STATUS_SPIKE' },
            { observedAt: new Date(nowMs - 2 * day).toISOString(), observationCount: 2, totalFrp: 20, status: 'THERMAL_STATUS_NORMAL' },
          ],
        },
        // Orphaned cell with only >7d entries should be pruned completely.
        '10.0:10.0': {
          entries: [
            { observedAt: new Date(nowMs - 8 * day).toISOString(), observationCount: 5, totalFrp: 50, status: 'THERMAL_STATUS_NORMAL' },
          ],
        },
      },
    };
    const detections = [
      makeDetection('a', 50.45, 30.52, nowMs - 60 * 60 * 1000, { frp: 30 }),
      makeDetection('b', 50.46, 30.53, nowMs - 30 * 60 * 1000, { frp: 40 }),
    ];

    const run1 = computeThermalEscalationWatch(detections, previousHistory, { nowMs });
    assert.equal(run1.history.v, 2);
    assert.equal(run1.history.cells['10.0:10.0'], undefined, 'cells older than 7d are pruned');
    assert.deepEqual(run1.history.cells['50.5:30.5|Ukraine'], [
      [Math.round((nowMs - 2 * day) / 60_000), 2, 20],
      [Math.round(nowMs / 60_000), 2, 70],
    ]);
    // Baseline ignores the 10-day-old entry (99, 999) and uses only the 2-day-old entry (2, 20).
    assert.equal(run1.watch.clusters[0].baselineExpectedCount, 2);
    assert.equal(run1.watch.clusters[0].baselineExpectedFrp, 20);

    // Subsequent run reading compact v2 tuples computes the exact baseline and persistence.
    const run2Ms = nowMs + 3 * 60 * 60 * 1000;
    const run2 = computeThermalEscalationWatch(
      [makeDetection('c', 50.45, 30.52, run2Ms - 30 * 60 * 1000, { frp: 50 })],
      run1.history,
      { nowMs: run2Ms },
    );
    assert.equal(run2.watch.clusters[0].baselineExpectedCount, 2);
    assert.equal(run2.watch.clusters[0].baselineExpectedFrp, 45);
    assert.equal(run2.watch.clusters[0].persistenceHours, 3);
  });

  it('evaluates the 18h persistence cutoff on the same minute-resolution clock as stored tuples', () => {
    const hour = 60 * 60 * 1000;
    const run1Ms = Date.UTC(2026, 2, 20, 12, 0, 20);
    const run2Ms = run1Ms + 18 * hour;
    const run1 = computeThermalEscalationWatch(
      [makeDetection('a', 50.45, 30.52, run1Ms - 5 * 60_000, { frp: 80 })],
      { cells: {} },
      { nowMs: run1Ms },
    );
    const run2 = computeThermalEscalationWatch(
      [makeDetection('b', 50.45, 30.52, run2Ms - 5 * 60_000, { frp: 80 })],
      run1.history,
      { nowMs: run2Ms },
    );
    assert.equal(run2.watch.clusters[0].persistenceHours, 18);
    assert.equal(run2.watch.clusters[0].status, 'THERMAL_STATUS_PERSISTENT');
  });
});

describe('new heat detections', () => {
  const HOUR = 60 * 60 * 1000;
  const DAY = 24 * HOUR;
  const nowMs = Date.UTC(2026, 2, 17, 23, 0, 0);
  const LAT = 50.451;
  const LON = 30.531;
  const heat = (id, lat, lon, detectedAt, overrides = {}) => ({
    ...makeDetection(id, lat, lon, detectedAt, { frp: 5, ...overrides }),
    confidence: overrides.confidence ?? 'FIRE_CONFIDENCE_NOMINAL',
  });
  const newHeatIds = (detections, prior) => findNewHeatDetections(detections, prior).map((d) => d.id);

  it('flags a night detection of 5 MW with nominal confidence at a site with no history', () => {
    assert.deepEqual(newHeatIds([heat('new', LAT, LON, nowMs)], []), ['new']);
    assert.deepEqual(newHeatIds([heat('lower', LAT, LON, nowMs, { dayNight: 'n' })], []), ['lower']);
  });

  it('does not flag daytime, sub-5 MW, or low-confidence detections', () => {
    assert.deepEqual(newHeatIds([
      heat('day', LAT, LON, nowMs, { dayNight: 'D' }),
      heat('weak', LAT + 1, LON, nowMs, { frp: 4.9 }),
      heat('low', LAT + 2, LON, nowMs, { confidence: 'FIRE_CONFIDENCE_LOW' }),
    ], []), []);
  });

  it('does not flag a site that had any detection in the same or a neighbouring cell within 7 days', () => {
    const current = [heat('now', LAT, LON, nowMs)];
    assert.deepEqual(newHeatIds(current, [heat('same', LAT, LON, nowMs - 6 * DAY, { dayNight: 'D', frp: 1 })]), []);
    assert.deepEqual(newHeatIds(current, [heat('north', LAT + 0.02, LON, nowMs - DAY)]), []);
    assert.deepEqual(newHeatIds(current, [heat('diagonal', LAT - 0.02, LON + 0.02, nowMs - DAY)]), []);
  });

  it('flags a site whose only earlier detections are 8 days old or two cells away', () => {
    assert.deepEqual(newHeatIds([heat('now', LAT, LON, nowMs)], [
      heat('old', LAT, LON, nowMs - 8 * DAY),
      heat('far-north', LAT + 0.04, LON, nowMs - DAY),
      heat('far-east', LAT, LON - 0.04, nowMs - DAY),
    ]), ['now']);
  });

  it('counts an earlier detection in the same batch, so a flare seen every night is flagged at most once', () => {
    const lastNight = heat('last-night', LAT, LON, nowMs - DAY);
    const tonight = heat('tonight', LAT, LON, nowMs);
    assert.deepEqual(newHeatIds([tonight, lastNight], []), ['last-night']);
    assert.deepEqual(newHeatIds([tonight, lastNight], [heat('week', LAT, LON, nowMs - 3 * DAY)]), []);
  });

  it('does not count a later or simultaneous detection as history', () => {
    assert.deepEqual(newHeatIds([heat('now', LAT, LON, nowMs)], [heat('later', LAT, LON, nowMs + HOUR)]), ['now']);
    assert.deepEqual(newHeatIds([heat('a', LAT, LON, nowMs), heat('b', LAT, LON + 0.001, nowMs)], []), ['a', 'b']);
  });

  it('treats cells on either side of the antimeridian as neighbours', () => {
    assert.deepEqual(newHeatIds(
      [heat('east', -17.5, -179.995, nowMs, { region: 'Fiji' })],
      [heat('west', -17.5, 179.995, nowMs - DAY, { region: 'Fiji' })],
    ), []);
  });

  it('ignores detections without a usable position or time', () => {
    const broken = { ...heat('broken', LAT, LON, nowMs), location: undefined };
    const undated = heat('undated', LAT, LON, undefined);
    const outOfRangeLat = heat('oob-lat', 95, LON, nowMs);
    const polePrior = heat('oob-prior', -95, LON, nowMs - DAY);
    assert.deepEqual(
      newHeatIds([broken, undated, outOfRangeLat, heat('now', LAT, LON, nowMs), heat('south-pole', -89.99, LON, nowMs)], [broken, undated, polePrior]),
      ['now', 'south-pole'],
    );
  });

  it('adds new_heat to a cluster only when prior-week detections are supplied', () => {
    const detections = [heat('now', LAT, LON, nowMs - HOUR)];
    const flagsWith = (options) => computeThermalEscalationWatch(detections, emptyThermalEscalationWatch(), { nowMs, ...options })
      .watch.clusters[0].narrativeFlags;

    assert.deepEqual(flagsWith({}), ['conflict_adjacent', 'night_activity']);
    assert.deepEqual(flagsWith({ priorDetections: [] }), ['conflict_adjacent', 'night_activity', 'new_heat']);
    assert.deepEqual(
      flagsWith({ priorDetections: [heat('week', LAT, LON, nowMs - 3 * DAY)] }),
      ['conflict_adjacent', 'night_activity'],
    );
  });
});

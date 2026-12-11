import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_DOT_RADIUS_PX,
  MIN_AI_DOT_RADIUS_PX,
  aiDataCenterDotRadius,
  aiDataCenterSizingMW,
  dataCenterDotRadius,
  dataCenterZoomBand,
  orderForDrawing,
} from '../src/components/map/data-center-dot-style.ts';
import { AI_DATA_CENTERS } from '../src/config/ai-datacenters.ts';

const ZOOMS = [1.5, 4, 6, 9];
/** The largest Frontier campus (Meta Hyperion) and a 10,000-GPU Hopper cluster sized from its chips. */
const LARGEST_CAMPUS_MW = 2786;
const SMALL_CLUSTER_MW = 14.2;

describe('data center circle radius', () => {
  it('grows with power so large campuses stand out', () => {
    const r = (mw: number | null) => dataCenterDotRadius(mw, 5);
    assert.ok(r(1) < r(20));
    assert.ok(r(20) < r(100));
    assert.ok(r(100) < r(500));
  });

  it('orders unknown < a 10,000-GPU cluster < the largest AI campus at every zoom band', () => {
    for (const zoom of ZOOMS) {
      const unknown = dataCenterDotRadius(null, zoom);
      const cluster = dataCenterDotRadius(SMALL_CLUSTER_MW, zoom);
      const campus = dataCenterDotRadius(LARGEST_CAMPUS_MW, zoom);
      assert.ok(unknown < cluster && cluster < campus, `zoom ${zoom}: ${unknown} < ${cluster} < ${campus}`);
    }
  });

  it('draws a mark with unknown power at the base size, below any powered mark', () => {
    assert.equal(dataCenterDotRadius(null, 5), dataCenterDotRadius(0, 5));
    assert.ok(dataCenterDotRadius(null, 5) < dataCenterDotRadius(0.5, 5));
  });

  it('caps a gigawatt campus so it cannot cover a city at street zoom', () => {
    assert.equal(dataCenterDotRadius(50_000, 12), MAX_DOT_RADIUS_PX);
    for (const zoom of ZOOMS) assert.ok(dataCenterDotRadius(LARGEST_CAMPUS_MW, zoom) <= MAX_DOT_RADIUS_PX);
  });

  it('keeps the world view finer than the city view at every power', () => {
    for (const mw of [null, 1, 50, 600]) assert.ok(dataCenterDotRadius(mw, 1.6) < dataCenterDotRadius(mw, 9));
  });

  it('changes size only between zoom bands', () => {
    assert.equal(dataCenterZoomBand(3.2), dataCenterZoomBand(4.9));
    assert.equal(dataCenterDotRadius(100, 3.2), dataCenterDotRadius(100, 4.9));
    assert.notEqual(dataCenterZoomBand(4.9), dataCenterZoomBand(5));
  });
});

describe('AI campus sizing', () => {
  it('uses reported facility power when the row has it', () => {
    assert.equal(aiDataCenterSizingMW({ powerMW: 1300, chipCount: 10, chipType: 'NVIDIA GB200' }), 1300);
  });

  it('sizes a campus with no power figure from its accelerator count and chip family', () => {
    assert.equal(aiDataCenterSizingMW({ chipCount: 100_000, chipType: 'NVIDIA GB200' }), 240);
    assert.equal(aiDataCenterSizingMW({ chipCount: 100_000, chipType: 'NVIDIA H100 SXM5 80GB' }), 142);
    assert.equal(aiDataCenterSizingMW({ h100Equivalent: 100_000, chipType: '' }), 142);
    assert.equal(aiDataCenterSizingMW({ chipType: 'unknown' }), null);
  });

  it('keeps every AI campus visible and clickable at world zoom', () => {
    assert.equal(aiDataCenterDotRadius({ powerMW: 0.04, chipType: '' }, 1.5), MIN_AI_DOT_RADIUS_PX);
    assert.ok(MIN_AI_DOT_RADIUS_PX > dataCenterDotRadius(null, 1.5));
  });

  it('draws a Frontier gigawatt campus as the largest AI circle', () => {
    const active = AI_DATA_CENTERS.filter((dc) => dc.status !== 'decommissioned');
    const largest = active.reduce((a, b) => (aiDataCenterSizingMW(b) ?? 0) > (aiDataCenterSizingMW(a) ?? 0) ? b : a);
    assert.match(largest.id, /^edc-/);
    assert.ok(aiDataCenterDotRadius(largest, 4) > 3 * aiDataCenterDotRadius({ chipCount: 10_000, chipType: 'NVIDIA H100' }, 4));
  });
});

describe('data center draw order', () => {
  it('draws large marks first so small ones stay visible on top', () => {
    const rows = [{ mw: 2 }, { mw: null }, { mw: 300 }, { mw: 40 }];
    assert.deepEqual(orderForDrawing(rows, (r) => r.mw).map((r) => r.mw), [300, 40, 2, null]);
    assert.equal(rows[0]!.mw, 2, 'input left untouched');
  });

  it('keeps the later-listed mark on top when power ties', () => {
    const rows = [{ id: 'first', mw: 50 }, { id: 'second', mw: 50 }];
    assert.deepEqual(orderForDrawing(rows, (r) => r.mw).map((r) => r.id), ['first', 'second']);
  });
});

// The globe keeps at most a few hundred markers per layer. Data Centers must be budgeted by nearness to the
// camera, not by power: ranking by power would hide a small campus (e.g. a 0.04 MW research system) even when
// the user rotates straight to it. Circles still draw largest first; that order comes from the marker array.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/components/GlobeMap.ts', import.meta.url), 'utf8');

describe('globe Data Centers marker budget', () => {
  it('selects data centers by nearness to the view, with no power rank', () => {
    const call = src.match(/if \(this\.layers\.datacenters\) add\('datacenters', this\.datacenterMarkers[^;]*;/);
    assert.ok(call, 'the datacenters layer is added to the marker budget');
    assert.doesNotMatch(call[0], /rank/, 'a rank makes power, not nearness, decide which campuses survive the cap');
  });

  it('still hands the budget the campuses largest first, so small circles draw on top', () => {
    assert.match(src, /\.sort\(\(a, b\) => b\.sizingMW - a\.sizingMW\)/);
  });
});

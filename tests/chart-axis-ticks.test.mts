import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { axisTicks } from '../src/utils/chart-axis-ticks.ts';

const sorted = (s: Set<number>) => [...s].sort((a, b) => a - b);

describe('axisTicks', () => {
  it('labels every point when they all fit', () => {
    assert.deepEqual(sorted(axisTicks(3, 5)), [0, 1, 2]);
  });

  it('keeps the first and last point', () => {
    for (const total of [2, 7, 8, 13, 24, 170]) {
      const ticks = axisTicks(total, 5);
      assert.ok(ticks.has(0), `first of ${total}`);
      assert.ok(ticks.has(total - 1), `last of ${total}`);
    }
  });

  it('never exceeds the tick budget', () => {
    for (let total = 1; total < 400; total++) assert.ok(axisTicks(total, 5).size <= 5, `total ${total}`);
  });

  it('never puts two ticks closer than 80% of the step', () => {
    for (let total = 2; total < 400; total++) {
      for (const max of [4, 5]) {
        const t = sorted(axisTicks(total, max));
        const step = Math.ceil((total - 1) / (max - 1));
        for (let i = 1; i < t.length; i++) {
          assert.ok(t[i]! - t[i - 1]! >= Math.min(step, total - 1) * 0.8, `total ${total} max ${max}: ${t.join(',')}`);
        }
      }
    }
  });

  it('drops the last regular tick rather than crowding the end (8 weekly points)', () => {
    assert.deepEqual(sorted(axisTicks(8, 5)), [0, 2, 4, 7]);
  });

  it('handles a single point', () => {
    assert.deepEqual(sorted(axisTicks(1, 5)), [0]);
  });
});

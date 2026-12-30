import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { sharedPathCoverCounts, type LonLat } from '../src/utils/shared-path-cover.ts';

type Point = { lat: number; lon: number };
const gas = JSON.parse(readFileSync(new URL('../scripts/data/pipelines-gas.json', import.meta.url), 'utf8')) as {
  pipelines: Record<string, { startPoint: Point; endPoint: Point; waypoints?: Point[] }>;
};
const registryPath = (id: string): LonLat[] => {
  const p = gas.pipelines[id]!;
  return [p.startPoint, ...(p.waypoints ?? []), p.endPoint].map(({ lon, lat }) => [lon, lat] as const);
};

describe('sharedPathCoverCounts', () => {
  it('marks the path drawn under Nord Stream 1 as covered once', () => {
    const counts = sharedPathCoverCounts([registryPath('nord-stream-2'), registryPath('nord-stream-1')]);
    assert.deepEqual(counts, [1, 0]);
  });

  it('leaves paths with unique geometry uncovered', () => {
    const counts = sharedPathCoverCounts([
      [[0, 0], [1, 1]],
      [[0, 0], [1, 2]],
    ]);
    assert.deepEqual(counts, [0, 0]);
  });

  it('counts every later path on the same corridor', () => {
    const corridor: LonLat[] = [[10, 50], [11, 51], [12, 52]];
    const counts = sharedPathCoverCounts([corridor, [[0, 0], [5, 5]], corridor, corridor]);
    assert.deepEqual(counts, [2, 0, 1, 0]);
  });
});

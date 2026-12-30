import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { findNearestCable } from '../src/services/cable-activity.ts';
import type { UnderseaCable } from '../src/types/index.ts';

function makeCable(id: string, points: [number, number][], segments?: [number, number][][]): UnderseaCable {
  return {
    id,
    name: id,
    points,
    ...(segments ? { segments } : {}),
    major: true,
  };
}

describe('findNearestCable geodesic matching', () => {
  it('matches a cable across the antimeridian within 5 degrees of great-circle arc', () => {
    const pacific = makeCable('trans_pacific', [[-179.9, 0], [-170, 0]]);
    const matched = findNearestCable(0, 179.9, [pacific]);
    assert.equal(matched?.id, 'trans_pacific');
  });

  it('matches a high-latitude cable when longitude separation exceeds 5 degrees but great-circle arc is under 5 degrees', () => {
    // At 70°N, 10° of longitude is ~3.42° of great-circle arc (~380 km < 556 km).
    const arctic = makeCable('arctic_link', [[10, 70], [15, 70]]);
    const matched = findNearestCable(70, 0, [arctic]);
    assert.equal(matched?.id, 'arctic_link');

    // At 70°N, 20° of longitude is ~6.82° of great-circle arc (~759 km > 556 km).
    const farArctic = makeCable('far_arctic', [[20, 70], [25, 70]]);
    assert.equal(findNearestCable(70, 0, [farArctic]), null);
  });

  it('respects the 5-degree threshold at the equator and searches secondary cable segments', () => {
    const multiSegment = makeCable(
      'multi_branch',
      [[-40, 20], [-30, 20]],
      [
        [[-40, 20], [-30, 20]],
        [[179.8, -10], [-179.8, -10]],
      ],
    );
    assert.equal(findNearestCable(-10, -179.9, [multiSegment])?.id, 'multi_branch');
    assert.equal(findNearestCable(0, 5.1, [makeCable('eq', [[0, 0], [0, 1]])]), null);
  });
});

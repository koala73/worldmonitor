import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { globeCenterForOffset } from '../src/utils/map-point-offset.ts';

const rad = Math.PI / 180;

function distanceAndBearing(from: { lat: number; lon: number }, to: { lat: number; lon: number }) {
  const [p1, p2, dl] = [from.lat * rad, to.lat * rad, (to.lon - from.lon) * rad];
  const distance = Math.acos(Math.min(1, Math.sin(p1) * Math.sin(p2) + Math.cos(p1) * Math.cos(p2) * Math.cos(dl)));
  const bearing = Math.atan2(Math.sin(dl) * Math.cos(p2), Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl)) / rad;
  return { distance, bearing };
}

describe('globeCenterForOffset', () => {
  const altitude = 0.5;
  const fov = 50;
  const height = 500;
  const radPerPx = (2 * altitude * Math.tan((fov * rad) / 2)) / height;

  for (const lat of [0, 35.5, 60]) {
    it(`keeps a point at ${lat}° drawn left of the centre, at the offset's distance`, () => {
      const centre = globeCenterForOffset(lat, 139.8, altitude, fov, height, { x: -300, y: 0 });
      const { distance, bearing } = distanceAndBearing(centre, { lat, lon: 139.8 });
      assert.ok(Math.abs(distance - 300 * radPerPx) < 1e-9, `distance ${distance}`);
      assert.ok(Math.abs(bearing + 90) < 1e-6, `bearing ${bearing}`);
    });
  }

  for (const lat of [78, 87, -87]) {
    it(`keeps a point at ${lat}° left of the centre when the pole stops the full offset`, () => {
      const centre = globeCenterForOffset(lat, 139.8, altitude, fov, height, { x: -300, y: 0 });
      const { distance, bearing } = distanceAndBearing(centre, { lat, lon: 139.8 });
      assert.ok(distance > 0 && distance <= 300 * radPerPx + 1e-9, `distance ${distance}`);
      assert.ok(bearing < -45 && bearing > -135, `bearing ${bearing}`);
    });
  }

  for (const lat of [89.5, -89.5]) {
    it(`holds the centre inside the camera's latitude limit for a point at ${lat}°`, () => {
      const centre = globeCenterForOffset(lat, 139.8, altitude, fov, height, { x: -300, y: 0 });
      assert.equal(Math.abs(centre.lat), 89);
      assert.ok(Number.isFinite(centre.lon), `lon ${centre.lon}`);
    });
  }

  it('moves the centre north when the point is drawn below it', () => {
    const centre = globeCenterForOffset(10, 20, altitude, fov, height, { x: 0, y: 100 });
    assert.ok(Math.abs(centre.lat - (10 + (100 * radPerPx) / rad)) < 1e-9);
    assert.ok(Math.abs(centre.lon - 20) < 1e-9);
  });
});

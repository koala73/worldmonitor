import { afterEach, describe, expect, it, vi } from 'vitest';

import { requestDevicePosition } from '@/utils/user-location';

function stubPosition(latitude: number, longitude: number): void {
  vi.stubGlobal('navigator', {
    geolocation: {
      getCurrentPosition: (resolve: PositionCallback) => resolve({
        coords: { latitude, longitude, accuracy: 10 },
        timestamp: Date.now(),
      } as GeolocationPosition),
    },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('requestDevicePosition', () => {
  it('returns a fix that is on the globe', async () => {
    stubPosition(-90, 180);
    expect(await requestDevicePosition()).toEqual({ ok: true, lat: -90, lon: 180 });
  });

  // A location-spoofing extension can hand back latitude and longitude swapped,
  // which put a latitude of -96.8 into maplibre's flyTo and threw.
  it.each([
    ['latitude below -90', -96.8, 32.78],
    ['latitude above 90', 90.01, 0],
    ['longitude past 180', 10, 180.5],
    ['NaN latitude', Number.NaN, 0],
    ['infinite longitude', 0, Number.POSITIVE_INFINITY],
  ])('reports a fix with a %s as unavailable', async (_label, lat, lon) => {
    stubPosition(lat, lon);
    expect(await requestDevicePosition()).toEqual({ ok: false, reason: 'unavailable' });
  });
});

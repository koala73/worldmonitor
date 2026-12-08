/**
 * The SVG map (the default renderer on phones) must apply the TIME RANGE
 * selector to every feed whose records carry a date, the same way DeckGLMap
 * does. Before this suite only earthquakes, ACLED conflicts and news followed
 * the selector, so a 24H view still drew week-old fires, outages, military
 * tracks and natural events.
 *
 * Runs against the real MapComponent.overlayFeedSlices(), the single slice
 * both the marker budget and the render loops read.
 */

import { expect, it } from 'vitest';

const HOUR = 60 * 60 * 1000;
const fresh = new Date(Date.now() - 2 * HOUR);
const stale = new Date(Date.now() - 3 * 24 * HOUR);

function pair<T>(make: (id: string, at: Date) => T): T[] {
  return [make('fresh', fresh), make('stale', stale)];
}

function feeds() {
  return {
    earthquakes: pair((id, at) => ({ id, magnitude: 5, occurredAt: at.getTime() })),
    conflictEvents: pair((id, at) => ({ id, occurredAt: at.getTime() })),
    iranEvents: pair((id, at) => ({ id, timestamp: at.getTime() })),
    protests: pair((id, at) => ({ id, time: at, sourceType: 'gdelt' })),
    // Separate points: alerts sharing one point draw a single marker (#11863).
    weatherAlerts: pair((id, at) => ({ id, onset: at, centroid: id === 'fresh' ? [0, 0] : [1, 1] })),
    naturalEvents: pair((id, at) => ({ id, date: at })),
    radiationObservations: pair((id, at) => ({ id, observedAt: at })),
    outages: pair((id, at) => ({ id, pubDate: at, endDate: at, lat: 48.85, lon: 2.35 })),
    cableAdvisories: pair((id, at) => ({ id, reported: at })),
    flightDelays: pair((id, at) => ({ id, updatedAt: at })),
    militaryFlights: pair((id, at) => ({ id, lastSeen: at })),
    militaryVessels: pair((id, at) => ({ id, lastAisUpdate: at, vesselType: 'destroyer' })),
    militaryFlightClusters: [{
      id: 'mixed-flights',
      flightCount: 2,
      flights: pair((id, at) => ({ id, lastSeen: at })),
    }, {
      id: 'stale-flights',
      flightCount: 1,
      flights: [{ id: 'stale', lastSeen: stale }],
    }],
    militaryVesselClusters: [{
      id: 'mixed-vessels',
      vesselCount: 2,
      vessels: pair((id, at) => ({ id, lastAisUpdate: at })),
    }, {
      id: 'stale-vessels',
      vesselCount: 1,
      vessels: [{ id: 'stale', lastAisUpdate: stale }],
    }],
    firmsFireData: pair((id, at) => ({ id, acq_date: at.toISOString() })),
    aircraftPositions: [],
    newsLocations: [],
  };
}

const ALL_LAYERS = {
  natural: true, conflicts: true, iranAttacks: true, protests: true, weather: true,
  radiationWatch: true, outages: true, cables: true, flights: true, military: true, fires: true,
};

const DATED_SLICES = [
  'quakes', 'conflictEvents', 'iranEvents', 'protests', 'weather', 'naturalEvents',
  'radiationObservations', 'outages', 'cableAdvisories', 'flightDelays', 'militaryFlights',
  'militaryVessels', 'fires',
] as const;

async function mapWith(timeRange: string) {
  const { MapComponent } = await import('@/components/Map');
  const map = Object.create(MapComponent.prototype);
  Object.assign(map, { state: { layers: { ...ALL_LAYERS }, timeRange }, isMobile: false, ...feeds() });
  return map;
}

const ids = (items: readonly { id: string }[]) => items.map((item) => item.id);

it('drops records older than the selected window from every dated feed', async () => {
  const slices = (await mapWith('24h')).overlayFeedSlices();
  for (const key of DATED_SLICES) {
    expect(ids(slices[key]), key).toEqual(['fresh']);
  }
});

it('trims clustered military tracks to the window and drops clusters left empty', async () => {
  const slices = (await mapWith('24h')).overlayFeedSlices();
  expect(slices.militaryFlightClusters).toHaveLength(1);
  expect(ids(slices.militaryFlightClusters[0].flights)).toEqual(['fresh']);
  expect(slices.militaryFlightClusters[0].flightCount).toBe(1);
  expect(slices.militaryVesselClusters).toHaveLength(1);
  expect(ids(slices.militaryVesselClusters[0].vessels)).toEqual(['fresh']);
  expect(slices.militaryVesselClusters[0].vesselCount).toBe(1);
});

it('keeps every record when the window is ALL', async () => {
  const slices = (await mapWith('all')).overlayFeedSlices();
  for (const key of DATED_SLICES) {
    expect(ids(slices[key]), key).toEqual(['fresh', 'stale']);
  }
  expect(slices.militaryFlightClusters).toHaveLength(2);
  expect(slices.militaryVesselClusters).toHaveLength(2);
});

it('times a fire by its detection instant, as DeckGLMap and the globe do', async () => {
  // acq_date is a day, so a 1H or 6H window keyed on it hid every fire seen today.
  const map = await mapWith('6h');
  map.firmsFireData = [
    { id: 'seen-recently', acq_date: stale.toISOString(), detected_at: fresh.getTime() },
    { id: 'seen-days-ago', acq_date: fresh.toISOString(), detected_at: stale.getTime() },
    { id: 'no-instant', acq_date: fresh.toISOString() },
  ];
  expect(ids(map.overlayFeedSlices().fires)).toEqual(['seen-recently', 'no-instant']);
});

it('keeps records without a parseable date, matching DeckGLMap', async () => {
  const map = await mapWith('1h');
  map.outages = [
    { id: 'undated', pubDate: undefined, lat: 48.85, lon: 2.35 },
    { id: 'invalid', pubDate: new Date('nope'), lat: 48.85, lon: 2.35 },
  ];
  expect(ids(map.overlayFeedSlices().outages)).toEqual(['undated', 'invalid']);
});

it('keeps 28d outages on 7d and keeps ongoing or overlapping outages on shorter windows', async () => {
  const fourteenDaysAgo = new Date(Date.now() - 14 * 24 * HOUR);
  const thirteenDaysAgo = new Date(Date.now() - 13 * 24 * HOUR);
  const twelveHoursAgo = new Date(Date.now() - 12 * HOUR);

  const map7d = await mapWith('7d');
  map7d.outages = [
    { id: 'ended-old', pubDate: fourteenDaysAgo, endDate: thirteenDaysAgo, lat: 48.85, lon: 2.35 },
    { id: 'ongoing-old', pubDate: fourteenDaysAgo, lat: 48.85, lon: 2.35 },
  ];
  expect(ids(map7d.overlayFeedSlices().outages)).toEqual(['ended-old', 'ongoing-old']);

  const map48h = await mapWith('48h');
  map48h.outages = [
    { id: 'ended-old', pubDate: fourteenDaysAgo, endDate: thirteenDaysAgo, lat: 48.85, lon: 2.35 },
    { id: 'ended-recent', pubDate: fourteenDaysAgo, endDate: twelveHoursAgo, lat: 48.85, lon: 2.35 },
    { id: 'ongoing-old', pubDate: fourteenDaysAgo, lat: 48.85, lon: 2.35 },
    { id: 'fresh', pubDate: fresh, lat: 48.85, lon: 2.35 },
  ];
  expect(ids(map48h.overlayFeedSlices().outages)).toEqual(['ended-recent', 'ongoing-old', 'fresh']);
});

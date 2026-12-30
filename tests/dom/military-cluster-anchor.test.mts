import { describe, expect, it } from 'vitest';

import type { MilitaryFlight, MilitaryVessel, USNIFleetReport } from '@/types';
import { pickClusterAnchor } from '@/services/military-cluster-anchor';
import { clusterFlights } from '@/services/military-flights';
import { clusterVessels, limitVesselSnapshot } from '@/services/military-vessels';
import { mergeUSNIWithAIS } from '@/services/usni-fleet';
import { DeckGLMap } from '@/components/DeckGLMap';

function makeFlight(id: string, lat: number, lon: number): MilitaryFlight {
  return {
    id,
    callsign: `RCH${id}`,
    hexCode: 'AE0001',
    aircraftType: 'transport',
    operator: 'usaf',
    operatorCountry: 'USA',
    lat,
    lon,
    altitude: 30000,
    heading: 90,
    speed: 450,
    onGround: false,
    squawk: '1200',
    lastSeen: new Date(),
    confidence: 'high',
    isInteresting: false,
  };
}

function makeVessel(id: string, lat: number, lon: number, overrides: Partial<MilitaryVessel> = {}): MilitaryVessel {
  return {
    id,
    mmsi: `33800000${id}`,
    name: `USS Test ${id}`,
    vesselType: 'destroyer',
    operator: 'usn',
    operatorCountry: 'USA',
    lat,
    lon,
    heading: 180,
    speed: 15,
    lastAisUpdate: new Date(),
    aisGapMinutes: 0,
    isDark: false,
    usniSource: false,
    confidence: 'high',
    isInteresting: false,
    ...overrides,
  };
}

describe('military cluster anchoring', () => {
  it('anchors a 2-flight cluster on a member aircraft instead of the empty midpoint', () => {
    // Taiwan Strait hotspot is at (24.0, 119.5) with radius 4
    const west = makeFlight('1', 24.0, 116.0);
    const east = makeFlight('2', 24.0, 123.0);
    const clusters = clusterFlights([west, east]);
    expect(clusters).toHaveLength(1);
    const c = clusters[0]!;
    expect([west, east].some((f) => f.lat === c.lat && f.lon === c.lon)).toBe(true);
    expect(c.lon).not.toBe(119.5);
  });

  it('anchors a 3-flight cluster on the dense pair rather than the lone outlier or empty sky', () => {
    const a = makeFlight('1', 24.0, 117.0);
    const b = makeFlight('2', 24.2, 117.4);
    const outlier = makeFlight('3', 24.0, 123.0);
    const clusters = clusterFlights([a, b, outlier]);
    expect(clusters).toHaveLength(1);
    const c = clusters[0]!;
    expect(c.lat).toBe(b.lat);
    expect(c.lon).toBe(b.lon);
  });

  it('anchors a 2-vessel cluster on a member vessel instead of the midpoint', () => {
    const north = makeVessel('1', 27.5, 56.0);
    const south = makeVessel('2', 25.5, 56.0);
    const clusters = clusterVessels([north, south]);
    expect(clusters).toHaveLength(1);
    const c = clusters[0]!;
    expect([north, south].some((v) => v.lat === c.lat && v.lon === c.lon)).toBe(true);
    expect(c.lat).not.toBe(26.5);
  });

  it('keeps member-anchored cluster positions after limitVesselSnapshot prunes a >500 vessel snapshot', () => {
    const north = makeVessel('keep-1', 27.5, 56.0, { hullNumber: 'DDG-51' });
    const south = makeVessel('keep-2', 25.5, 56.0, { hullNumber: 'DDG-52' });
    const fillers = Array.from({ length: 505 }, (_, i) => makeVessel(`filler-${i}`, 0, i * 0.01));
    const snapshot = limitVesselSnapshot({
      vessels: [north, south, ...fillers],
      clusters: clusterVessels([north, south]),
    });
    expect(snapshot.vessels).toHaveLength(500);
    expect(snapshot.clusters).toHaveLength(1);
    const c = snapshot.clusters[0]!;
    expect([north, south].some((v) => v.lat === c.lat && v.lon === c.lon)).toBe(true);
    expect(c.lat).not.toBe(26.5);
  });

  it('anchors USNI fleet-report clusters on a member vessel instead of the midpoint', () => {
    const report: USNIFleetReport = {
      articleUrl: 'https://news.usni.org/test',
      articleDate: '2026-12-05',
      articleTitle: 'Test Fleet',
      battleForceSummary: { totalShips: 2, deployed: 2, underway: 2 },
      vessels: [
        {
          name: 'USS Alpha',
          hullNumber: 'CVN-78',
          vesselType: 'carrier',
          region: 'Mediterranean Sea',
          regionLat: 35.0,
          regionLon: 14.0,
          deploymentStatus: 'deployed',
          strikeGroup: 'CSG-12',
          activityDescription: 'Operating',
          usniArticleUrl: 'https://news.usni.org/test',
          usniArticleDate: '2026-12-05',
        },
        {
          name: 'USS Beta',
          hullNumber: 'DDG-79',
          vesselType: 'destroyer',
          region: 'Mediterranean Sea',
          regionLat: 35.0,
          regionLon: 26.0,
          deploymentStatus: 'deployed',
          strikeGroup: 'CSG-12',
          activityDescription: 'Operating',
          usniArticleUrl: 'https://news.usni.org/test',
          usniArticleDate: '2026-12-05',
        },
      ],
      strikeGroups: [],
      regions: ['Mediterranean Sea'],
      parsingWarnings: [],
      timestamp: new Date().toISOString(),
    };
    const merged = mergeUSNIWithAIS([], report, []);
    expect(merged.clusters).toHaveLength(1);
    const c = merged.clusters[0]!;
    expect(c.vessels.some((v) => v.lat === c.lat && v.lon === c.lon)).toBe(true);
  });

  it('re-anchors DeckGLMap flight and vessel clusters when time-range filtering drops the original anchor', () => {
    const now = Date.now();
    const hour = 3600 * 1000;
    const oldAnchorFlight = { ...makeFlight('old', 24.0, 118.0), lastSeen: new Date(now - 72 * hour) };
    const freshFlightA = { ...makeFlight('a', 24.5, 119.0), lastSeen: new Date(now - hour) };
    const freshFlightB = { ...makeFlight('b', 25.0, 120.0), lastSeen: new Date(now - hour) };
    const oldAnchorVessel = makeVessel('old', 26.0, 56.0, { lastAisUpdate: new Date(now - 72 * hour) });
    const freshVesselA = makeVessel('a', 26.5, 56.5, { lastAisUpdate: new Date(now - hour) });
    const freshVesselB = makeVessel('b', 27.0, 57.0, { lastAisUpdate: new Date(now - hour) });

    const deck = Object.create(DeckGLMap.prototype) as {
      state: { timeRange: string };
      filterMilitaryFlightClustersByTime: (clusters: unknown[]) => Array<{ lat: number; lon: number; flightCount: number; flights: MilitaryFlight[] }>;
      filterMilitaryVesselClustersByTime: (clusters: unknown[]) => Array<{ lat: number; lon: number; vesselCount: number; vessels: MilitaryVessel[] }>;
    };
    deck.state = { timeRange: '24h' };

    const filteredFlights = deck.filterMilitaryFlightClustersByTime([
      { id: 'fc', name: 'Test', lat: oldAnchorFlight.lat, lon: oldAnchorFlight.lon, flightCount: 3, flights: [oldAnchorFlight, freshFlightA, freshFlightB] },
    ]);
    expect(filteredFlights).toHaveLength(1);
    expect(filteredFlights[0]!.flightCount).toBe(2);
    expect([freshFlightA, freshFlightB].some((f) => f.lat === filteredFlights[0]!.lat && f.lon === filteredFlights[0]!.lon)).toBe(true);
    expect(filteredFlights[0]!.lat).not.toBe(oldAnchorFlight.lat);

    const filteredVessels = deck.filterMilitaryVesselClustersByTime([
      { id: 'vc', name: 'Test', lat: oldAnchorVessel.lat, lon: oldAnchorVessel.lon, vesselCount: 3, vessels: [oldAnchorVessel, freshVesselA, freshVesselB] },
    ]);
    expect(filteredVessels).toHaveLength(1);
    expect(filteredVessels[0]!.vesselCount).toBe(2);
    expect([freshVesselA, freshVesselB].some((v) => v.lat === filteredVessels[0]!.lat && v.lon === filteredVessels[0]!.lon)).toBe(true);
    expect(filteredVessels[0]!.lat).not.toBe(oldAnchorVessel.lat);
  });

  it('picks a Pacific member across the antimeridian using circular mean longitude', () => {
    const a = { lat: 15, lon: 179 };
    const b = { lat: 15, lon: -179 };
    const c = { lat: 15, lon: 179.5 };
    const anchor = pickClusterAnchor([a, b, c]);
    expect(anchor).toBe(c);
  });

  it('throws when pickClusterAnchor receives an empty member list', () => {
    expect(() => pickClusterAnchor([])).toThrow('pickClusterAnchor requires at least one member');
  });
});

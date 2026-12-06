import { describe, expect, it } from 'vitest';

import type { MilitaryFlight, MilitaryVessel } from '@/types';
import { clusterFlights } from '@/services/military-flights';
import { clusterVessels } from '@/services/military-vessels';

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
    lastUpdate: new Date(),
    confidence: 'high',
    isInteresting: false,
  };
}

function makeVessel(id: string, lat: number, lon: number): MilitaryVessel {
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
});

import { describe, expect, it, vi } from 'vitest';

import { CountryIntelManager } from '@/app/country-intel';
import type { AppContext } from '@/app/app-context';
import { DeckGLMap } from '@/components/DeckGLMap';
import { GlobeMap } from '@/components/GlobeMap';
import type { CyberThreat, InternetOutage } from '@/types';
import type { DdosLocationHit, TrafficAnomaly } from '@/generated/client/worldmonitor/infrastructure/v1/service_client';

type DeckHost = {
  createCyberThreatsLayer(threats: CyberThreat[]): { props: { data: CyberThreat[] } };
  createOutagesLayer(outages: InternetOutage[]): { props: { data: InternetOutage[] } };
  createTrafficAnomaliesLayer(anomalies: TrafficAnomaly[]): { props: { data: TrafficAnomaly[] } };
  createDdosLocationsLayer(hits: DdosLocationHit[]): { props: { data: DdosLocationHit[] } };
};

type GlobeHost = {
  setCyberThreats(threats: CyberThreat[]): void;
  setOutages(outages: InternetOutage[]): void;
  setTrafficAnomalies(anomalies: TrafficAnomaly[]): void;
  setDdosLocations(hits: DdosLocationHit[]): void;
  flushMarkers(): void;
  cyberMarkers: Array<{ id: string; _lat: number; _lng: number }>;
  outageMarkers: Array<{ id: string; _lat: number; _lng: number }>;
  trafficAnomalyMarkers: Array<{ id: string; _lat: number; _lng: number }>;
  ddosMarkers: Array<{ id: string; _lat: number; _lng: number }>;
};

const deckHost = (): DeckHost => Object.create(DeckGLMap.prototype) as DeckHost;
const globeHost = (): GlobeHost =>
  Object.assign(Object.create(GlobeMap.prototype), { flushMarkers: () => {} }) as GlobeHost;

const makeThreat = (id: string, lat: number | undefined, lon: number | undefined): CyberThreat => ({
  id,
  type: 'c2_server',
  source: 'feodo',
  indicator: '192.0.2.1',
  indicatorType: 'ip',
  lat: lat as number,
  lon: lon as number,
  severity: 'high',
  tags: [],
});

const makeOutage = (id: string, lat: number, lon: number): InternetOutage => ({
  id,
  title: 'Outage',
  link: 'https://radar.cloudflare.com/outage-center',
  description: '',
  pubDate: new Date('2026-12-06T00:00:00Z'),
  country: 'French Polynesia',
  lat,
  lon,
  severity: 'major',
  categories: ['Cloudflare Radar'],
});

const makeAnomaly = (uuid: string, latitude: number, longitude: number): TrafficAnomaly => ({
  uuid,
  type: 'LOCATION',
  status: 'ONGOING',
  startDate: Date.parse('2026-12-06T00:00:00Z'),
  endDate: 0,
  asn: '',
  asnName: '',
  locationCode: 'PF',
  locationName: 'French Polynesia',
  latitude,
  longitude,
});

const makeDdos = (countryCode: string, latitude: number, longitude: number): DdosLocationHit => ({
  countryCode,
  countryName: countryCode,
  percentage: 12.5,
  latitude,
  longitude,
});

describe('DeckGLMap never plots 0,0 or missing coordinates', () => {
  it('filters unlocated and 0,0 cyber threats out of cyber-threats-layer', () => {
    const layer = deckHost().createCyberThreatsLayer([
      makeThreat('located', 48.85, 2.35),
      makeThreat('null-island', 0, 0),
      makeThreat('missing', undefined, undefined),
    ]);
    expect(layer.props.data.map(t => t.id)).toEqual(['located']);
  });

  it('filters 0,0 outages, traffic anomalies, and DDoS locations', () => {
    const map = deckHost();
    expect(map.createOutagesLayer([
      makeOutage('pf', -17.66, -149.42),
      makeOutage('zero', 0, 0),
    ]).props.data.map(o => o.id)).toEqual(['pf']);

    expect(map.createTrafficAnomaliesLayer([
      makeAnomaly('pf', -17.66, -149.42),
      makeAnomaly('zero', 0, 0),
    ]).props.data.map(a => a.uuid)).toEqual(['pf']);

    expect(map.createDdosLocationsLayer([
      makeDdos('PF', -17.66, -149.42),
      makeDdos('ZZ', 0, 0),
    ]).props.data.map(h => h.countryCode)).toEqual(['PF']);
  });
});

describe('GlobeMap never plots 0,0 or missing coordinates', () => {
  it('filters unlocated and 0,0 markers for cyber threats, outages, traffic anomalies, and DDoS', () => {
    const globe = globeHost();
    globe.setCyberThreats([
      makeThreat('located', 48.85, 2.35),
      makeThreat('null-island', 0, 0),
      makeThreat('missing', undefined, undefined),
    ]);
    expect(globe.cyberMarkers.map(m => m.id)).toEqual(['located']);

    globe.setOutages([
      makeOutage('pf', -17.66, -149.42),
      makeOutage('zero', 0, 0),
    ]);
    expect(globe.outageMarkers.map(m => m.id)).toEqual(['pf']);

    globe.setTrafficAnomalies([
      makeAnomaly('pf', -17.66, -149.42),
      makeAnomaly('zero', 0, 0),
    ]);
    expect(globe.trafficAnomalyMarkers.map(m => m.id)).toEqual(['pf']);

    globe.setDdosLocations([
      makeDdos('PF', -17.66, -149.42),
      makeDdos('ZZ', 0, 0),
    ]);
    expect(globe.ddosMarkers.map(m => m.id)).toEqual(['ddos-PF']);
  });
});

describe('CountryIntelManager outage attribution', () => {
  it('does not count a labeled microstate outage in a neighboring country whose polygon contains its centroid', async () => {
    const intel = new CountryIntelManager({
      latestClusters: [],
      intelligenceCache: {
        outages: [
          { ...makeOutage('ad-1', 42.54, 1.57), country: 'Andorra' },
          { ...makeOutage('es-1', 40.42, -3.7), country: 'Spain' },
        ],
      },
    } as unknown as AppContext);
    Reflect.set(intel, 'isInCountry', vi.fn(() => true));

    const spain = await intel.getCountrySignals('ES', 'Spain');
    const andorra = await intel.getCountrySignals('AD', 'Andorra');
    expect(spain.outages).toBe(1);
    expect(andorra.outages).toBe(1);
  });
});

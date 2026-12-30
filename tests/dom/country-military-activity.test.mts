import { describe, expect, it, vi } from 'vitest';
import { CountrySectionError } from '@/services/country-brief-error';
import { createHostCountryFetch } from '@/services/country-brief-host-transport';
import { MaritimeServiceClient } from '@/generated/client/worldmonitor/maritime/v1/service_client';
import type { CountryBriefSource } from '@/services/country-brief-source';

vi.mock('@/utils', () => import('@/utils/circuit-breaker'));
vi.mock('@/services/maritime', () => ({ registerAisCallback: vi.fn(), unregisterAisCallback: vi.fn(), isAisConfigured: () => false, initAisStream: vi.fn() }));
vi.mock('@/services/related-assets', () => ({ preloadInfrastructureTables: async () => {}, getNearbyInfrastructure: () => [{ id: 'base', name: 'Controlled base', distanceKm: 25 }] }));
import { isCountryActivityCoordinate, loadHostCountryMilitaryActivity, projectCountryMilitaryActivity, projectCountryMilitarySignalCounts } from '@/services/country-military-activity';
import * as geometry from '@/services/country-geometry';
import { classifyMilitaryVessel } from '@/services/military-vessels';
import { projectQualifiedCountrySignals, unavailableCountrySignal } from '../../shared/country-signal-observations';

const own = { lat: 38, lon: -77, operatorCountry: 'US' };
const foreign = { lat: 39, lon: -76, operatorCountry: 'United Kingdom' };
const outside = { lat: 52, lon: 0, operatorCountry: 'US' };
const flight = (id: string, item = own) => ({ id, location: { latitude: item.lat, longitude: item.lon }, operatorCountry: item.operatorCountry });
function source(flights: (args: { cursor: string }, options: { signal: AbortSignal }) => unknown, aisAvailable = true) {
  return {
    countryFlightPage: (_code: string, _window: number, cursor: string, signal: AbortSignal) => flights({ cursor }, { signal }),
    military: { listMilitaryFlights: flights, getUSNIFleetReport: async () => ({}) },
    vessels: { getVesselSnapshot: async () => ({ dataAvailable: aisAvailable, snapshot: { snapshotAt: Date.now(), status: { connected: true }, candidateReports: [{ mmsi: '235123456', name: 'Controlled AIS', shipType: 35, lat: 38, lon: -77, timestamp: Date.now() }] } }) },
  } as unknown as CountryBriefSource;
}

describe('shared country military observations', () => {
  it('shares near and inside Signal counts without treating absent observations as zero', () => {
    const near = { lat: 50, lon: -77, operatorCountry: 'GB' };
    expect(projectCountryMilitarySignalCounts('US', [own, near, outside], [foreign, near])).toEqual({ militaryFlights: 2, militaryFlightsInCountry: 1, militaryVessels: 2, militaryVesselsInCountry: 1 });
    expect(projectCountryMilitarySignalCounts('US', null, [])).toEqual({ militaryFlights: null, militaryFlightsInCountry: null, militaryVessels: 0, militaryVesselsInCountry: 0 });
  });

  it('keeps precise negative geometry for inside Signals while retaining near-country activity', () => {
    vi.spyOn(geometry, 'isCoordinateInCountry').mockImplementation((_lat, lon) => lon === 2.3522);
    const paris = { lat: 48.8566, lon: 2.3522, operatorCountry: 'FR' };
    const zurich = { lat: 47.3769, lon: 8.5417, operatorCountry: 'CH' };
    expect(projectCountryMilitarySignalCounts('FR', [paris, zurich], [])).toEqual({ militaryFlights: 2, militaryFlightsInCountry: 1, militaryVessels: 0, militaryVesselsInCountry: 0 });
  });
  it('uses coarse bounds only when geometry is unavailable and retains precise inclusion outside them', () => {
    const coordinate = vi.spyOn(geometry, 'isCoordinateInCountry').mockReturnValue(null);
    expect(isCountryActivityCoordinate(48.8566, 2.3522, 'FR')).toBe(true);
    expect(isCountryActivityCoordinate(52, 0, 'FR')).toBe(false);
    coordinate.mockReturnValue(true);
    expect(isCountryActivityCoordinate(52, 0, 'FR')).toBe(true);
    expect(isCountryActivityCoordinate(Number.NaN, 0, 'FR')).toBe(false);
    expect(isCountryActivityCoordinate(52, Number.POSITIVE_INFINITY, 'FR')).toBe(false);
  });
  it('does not count a neighboring observation rejected by precise country geometry', () => {
    vi.spyOn(geometry, 'isCoordinateInCountry').mockImplementation((_lat, lon) => lon === 2.3522);
    const paris = { lat: 48.8566, lon: 2.3522, operatorCountry: 'FR' };
    const zurich = { lat: 47.3769, lon: 8.5417, operatorCountry: 'CH' };
    expect(isCountryActivityCoordinate(zurich.lat, zurich.lon, 'FR')).toBe(false);
    const summary = projectCountryMilitaryActivity('FR', 'France', [paris, zurich], [zurich]);
    expect(summary.ownFlights).toBe(1);
    expect(summary.foreignFlights).toBe(0);
    expect(summary.nearbyVessels).toBe(0);
    expect(summary.foreignPresence).toBe(false);
  });
  it('uses geography, own operator normalization and foreign vessels instead of counting the global snapshot', () => {
    const summary = projectCountryMilitaryActivity('US', 'United States', [own, foreign, outside], [foreign, outside]);
    expect(summary.ownFlights).toBe(1);
    expect(summary.foreignFlights).toBe(1);
    expect(summary.nearbyVessels).toBe(1);
    expect(summary.foreignPresence).toBe(true);
    expect(summary.nearestBases[0]?.name).toBe('Controlled base');
  });
  it('represents unavailable sources separately from confirmed empty observations', () => {
    expect(projectCountryMilitaryActivity('US', 'United States', null, []).ownFlights).toBeNull();
    expect(projectCountryMilitaryActivity('US', 'United States', null, []).foreignPresence).toBeNull();
    expect(projectCountryMilitaryActivity('US', 'United States', [], []).foreignPresence).toBe(false);
    expect(projectCountryMilitaryActivity('US', 'United States', null, [foreign]).foreignPresence).toBe(true);
  });
  it('preserves the website classification for generic AIS military activity and excludes a civil vessel', () => {
    expect(classifyMilitaryVessel({ mmsi: '235123456', name: 'Controlled AIS', shipType: 35, lat: 38, lon: -77 })?.vesselType).toBe('unknown');
    expect(classifyMilitaryVessel({ mmsi: '235123456', name: 'Controlled cargo', shipType: 70, lat: 38, lon: -77 })).toBeNull();
    expect(classifyMilitaryVessel({ mmsi: '235123456', name: 'Liaoning', lat: 0, lon: 0 })?.confidence).toBe('high');
    expect(classifyMilitaryVessel({ mmsi: '235123456', name: 'CVN-78', lat: 0, lon: 0 })?.confidence).toBe('high');
  });
  it.each([
    { code: 'DE', country: 'Germany', lat: 53.5, lon: 10, expected: 1 },
    { code: 'AT', country: 'Austria', lat: 48.2, lon: 16.4, expected: 0 },
  ])('counts military evidence and excludes civilian candidates in $country', async ({ code, country, lat, lon, expected }) => {
    vi.spyOn(geometry, 'hasCountryGeometry').mockReturnValue(true);
    vi.spyOn(geometry, 'isCoordinateInCountry').mockImplementation((latitude, longitude) => latitude === lat && longitude === lon);
    const reader = source(vi.fn().mockResolvedValue({ flights: [] }));
    const timestamp = Date.now();
    const civilians = [50, 52, 55, 70].map((shipType, index) => ({
      mmsi: String(211001000 + index), name: shipType === 52 ? 'TUG 16' : 'Controlled civilian candidate', shipType, lat, lon, timestamp,
    }));
    const military = { mmsi: '211123450', name: 'Controlled military report', shipType: 35, lat: 53.5, lon: 10, timestamp };
    reader.vessels.getVesselSnapshot = vi.fn().mockResolvedValue({ dataAvailable: true, snapshot: {
      snapshotAt: timestamp, status: { connected: true }, candidateReports: [...civilians, military],
    } });
    const summary = await loadHostCountryMilitaryActivity(reader, code, country, new AbortController().signal);
    expect(summary.signalCounts).toMatchObject({ militaryVessels: expected, militaryVesselsInCountry: expected });
    expect(summary.nearbyVessels).toBe(expected);
  });
  it('follows flight pages and retains vessels when flight pagination fails', async () => {
    const flights = vi.fn().mockImplementation(async (args: { cursor: string }) => args.cursor ? { flights: [flight('foreign', foreign)], pagination: { nextCursor: '' } } : { flights: [flight('own')], pagination: { nextCursor: 'next' } });
    const summary = await loadHostCountryMilitaryActivity(source(flights), 'US', 'United States', new AbortController().signal);
    expect(summary.signalCounts).toEqual({ militaryFlights: 2, militaryFlightsInCountry: 2, militaryVessels: 1, militaryVesselsInCountry: 1 });
    expect(summary.ownFlights).toBe(1);
    expect(summary.foreignFlights).toBe(1);
    expect(summary.nearbyVessels).toBe(1);
    expect(flights.mock.calls.some(([args]) => args.cursor === 'next')).toBe(true);
    flights.mockImplementation(async () => ({ flights: [flight('own')], pagination: { nextCursor: 'same' } }));
    const partial = await loadHostCountryMilitaryActivity(source(flights), 'US', 'United States', new AbortController().signal);
    expect(partial.ownFlights).toBeNull();
    expect(partial.nearbyVessels).toBe(1);
    expect(partial.signalCounts.militaryFlights).toBeNull();
    expect(partial.signalCounts.militaryVessels).toBe(1);
    expect(partial.coverageNotes.join(' ')).toContain('not a zero');
  });
  it.each(['US', 'GB', 'RU'])('reads one valid global AIS candidate snapshot for %s', async code => {
    const reader = source(vi.fn().mockResolvedValue({ flights: [flight('own')] }));
    const snapshot = reader.vessels.getVesselSnapshot;
    reader.vessels.getVesselSnapshot = vi.fn(snapshot);
    await loadHostCountryMilitaryActivity(reader, code, code, new AbortController().signal);
    expect(reader.vessels.getVesselSnapshot).toHaveBeenCalledExactlyOnceWith({ neLat: 0, neLon: 0, swLat: 0, swLon: 0, includeCandidates: true, includeTankers: false }, { signal: expect.any(AbortSignal) });
  });
  it('skips invalid military report dates while retaining valid observations and partial coverage', async () => {
    const reader = source(vi.fn().mockResolvedValue({ flights: [flight('own')] }));
    reader.vessels.getVesselSnapshot = vi.fn().mockResolvedValue({ dataAvailable: true, snapshot: { snapshotAt: Date.now(), status: { connected: true }, candidateReports: [
      { mmsi: '235123456', name: 'Valid', shipType: 35, lat: 38, lon: -77, timestamp: Date.now() },
      ...[0, Number.NaN, Date.now() + 600_000].map((timestamp, index) => ({ mmsi: String(235123457 + index), name: 'Invalid', shipType: 35, lat: 38, lon: -77, timestamp })),
    ] } });
    const summary = await loadHostCountryMilitaryActivity(reader, 'US', 'United States', new AbortController().signal);
    expect(summary.nearbyVessels).toBe(1);
    expect(summary.foreignPresence).toBe(true);
    expect(summary.coverage).toBe('partial');
    expect(summary.coverageNotes.join(' ')).toContain('3 military reports with invalid dates excluded');
  });
  it.each([
    { name: 'empty ID', id: '', description: 'Malformed disruption' },
    { name: 'overlong ID', id: 'x'.repeat(201), description: 'Malformed disruption' },
    { name: 'empty description', id: 'missing-description', description: '' },
  ])('retains combined Signals when a local AIS disruption has an $name', async invalid => {
    const reader = source(vi.fn().mockResolvedValue({ flights: [], pagination: { nextCursor: '' } }));
    const valid = { id: 'valid-disruption', description: 'Valid AIS disruption', location: { latitude: 38, longitude: -77 }, severity: 'AIS_DISRUPTION_SEVERITY_HIGH' };
    const snapshot = { snapshotAt: Date.now(), status: { connected: true }, candidateReports: [], disruptions: [valid] };
    reader.vessels.getVesselSnapshot = vi.fn().mockResolvedValue({ dataAvailable: true, snapshot });
    reader.military.getUSNIFleetReport = vi.fn().mockResolvedValue({ report: { vessels: [], articleDate: '2026-10-18', timestamp: Date.now() } });
    const baseline = await loadHostCountryMilitaryActivity(reader, 'US', 'United States', new AbortController().signal);
    expect(baseline.qualified.partial).toBe(false);
    snapshot.disruptions.push({ ...valid, id: invalid.id, description: invalid.description });
    const summary = await loadHostCountryMilitaryActivity(reader, 'US', 'United States', new AbortController().signal);
    const other = { ...unavailableCountrySignal('US', 'outages', ''), state: 'observed' as const, reason: null, observations: [{ id: 'other-family', family: 'outages' as const, type: 'internet_outage', severity: 'medium' as const, title: 'Independent source observation', source: 'Controlled source', eventAt: null, snapshotAt: null, timeBasis: 'unknown' as const }] };
    const combined = projectQualifiedCountrySignals('US', [summary.qualified, other]);
    expect(combined.observations.map(row => row.id)).toEqual(['valid-disruption', 'other-family']);
    expect(combined.details).toMatchObject({ high: 1, medium: 1 });
    expect(summary.qualified.partial).toBe(true);
  });
  it('retains flights on an AIS outage and does not claim no foreign presence', async () => {
    const flights = vi.fn().mockResolvedValue({ flights: [flight('own')], pagination: { nextCursor: '' } });
    const summary = await loadHostCountryMilitaryActivity(source(flights, false), 'US', 'United States', new AbortController().signal);
    expect(summary.ownFlights).toBe(1);
    expect(summary.nearbyVessels).toBeNull();
    expect(summary.signalCounts.militaryFlights).toBe(1);
    expect(summary.signalCounts.militaryVessels).toBeNull();
    expect(summary.foreignPresence).toBeNull();
  });  it('retains independent observations when the fleet report is malformed', async () => {
    const flights = vi.fn().mockResolvedValue({ flights: [flight('own')], pagination: { nextCursor: '' } });
    const reader = source(flights);
    reader.military.getUSNIFleetReport = vi.fn().mockResolvedValue({ report: { vessels: [], timestamp: Number.NaN } });
    const summary = await loadHostCountryMilitaryActivity(reader, 'US', 'United States', new AbortController().signal);
    expect(summary.ownFlights).toBe(1);
    expect(summary.nearbyVessels).toBe(1);
    expect(summary.coverageNotes).toContain('USNI fleet roster unavailable.');
  });

});

// #11665: an API-key, operator or MCP connection gets the AIS snapshot without
// ship positions. Its empty candidate list is "withheld", not "no ships".
describe('AIS ship positions withheld from this connection', () => {
  const disruption = { id: 'withheld-disruption', description: 'AIS gap near the coast', location: { latitude: 38, longitude: -77 }, severity: 'AIS_DISRUPTION_SEVERITY_HIGH' };
  const withheldSnapshot = () => ({ dataAvailable: true, positionsWithheld: true, snapshot: { snapshotAt: Date.now(), status: { connected: true }, candidateReports: [], disruptions: [disruption] } });
  it.each([
    { name: 'with the fleet report', fleet: { report: { vessels: [], articleDate: '2026-12-20', timestamp: Date.now() } } },
    { name: 'without the fleet report', fleet: null },
  ])('reports vessel counts as unavailable, not zero, $name', async ({ fleet }) => {
    const reader = source(vi.fn().mockResolvedValue({ flights: [flight('own')], pagination: { nextCursor: '' } }));
    reader.vessels.getVesselSnapshot = vi.fn().mockResolvedValue(withheldSnapshot());
    reader.military.getUSNIFleetReport = fleet ? vi.fn().mockResolvedValue(fleet) : vi.fn().mockRejectedValue(new Error('fleet down'));
    const summary = await loadHostCountryMilitaryActivity(reader, 'US', 'United States', new AbortController().signal);
    expect(summary.signalCounts).toEqual({ militaryFlights: 1, militaryFlightsInCountry: 1, militaryVessels: null, militaryVesselsInCountry: null });
    expect(summary.nearbyVessels).toBeNull();
    expect(summary.foreignPresence).toBeNull();
    expect(summary.coverage).toBe('partial');
    expect(summary.deniedSignalFields).toEqual(['militaryVessels', 'militaryVesselsInCountry']);
    expect(summary.coverageNotes.join(' ')).toContain('Live ship positions are withheld on this connection');
    expect(summary.coverageNotes.join(' ')).not.toContain('relay sample of up to 1,500 candidates');
    expect(summary.qualified.observations.map(row => row.id)).toContain('withheld-disruption');
    expect(summary.qualified.observations.map(row => row.id)).not.toContain('country-vessels');
  });  it('keeps the AIS disruption family observed when flights fail and positions are withheld', async () => {
    const reader = source(vi.fn().mockRejectedValue(new Error('flights down')));
    reader.vessels.getVesselSnapshot = vi.fn().mockResolvedValue(withheldSnapshot());
    reader.military.getUSNIFleetReport = vi.fn().mockResolvedValue({ report: { vessels: [], articleDate: '2026-12-20', timestamp: Date.now() } });
    const summary = await loadHostCountryMilitaryActivity(reader, 'US', 'United States', new AbortController().signal);
    expect(summary.signalCounts.militaryVessels).toBeNull();
    expect(summary.qualified.state).toBe('observed');
    expect(summary.qualified.observations.map(row => row.id)).toEqual(['withheld-disruption']);
    expect(() => projectQualifiedCountrySignals('US', [summary.qualified])).not.toThrow();
  });
  it('keeps vessel counts withheld when the withheld snapshot itself is degraded', async () => {
    const reader = source(vi.fn().mockResolvedValue({ flights: [flight('own')], pagination: { nextCursor: '' } }));
    reader.vessels.getVesselSnapshot = vi.fn().mockResolvedValue({ dataAvailable: false, positionsWithheld: true, fetchedAt: 0 });
    reader.military.getUSNIFleetReport = vi.fn().mockResolvedValue({ report: { vessels: [], articleDate: '2026-12-20', timestamp: Date.now() } });
    const summary = await loadHostCountryMilitaryActivity(reader, 'US', 'United States', new AbortController().signal);
    expect(summary.signalCounts).toMatchObject({ militaryVessels: null, militaryVesselsInCountry: null });
    expect(summary.deniedSignalFields).toEqual(['militaryVessels', 'militaryVesselsInCountry']);
    expect(summary.coverage).toBe('partial');
  });
  it.each([
    { name: 'withheld', positionsWithheld: true, vessels: null },
    { name: 'merely down', positionsWithheld: undefined, vessels: 1 },
  ])('reads a degraded snapshot through the host transport when positions are $name', async ({ positionsWithheld, vessels }) => {
    const hostFetch = createHostCountryFetch(async (_name, args) => ({
      state: 'unavailable', section: (args as { section: string }).section, reason: 'The live AIS snapshot is unavailable or stale.', ...(positionsWithheld ? { positionsWithheld } : {}),
    }));
    const client = new MaritimeServiceClient('https://www.worldmonitor.app', { fetch: hostFetch });
    const reader = source(vi.fn().mockResolvedValue({ flights: [flight('own')], pagination: { nextCursor: '' } }));
    reader.vessels.getVesselSnapshot = (request, options) => client.getVesselSnapshot(request, options);
    reader.military.getUSNIFleetReport = vi.fn().mockResolvedValue({ report: { articleDate: '2026-12-20', timestamp: Date.now(), vessels: [
      { name: 'USS Controlled', hullNumber: 'DDG-1', vesselType: 'destroyer', region: 'Controlled', regionLat: 38, regionLon: -77, deploymentStatus: 'deployed' },
    ] } });
    const summary = await loadHostCountryMilitaryActivity(reader, 'US', 'United States', new AbortController().signal);
    expect(summary.signalCounts.militaryVessels).toBe(vessels);
    expect(summary.deniedSignalFields).toEqual(vessels === null ? ['militaryVessels', 'militaryVesselsInCountry'] : []);
  });
});

it('keeps verified country empty flights observed and reports authorization loss for refresh retention', async () => {
  const reader = source(vi.fn().mockResolvedValue({ flights: [], pagination: { nextCursor: '' } }));
  const empty = await loadHostCountryMilitaryActivity(reader, 'US', 'United States', new AbortController().signal);
  expect(empty.signalCounts.militaryFlights).toBe(0);
  expect(empty.deniedSignalFields).toEqual([]);
  reader.countryFlightPage = vi.fn().mockRejectedValue(new CountrySectionError('locked', 'Not authorized'));
  reader.vessels.getVesselSnapshot = vi.fn().mockRejectedValue(new CountrySectionError('locked', 'Not authorized'));
  const denied = await loadHostCountryMilitaryActivity(reader, 'US', 'United States', new AbortController().signal);
  expect(denied.deniedSignalFields).toEqual(['militaryFlights', 'militaryFlightsInCountry', 'militaryVessels', 'militaryVesselsInCountry']);
  expect(denied.qualified).toMatchObject({ state: 'locked', observations: [] });
});

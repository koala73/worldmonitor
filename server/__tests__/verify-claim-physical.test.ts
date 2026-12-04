import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServerContext } from '../../src/generated/server/worldmonitor/news/v1/service_server';
import { sha256Hex } from '../_shared/hash';
import { MEDIA_SIGHTING_KEY_PREFIX } from '../_shared/media-provenance';
import type { CacheReadResult } from '../_shared/redis';
import { drainResponseHeaders } from '../_shared/response-headers';
import { classifyClaimCategory, resolveClaimSpacetime } from '../worldmonitor/news/v1/_claim-spacetime';
import { queryPhysicalSensors } from '../worldmonitor/news/v1/_physical-sensors';
import {
  runVerifyClaimPhysical,
  validateVerifyClaimPhysicalInput,
  verifyClaimPhysical,
} from '../worldmonitor/news/v1/verify-claim-physical';
import { placeSearchCacheKey } from '../worldmonitor/infrastructure/v1/search-place';

const T0 = Date.UTC(2026, 10, 10, 12, 0, 0);

function makeCacheReader(entries: Record<string, CacheReadResult>): (key: string, raw?: boolean) => Promise<CacheReadResult> {
  return async (key: string) => entries[key] ?? { status: 'miss' };
}

function hit(value: unknown): CacheReadResult {
  return { status: 'hit', value };
}

function errRead(message = 'redis error'): CacheReadResult {
  return { status: 'error', error: new Error(message) };
}

describe('VerifyClaimPhysical input validation', () => {
  it('rejects empty, overlong, single-coordinate, invalid-timestamp, >5 media URL, and SSRF URL inputs', async () => {
    const emptyRes = validateVerifyClaimPhysicalInput({ claim: '   ', mediaUrls: [] }, T0);
    expect(emptyRes.valid).toBeNull();
    expect(emptyRes.violations[0]?.field).toBe('claim');

    const overlong = validateVerifyClaimPhysicalInput({ claim: 'a'.repeat(301), mediaUrls: [] }, T0);
    expect(overlong.valid).toBeNull();
    expect(overlong.violations[0]?.field).toBe('claim');

    const latOnly = validateVerifyClaimPhysicalInput({ claim: 'Fire in Baku', lat: 40.4, mediaUrls: [] }, T0);
    expect(latOnly.valid).toBeNull();
    expect(latOnly.violations[0]?.field).toBe('lon');

    const badLat = validateVerifyClaimPhysicalInput({ claim: 'Fire in Baku', lat: 95, lon: 49.8, mediaUrls: [] }, T0);
    expect(badLat.valid).toBeNull();
    expect(badLat.violations[0]?.field).toBe('lat');

    const badTime = validateVerifyClaimPhysicalInput(
      { claim: 'Old fire', claimedAtMs: Date.UTC(1999, 1, 1), mediaUrls: [] },
      T0,
    );
    expect(badTime.valid).toBeNull();
    expect(badTime.violations[0]?.field).toBe('claimed_at_ms');

    const tooManyMedia = validateVerifyClaimPhysicalInput(
      {
        claim: 'Depot fire',
        mediaUrls: Array.from({ length: 6 }, (_, i) => `https://cdn.example.org/img-${i}.jpg`),
      },
      T0,
    );
    expect(tooManyMedia.valid).toBeNull();
    expect(tooManyMedia.violations[0]?.field).toBe('media_urls');

    const ssrfUrl = validateVerifyClaimPhysicalInput(
      {
        claim: 'Depot fire',
        mediaUrls: ['https://169.254.169.254/latest/meta-data'],
      },
      T0,
    );
    expect(ssrfUrl.valid).toBeNull();
    expect(ssrfUrl.violations[0]?.field).toBe('media_urls');

    const httpUrl = validateVerifyClaimPhysicalInput(
      {
        claim: 'Depot fire',
        mediaUrls: ['http://cdn.example.org/img.jpg'],
      },
      T0,
    );
    expect(httpUrl.valid).toBeNull();

    // Preserves valid (0, 0) equator/prime meridian coordinates.
    const equator = validateVerifyClaimPhysicalInput(
      { claim: 'Vessel incident off Gulf of Guinea', lat: 0, lon: 0, mediaUrls: [] },
      T0,
    );
    expect(equator.valid).toEqual({
      claim: 'Vessel incident off Gulf of Guinea',
      lat: 0,
      lon: 0,
      mediaUrls: [],
    });

    // Handler throws ValidationError on invalid requests.
    const ctx = {
      request: new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' }),
      pathParams: {},
      headers: {},
    } as ServerContext;
    await expect(verifyClaimPhysical(ctx, { claim: '', mediaUrls: [] })).rejects.toThrow();
  });
});

describe('Spacetime resolution and category classification', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('resolves explicit coords, curated catalogs, ambiguous conflicts, Nominatim cache, and rate-limited abstention', async () => {
    expect(classifyClaimCategory('NOTAM closes JFK runway after storm')).toBe('airspace_closure');
    expect(classifyClaimCategory('Tanker strike near Strait of Hormuz')).toBe('maritime_incident');
    expect(classifyClaimCategory('Major internet outage across Tehran')).toBe('infra_outage');
    expect(classifyClaimCategory('Refinery fire near port storage tanks')).toBe('fire_industrial');
    expect(classifyClaimCategory('Missile strike hits depot')).toBe('kinetic_strike');

    // Curated catalog match: Strait of Hormuz
    const hormuz = await resolveClaimSpacetime(
      { claim: 'Oil tanker reports strike near Strait of Hormuz', claimedAtMs: T0 },
      { nowMs: T0, readCache: makeCacheReader({}) },
    );
    expect(hormuz.resolvedSpacetime?.source).toBe('cluster');
    expect(hormuz.resolvedSpacetime?.locationConfidence).toBe(0.85);
    expect(hormuz.surface).toBe('maritime');

    // Curated catalog conflict (> 150 km apart): abstains below 0.75 floor
    const conflict = await resolveClaimSpacetime(
      { claim: 'Airport delays from JFK to LHR today', claimedAtMs: T0 },
      { nowMs: T0, readCache: makeCacheReader({}) },
    );
    expect(conflict.resolvedSpacetime?.source).toBe('abstained');
    expect(conflict.resolvedSpacetime?.locationConfidence).toBeLessThan(0.75);
    expect(conflict.abstentionReason).toBe('ambiguous_multiple_locations');

    // Cached Nominatim hit (specific city)
    const rotterdamKey = await placeSearchCacheKey('rotterdam');
    const cachedCity = await resolveClaimSpacetime(
      { claim: 'Warehouse blaze in Rotterdam port', claimedAtMs: T0 },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          [rotterdamKey]: hit([{ name: 'Rotterdam, Netherlands', lat: 51.92, lon: 4.48, kind: 'city' }]),
        }),
      },
    );
    expect(cachedCity.resolvedSpacetime?.source).toBe('geocoder');
    expect(cachedCity.resolvedSpacetime?.locationConfidence).toBeGreaterThanOrEqual(0.75);

    // Rate-limited Nominatim miss abstains gracefully without throwing
    const limited = await resolveClaimSpacetime(
      { claim: 'Refinery fire in Zaporizhzhia', claimedAtMs: T0 },
      {
        nowMs: T0,
        request: new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical'),
        readCache: makeCacheReader({}),
        cachedFetch: async (_k, _t, fetcher) => ({ data: await fetcher() as never, source: 'fresh', leader: true }),
        checkRateLimit: async () => ({ allowed: false, degraded: false, remaining: 0, limit: 1, resetAt: T0 + 1000 }),
      },
    );
    expect(limited.resolvedSpacetime).toBeNull();
    expect(limited.abstentionReason).toBe('geocoder_rate_limited');
  });
});

describe('Parallel sensor fan-out and Read Outcome semantics', () => {
  it('isolates sensor rejection and timeout via Promise.allSettled and sets X-No-Cache via verifyClaimPhysical', async () => {
    const req = new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' });
    const ctx = { request: req, pathParams: {}, headers: {} } as ServerContext;

    const readCache = makeCacheReader({
      'wildfire:fires:v1': hit({
        fetchedAt: T0 - 60_000,
        fireDetections: [
          {
            id: 'firms-99',
            location: { latitude: 26.56, longitude: 56.25 },
            brightness: 380,
            frp: 54,
            confidence: 'FIRE_CONFIDENCE_HIGH',
            satellite: 'VIIRS',
            detectedAt: T0 - 1_800_000,
            region: 'Gulf',
            dayNight: 'D',
            possibleExplosion: true,
            source: 'FIRMS',
            kind: 'hotspot',
            emergency: false,
            agencyFireId: '',
            agencyCode: '',
            fireSize: 0,
          },
        ],
      }),
      'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000 }),
      'thermal:escalation:v1': hit({ fetchedAt: '', observationWindowHours: 24, sourceVersion: 'v1', clusters: [], dataAvailable: true }),
    });

    const response = await runVerifyClaimPhysical(
      { claim: 'Refinery fire near coordinates', lat: 26.56, lon: 56.25, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        request: req,
        readCache,
        sensorDeps: {
          sensorTimeoutMs: 120,
          orbitalTimeoutMs: 120,
          readCache,
          adapters: {
            orbital: () => new Promise((resolve) => {
              setTimeout(() => resolve({
                modality: 'orbital',
                state: 'blind',
                summary: 'late',
                sourceKey: 'orbital:point-passes:v1',
                evidenceIds: [],
                reasonCode: 'late',
              }), 5_000);
            }),
          },
        },
      },
    );

    expect(response.physicalState).toBe('sensor-corroborated');
    expect(response.degraded).toBe(true);
    const orbitalObs = response.observations.find((o) => o.modality === 'orbital');
    const thermalObs = response.observations.find((o) => o.modality === 'thermal');
    expect(orbitalObs?.state).toBe('unavailable');
    expect(orbitalObs?.reasonCode).toBe('sensor_timeout');
    expect(thermalObs?.state).toBe('corroborated');
    expect(thermalObs?.evidenceIds).toEqual(['firms:firms-99']);

    // Verify handler wrapper marks response no-store when Redis is degraded/unavailable
    const handlerRes = await verifyClaimPhysical(ctx, {
      claim: 'Refinery fire near explicit point',
      lat: 26.56,
      lon: 56.25,
      claimedAtMs: T0,
      mediaUrls: [],
    });
    expect(handlerRes.degraded).toBe(true);
    expect(drainResponseHeaders(req)?.['X-No-Cache']).toBe('1');
  });

  it('enforces honest Read Outcome mapping across thermal, orbital, aviation, maritime, outage, and seismic adapters', async () => {
    const spacetime = {
      lat: 26.56,
      lon: 56.25,
      radiusKm: 75,
      windowStartMs: T0 - 12 * 3_600_000,
      windowEndMs: T0 + 2 * 3_600_000,
      source: 'explicit' as const,
      locationConfidence: 1.0,
    };

    // 1. Orbital cloud-obscured -> blind, Seismic under kinetic_strike -> blind, FIRMS old window -> blind,
    //    UKMTO inside AOR & fresh -> quiet, Aviation no airport nearby -> blind, Outage fresh -> quiet
    const oldSt = {
      ...spacetime,
      lat: 25.0,
      lon: 55.0,
      windowStartMs: T0 - 60 * 3_600_000,
      windowEndMs: T0 - 50 * 3_600_000,
    };
    const observations = await queryPhysicalSensors(
      oldSt,
      {
        resolvedSpacetime: oldSt,
        claimCategory: 'kinetic_strike',
        placeLabel: 'Arabian Sea',
        countryCode: null,
        countryName: null,
        surface: 'maritime',
        nearbyWatchedSiteId: 'chokepoint:hormuz',
        abstentionReason: null,
      },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [] }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000 }),
          'thermal:escalation:v1': hit({ fetchedAt: '', observationWindowHours: 24, sourceVersion: 'v1', clusters: [], dataAvailable: true }),
          'orbital:point-passes:v1:25.00:55.00': hit({
            stale: false,
            archiveStatus: 'complete',
            acquisitions: [
              {
                key: 's2-cloudy',
                profileId: 'sentinel-2',
                platform: 'sentinel-2a',
                orbit: 10,
                startMs: oldSt.windowStartMs + 3_600_000,
                endMs: oldSt.windowStartMs + 3_700_000,
                itemIds: ['S2A_CLOUDY'],
                archives: ['earth-search'],
                cloudCoverPct: 82,
                resolutionM: 10,
                imageUrl: '',
                passNoradId: 0,
                passTimeMs: 0,
              },
            ],
            passes: [],
          }),
          'seismology:earthquakes:v1': hit({ earthquakes: [] }),
          'seed-meta:seismology:earthquakes': hit({ fetchedAt: T0 - 60_000 }),
          'maritime:ukmto-incidents:v1': hit({ dataAvailable: true, fetchedAt: T0 - 60_000, stale: false, incidents: [] }),
        }),
        loadNotams: async () => ({
          data: { closedIcaos: [], restrictedIcaos: [], reasons: {}, coveredIcaos: ['OMDB'] },
          unavailable: false,
        }),
      },
    );

    const byMod = Object.fromEntries(observations.map((o) => [o.modality, o]));
    expect(byMod.thermal?.state).toBe('blind');
    expect(byMod.thermal?.reasonCode).toBe('thermal_outside_retention_window');
    expect(byMod.orbital?.state).toBe('blind');
    expect(byMod.orbital?.reasonCode).toBe('orbital_cloud_obscured');
    expect(byMod.orbital?.evidenceIds).toEqual(['stac:S2A_CLOUDY']);
    expect(byMod.seismic?.state).toBe('blind');
    expect(byMod.seismic?.reasonCode).toBe('seismic_below_detection_threshold');
    expect(byMod.maritime?.state).toBe('blind');
    expect(byMod.maritime?.reasonCode).toBe('maritime_snapshot_stale_or_outside_window');

    // Clear orbital imagery still remains blind (automated change scoring shadowed per #10708).
    const orbitalClear = await queryPhysicalSensors(
      spacetime,
      {
        resolvedSpacetime: spacetime,
        claimCategory: 'fire_industrial',
        placeLabel: 'Terminal',
        countryCode: null,
        countryName: null,
        surface: 'land',
        nearbyWatchedSiteId: 'port:bandar_abbas',
        abstentionReason: null,
      },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [] }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000 }),
          'thermal:escalation:v1': hit({ fetchedAt: '', observationWindowHours: 24, sourceVersion: 'v1', clusters: [], dataAvailable: true }),
          'orbital:point-passes:v1:26.56:56.25': hit({
            stale: false,
            archiveStatus: 'complete',
            acquisitions: [
              {
                key: 's2-clear',
                profileId: 'sentinel-2',
                platform: 'sentinel-2b',
                orbit: 12,
                startMs: T0 - 3_600_000,
                endMs: T0 - 3_500_000,
                itemIds: ['S2B_CLEAR'],
                archives: ['earth-search'],
                cloudCoverPct: 5,
                resolutionM: 10,
                imageUrl: '',
                passNoradId: 0,
                passTimeMs: 0,
              },
            ],
            passes: [],
          }),
        }),
      },
    );
    const clearOrb = orbitalClear.find((o) => o.modality === 'orbital');
    const quietThermal = orbitalClear.find((o) => o.modality === 'thermal');
    expect(clearOrb?.state).toBe('blind');
    expect(clearOrb?.reasonCode).toBe('orbital_imagery_uninspected');
    expect(clearOrb?.evidenceIds).toContain('stac:S2B_CLEAR');
    expect(quietThermal?.state).toBe('quiet');
  });

  it('corroborates and distinguishes aviation NOTAMs, maritime UKMTO/AOR, infrastructure outages, and earthquakes', async () => {
    // Aviation NOTAM closure -> corroborated, and normal ops -> quiet; historical window -> blind
    const airportSt = {
      lat: 40.6413,
      lon: -73.7781,
      radiusKm: 100,
      windowStartMs: T0 - 4 * 3_600_000,
      windowEndMs: T0 + 2 * 3_600_000,
      source: 'cluster' as const,
      locationConfidence: 0.85,
    };
    const avClosed = await queryPhysicalSensors(
      airportSt,
      {
        resolvedSpacetime: airportSt,
        claimCategory: 'airspace_closure',
        placeLabel: 'John F. Kennedy International (JFK)',
        countryCode: null,
        countryName: 'USA',
        surface: 'land',
        nearbyWatchedSiteId: null,
        abstentionReason: null,
      },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'aviation:delays:faa:v1': hit({ alerts: [] }),
          'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
        }),
        loadNotams: async () => ({
          data: { closedIcaos: ['KJFK'], restrictedIcaos: [], reasons: { KJFK: 'TFR closure' }, coveredIcaos: ['KJFK'] },
          unavailable: false,
        }),
      },
    );
    expect(avClosed[0]?.state).toBe('corroborated');
    expect(avClosed[0]?.evidenceIds).toContain('notam:KJFK');

    const avNormal = await queryPhysicalSensors(
      airportSt,
      {
        resolvedSpacetime: airportSt,
        claimCategory: 'airspace_closure',
        placeLabel: 'John F. Kennedy International (JFK)',
        countryCode: null,
        countryName: 'USA',
        surface: 'land',
        nearbyWatchedSiteId: null,
        abstentionReason: null,
      },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'aviation:delays:faa:v1': hit({ alerts: [] }),
          'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
        }),
        loadNotams: async () => ({
          data: { closedIcaos: [], restrictedIcaos: [], reasons: {}, coveredIcaos: ['KJFK'] },
          unavailable: false,
        }),
      },
    );
    expect(avNormal[0]?.state).toBe('quiet');

    // Outage country match -> corroborated, fresh no-match -> quiet
    const outageSt = {
      lat: 35.69,
      lon: 51.39,
      radiusKm: 150,
      windowStartMs: T0 - 6 * 3_600_000,
      windowEndMs: T0 + 2 * 3_600_000,
      source: 'geocoder' as const,
      locationConfidence: 0.8,
    };
    const outageHit = await queryPhysicalSensors(
      outageSt,
      {
        resolvedSpacetime: outageSt,
        claimCategory: 'infra_outage',
        placeLabel: 'Iran',
        countryCode: null,
        countryName: 'iran',
        surface: 'land',
        nearbyWatchedSiteId: null,
        abstentionReason: null,
      },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'infra:outages:v1': hit({
            fetchedAt: T0 - 60_000,
            outages: [
              {
                id: 'cf-ir-1',
                title: 'Iran national connectivity drop',
                link: '',
                description: '',
                detectedAt: T0 - 1_200_000,
                country: 'Iran',
                region: 'ME',
                severity: 'OUTAGE_SEVERITY_MAJOR',
                categories: [],
                cause: '',
                outageType: '',
                endedAt: 0,
              },
            ],
          }),
          'seed-meta:infra:outages': hit({ fetchedAt: T0 - 60_000 }),
        }),
      },
    );
    expect(outageHit[0]?.state).toBe('corroborated');
    expect(outageHit[0]?.evidenceIds).toEqual(['outage:cf-ir-1']);

    // Maritime UKMTO incident matched inside AOR vs outside AOR -> blind
    const redSeaSt = {
      lat: 13.0,
      lon: 43.3,
      radiusKm: 75,
      windowStartMs: T0 - 6 * 3_600_000,
      windowEndMs: T0 + 2 * 3_600_000,
      source: 'cluster' as const,
      locationConfidence: 0.85,
    };
    const ukmtoHit = await queryPhysicalSensors(
      redSeaSt,
      {
        resolvedSpacetime: redSeaSt,
        claimCategory: 'maritime_incident',
        placeLabel: 'Bab el-Mandeb',
        countryCode: 'YE',
        countryName: null,
        surface: 'maritime',
        nearbyWatchedSiteId: 'chokepoint:bab_el_mandeb',
        abstentionReason: null,
      },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'maritime:ukmto-incidents:v1': hit({
            dataAvailable: true,
            fetchedAt: T0 - 120_000,
            incidents: [
              {
                id: 'inc-2026-01',
                incidentNumber: 42,
                incidentType: 'Suspicious Approach',
                place: '50nm SW of Al Hudaydah',
                description: 'Small craft approached vessel',
                occurredAt: T0 - 600_000,
                reportedAt: T0 - 300_000,
                location: { latitude: 13.1, longitude: 43.2 },
              },
            ],
          }),
          'orbital:point-passes:v1:13.00:43.30': hit({ stale: true, archiveStatus: 'unavailable', acquisitions: [], passes: [] }),
        }),
      },
    );
    expect(ukmtoHit.find((o) => o.modality === 'maritime')?.state).toBe('corroborated');
    expect(ukmtoHit.find((o) => o.modality === 'maritime')?.evidenceIds).toEqual(['ukmto:inc-2026-01']);

    const balticSt = { ...redSeaSt, lat: 55.0, lon: 15.0 };
    const outsideAor = await queryPhysicalSensors(
      balticSt,
      {
        resolvedSpacetime: balticSt,
        claimCategory: 'maritime_incident',
        placeLabel: 'Baltic',
        countryCode: null,
        countryName: null,
        surface: 'maritime',
        nearbyWatchedSiteId: null,
        abstentionReason: null,
      },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'maritime:ukmto-incidents:v1': hit({ dataAvailable: true, fetchedAt: T0 - 120_000, incidents: [] }),
          'orbital:point-passes:v1:55.00:15.00': hit({ stale: true, archiveStatus: 'unavailable', acquisitions: [], passes: [] }),
        }),
      },
    );
    expect(outsideAor.find((o) => o.modality === 'maritime')?.state).toBe('blind');
    expect(outsideAor.find((o) => o.modality === 'maritime')?.reasonCode).toBe('maritime_outside_ukmto_aor');

    // Seismic earthquake match -> corroborated
    const quakeSt = {
      lat: 37.5,
      lon: 37.0,
      radiusKm: 75,
      windowStartMs: T0 - 6 * 3_600_000,
      windowEndMs: T0 + 2 * 3_600_000,
      source: 'explicit' as const,
      locationConfidence: 1.0,
    };
    const quakeObs = await queryPhysicalSensors(
      quakeSt,
      {
        resolvedSpacetime: quakeSt,
        claimCategory: 'kinetic_strike',
        placeLabel: '',
        countryCode: null,
        countryName: null,
        surface: 'land',
        nearbyWatchedSiteId: null,
        abstentionReason: null,
      },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'seismology:earthquakes:v1': hit({
            earthquakes: [
              {
                id: 'us7000abc',
                place: '20km NW of Gaziantep',
                magnitude: 4.8,
                depthKm: 10,
                location: { latitude: 37.4, longitude: 37.1 },
                occurredAt: T0 - 900_000,
                sourceUrl: '',
                source: 'USGS',
                category: 'earthquake',
              },
            ],
          }),
          'seed-meta:seismology:earthquakes': hit({ fetchedAt: T0 - 60_000 }),
          'wildfire:fires:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [] }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000 }),
          'orbital:point-passes:v1:37.50:37.00': hit({ stale: true, archiveStatus: 'unavailable', acquisitions: [], passes: [] }),
        }),
      },
    );
    const seismicMatch = quakeObs.find((o) => o.modality === 'seismic');
    expect(seismicMatch?.state).toBe('corroborated');
    expect(seismicMatch?.evidenceIds).toEqual(['seismic:us7000abc']);
    expect(seismicMatch?.summary).toContain('M4.8');
  });

  it('overrides corroborated sensors to contested-or-recycled when submitted media was recycled across windows', async () => {
    const mediaUrl = 'https://cdn.example.org/recycled-fire.jpg';
    const mediaKey = `${MEDIA_SIGHTING_KEY_PREFIX}url:${await sha256Hex(mediaUrl)}`;
    const priorMs = T0 - 7 * 24 * 3_600_000;

    const readCache = makeCacheReader({
      [mediaKey]: hit({
        url: mediaUrl,
        firstSeenAtMs: priorMs,
        firstSeenUploader: 'archive_channel',
        outlet: 'Archive Wire',
        title: '2024 refinery fire',
      }),
      'wildfire:fires:v1': hit({
        fetchedAt: T0 - 60_000,
        fireDetections: [
          {
            id: 'firms-hit-1',
            location: { latitude: 27.18, longitude: 56.27 },
            brightness: 375,
            frp: 42,
            confidence: 'FIRE_CONFIDENCE_HIGH',
            satellite: 'VIIRS',
            detectedAt: T0 - 300_000,
            region: 'Gulf',
            dayNight: 'N',
            possibleExplosion: true,
            source: 'FIRMS',
            kind: 'hotspot',
            emergency: false,
            agencyFireId: '',
            agencyCode: '',
            fireSize: 0,
          },
        ],
      }),
      'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000 }),
      'thermal:escalation:v1': hit({ fetchedAt: '', observationWindowHours: 24, sourceVersion: 'v1', clusters: [], dataAvailable: true }),
    });

    const response = await runVerifyClaimPhysical(
      {
        claim: 'Refinery fire tonight',
        lat: 27.18,
        lon: 56.27,
        claimedAtMs: T0,
        mediaUrls: [`${mediaUrl}?utm_source=x`],
      },
      {
        nowMs: T0,
        readCache,
        sensorDeps: {
          readCache,
          adapters: {
            orbital: async () => ({
              modality: 'orbital',
              state: 'blind',
              summary: 'uninspected clear SAR',
              sourceKey: 'orbital:point-passes:v1',
              evidenceIds: ['stac:S1_SCENE'],
              reasonCode: 'orbital_imagery_uninspected',
            }),
          },
        },
      },
    );

    expect(response.physicalState).toBe('contested-or-recycled');
    expect(response.mediaOrigins[0]?.recycledAcrossWindows).toBe(true);
    expect(response.mediaOrigins[0]?.priorTitle).toBe('2024 refinery fire');
    expect(response.verdictTrace?.overrides.some((o) => o.ruleId === 'rule:recycled_media_override')).toBe(true);
  });
});

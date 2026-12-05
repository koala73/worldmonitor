import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServerContext } from '../../src/generated/server/worldmonitor/news/v1/service_server';
import { sha256Hex } from '../_shared/hash';
import { PHYSICAL_VERDICT_CAVEAT } from '../../shared/physical-corroboration';
import { MEDIA_SIGHTING_KEY_PREFIX } from '../_shared/media-provenance';
import type { CacheReadResult } from '../_shared/redis';
import { drainResponseHeaders } from '../_shared/response-headers';
import {
  classifyClaimCategory,
  detectExplicitAirspaceClosureClaim,
  detectPowerGridClaim,
  extractCandidatePlacePhrase,
  extractClaimedMagnitude,
  resolveClaimSpacetime,
} from '../worldmonitor/news/v1/_claim-spacetime';
import { FIRMS_MONITORED_BBOXES, queryPhysicalSensors } from '../worldmonitor/news/v1/_physical-sensors';
import { classifyUkmtoWaterSurface, UKMTO_LAND_MASK_ROWS } from '../worldmonitor/news/v1/_ukmto-water-mask';
import {
  PHYSICAL_VERDICT_CACHE_KEY_PREFIX,
  PHYSICAL_VERDICT_CACHE_TTL_SECONDS,
  buildPhysicalVerdictCacheKey,
  isValidCachedPhysicalResponse,
  runVerifyClaimPhysical,
  validateVerifyClaimPhysicalInput,
  verifyClaimPhysical,
  verifyClaimPhysicalWithDeps,
} from '../worldmonitor/news/v1/verify-claim-physical';
import {
  fetchNominatimPlaces,
  GeocoderBudgetError,
  isCallerBudgetRefusal,
  placeSearchCacheKey,
} from '../worldmonitor/infrastructure/v1/search-place';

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
            emergency: true,
            agencyFireId: '',
            agencyCode: '',
            fireSize: 0,
          },
        ],
      }),
      'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000 }),
      'thermal:escalation:v1': hit({ fetchedAt: new Date(T0 - 60_000).toISOString(), observationWindowHours: 24, sourceVersion: 'v1', clusters: [], dataAvailable: true }),
    });

    const handlerMixed = await verifyClaimPhysicalWithDeps(
      ctx,
      { claim: 'Missile strike near coordinates', lat: 26.56, lon: 56.25, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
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

    expect(handlerMixed.physicalState).toBe('sensor-corroborated');
    expect(handlerMixed.degraded).toBe(true);
    const orbitalObs = handlerMixed.observations.find((o) => o.modality === 'orbital');
    const thermalObs = handlerMixed.observations.find((o) => o.modality === 'thermal');
    expect(orbitalObs?.state).toBe('unavailable');
    expect(orbitalObs?.reasonCode).toBe('sensor_timeout');
    expect(thermalObs?.state).toBe('corroborated');
    expect(thermalObs?.evidenceIds).toEqual(['firms:firms-99']);
    expect(drainResponseHeaders(req)?.['X-No-Cache']).toBe('1');

    // Verify clean (non-degraded) handler evaluation does not mark X-No-Cache
    const cleanReq = new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' });
    const cleanCtx = { request: cleanReq, pathParams: {}, headers: {} } as ServerContext;
    const cleanRes = await verifyClaimPhysicalWithDeps(
      cleanCtx,
      { claim: 'Refinery fire near coordinates', lat: 26.56, lon: 56.25, claimedAtMs: T0, mediaUrls: [] },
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
              evidenceIds: ['stac:S1_CLEAN'],
              reasonCode: 'orbital_imagery_uninspected',
            }),
          },
        },
      },
    );
    expect(cleanRes.degraded).toBe(false);
    expect(drainResponseHeaders(cleanReq)?.['X-No-Cache']).toBeUndefined();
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
      lat: 25.5,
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
          'thermal:escalation:v1': hit({ fetchedAt: new Date(T0 - 60_000).toISOString(), observationWindowHours: 24, sourceVersion: 'v1', clusters: [], dataAvailable: true }),
          'orbital:point-passes:v1:25.50:55.00': hit({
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
    expect(byMod.maritime?.reasonCode).toBe('maritime_outside_retention_window');

    // Clear orbital imagery still remains blind (automated change scoring shadowed per #10708).
    const orbitalClear = await queryPhysicalSensors(
      spacetime,
      {
        resolvedSpacetime: spacetime,
        claimCategory: 'kinetic_strike',
        placeLabel: 'Terminal',
        countryCode: null,
        countryName: null,
        surface: 'land',
        nearbyWatchedSiteId: 'port:bandar_abbas',
        abstentionReason: null,
      },
      {
        nowMs: T0,
        anchorMs: T0 - 3_600_000,
        readCache: makeCacheReader({
          'wildfire:fires:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [] }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000 }),
          'thermal:escalation:v1': hit({ fetchedAt: new Date(T0 - 60_000).toISOString(), observationWindowHours: 24, sourceVersion: 'v1', clusters: [], dataAvailable: true }),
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
          'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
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
          'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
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
        isCountryScoped: true,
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
            emergency: true,
            agencyFireId: '',
            agencyCode: '',
            fireSize: 0,
          },
        ],
      }),
      'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000 }),
      'thermal:escalation:v1': hit({ fetchedAt: new Date(T0 - 60_000).toISOString(), observationWindowHours: 24, sourceVersion: 'v1', clusters: [], dataAvailable: true }),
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

  it('hardens classification, Unicode geocoding, limiter 503 vs 429, and deadline exhaustion guards', async () => {
    expect(classifyClaimCategory('Warehouse fire near the airport')).toBe('fire_industrial');
    expect(classifyClaimCategory('NOTAM closes JFK runway after storm')).toBe('airspace_closure');
    expect(extractCandidatePlacePhrase('Factory fire in Évreux')).toBe('Évreux');
    expect(extractCandidatePlacePhrase('Factory fire in E\u0301vreux')).toBe('Évreux');
    expect(extractCandidatePlacePhrase('Warehouse blaze in Rotterdam port')).toBe('Rotterdam');
    expect(isCallerBudgetRefusal(new GeocoderBudgetError())).toBe(true);

    // Rate-limit service outage (503 degraded) reports geocoder_unavailable, distinct from 429
    const limiterOutage = await resolveClaimSpacetime(
      { claim: 'Factory fire in Évreux', claimedAtMs: T0 },
      {
        nowMs: T0,
        deadlineMs: Date.now() + 3_000,
        request: new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical'),
        readCache: makeCacheReader({}),
        cachedFetch: async (_k, _t, fetcher) => ({ data: await fetcher() as never, source: 'fresh', leader: true }),
        checkRateLimit: async () => ({ allowed: false, degraded: true, remaining: 0, limit: 1, resetAt: T0 + 1000 }),
      },
    );
    expect(limiterOutage.resolvedSpacetime).toBeNull();
    expect(limiterOutage.abstentionReason).toBe('geocoder_unavailable');

    // Slow rate-limit checks that pass the initial cutoff and exhaust deadlineMs skip the external fetch
    const nominatimFetch = vi.fn(async () => new Response('[]', { status: 200 }));
    let fakeNow = T0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    let capturedCallerLocalCheck: ((error: unknown) => boolean) | undefined;
    try {
      const checkRateLimitMock = vi.fn(async () => {
        fakeNow += 500;
        return { allowed: true, degraded: false, remaining: 5, limit: 6, resetAt: T0 + 1000 };
      });
      const exhausted = await resolveClaimSpacetime(
        { claim: 'Factory fire in Évreux', claimedAtMs: T0 },
        {
          nowMs: T0,
          deadlineMs: T0 + 1_000,
          request: new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical'),
          readCache: makeCacheReader({}),
          cachedFetch: async (_k, _t, fetcher, _negTtl, opts) => {
            capturedCallerLocalCheck = opts?.isCallerLocalError;
            return { data: await fetcher() as never, source: 'fresh', leader: true };
          },
          fetchFn: nominatimFetch,
          checkRateLimit: checkRateLimitMock,
        },
      );
      expect(checkRateLimitMock).toHaveBeenCalledTimes(2);
      expect(nominatimFetch).not.toHaveBeenCalled();
      expect(exhausted.resolvedSpacetime).toBeNull();
      expect(exhausted.abstentionReason).toBe('geocoder_budget_exhausted');
      expect(capturedCallerLocalCheck?.(new GeocoderBudgetError())).toBe(true);

      // Budget exhausted during caller-limit check (<= 50 ms remaining) skips the provider rate-limit check
      let preProviderNow = T0;
      nowSpy.mockImplementation(() => preProviderNow);
      const preProviderLimiter = vi.fn(async () => {
        preProviderNow = T0 + 960;
        return { allowed: true, degraded: false, remaining: 5, limit: 6, resetAt: T0 + 1000 };
      });
      const preProviderFetch = vi.fn(async () => new Response('[]', { status: 200 }));
      await expect(
        fetchNominatimPlaces('evreux', 'ip:1.2.3.4', {
          timeoutMs: 3_000,
          deadlineMs: T0 + 1_000,
          checkRateLimit: preProviderLimiter,
          fetchFn: preProviderFetch,
        }),
      ).rejects.toBeInstanceOf(GeocoderBudgetError);
      expect(preProviderLimiter).toHaveBeenCalledTimes(1);
      expect(preProviderFetch).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }

    // Deterministic deadline-clipped Nominatim fetch aborts throw caller-local GeocoderBudgetError
    // without confusing post-deadline provider HTTP errors with caller budget exhaustion.
    let abortListenerCount = 0;
    const slowNominatimFetch = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              abortListenerCount++;
              reject(init.signal?.reason ?? new DOMException('Aborted', 'TimeoutError'));
            },
            { once: true },
          );
        }),
    );
    let clippedNow = T0;
    const clippedNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clippedNow);
    try {
      await expect(
        fetchNominatimPlaces('evreux', 'ip:1.2.3.4', {
          timeoutMs: 3_000,
          deadlineMs: T0 + 80,
          checkRateLimit: async () => ({ allowed: true, degraded: false, remaining: 5, limit: 6, resetAt: T0 + 1000 }),
          fetchFn: slowNominatimFetch,
        }),
      ).rejects.toBeInstanceOf(GeocoderBudgetError);
      expect(slowNominatimFetch).toHaveBeenCalledTimes(1);
      expect(abortListenerCount).toBe(1);

      slowNominatimFetch.mockClear();
      abortListenerCount = 0;
      const clippedResolve = await resolveClaimSpacetime(
        { claim: 'Factory fire in Évreux', claimedAtMs: T0 },
        {
          nowMs: T0,
          deadlineMs: T0 + 420,
          request: new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical'),
          readCache: makeCacheReader({}),
          cachedFetch: async (_k, _t, fetcher) => ({ data: await fetcher() as never, source: 'fresh', leader: true }),
          fetchFn: slowNominatimFetch,
          checkRateLimit: async () => ({ allowed: true, degraded: false, remaining: 5, limit: 6, resetAt: T0 + 1000 }),
        },
      );
      expect(slowNominatimFetch).toHaveBeenCalledTimes(1);
      expect(abortListenerCount).toBe(1);
      expect(clippedResolve.resolvedSpacetime).toBeNull();
      expect(clippedResolve.abstentionReason).toBe('geocoder_budget_exhausted');

      // Non-abort provider HTTP 502 arriving after deadlineMs must remain a provider error
      await expect(
        fetchNominatimPlaces('evreux', 'ip:1.2.3.4', {
          timeoutMs: 3_000,
          deadlineMs: T0 + 500,
          checkRateLimit: async () => ({ allowed: true, degraded: false, remaining: 5, limit: 6, resetAt: T0 + 1000 }),
          fetchFn: async () => {
            clippedNow = T0 + 600;
            return new Response('Bad Gateway', { status: 502 });
          },
        }),
      ).rejects.toThrow('Nominatim search HTTP 502');
    } finally {
      clippedNowSpy.mockRestore();
    }

    // Geocoder service failure preventing sensor checks sets degraded=true + X-No-Cache=1;
    // a clean empty lookup remains non-degraded.
    const geoFailReq = new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' });
    const geoFailRes = await verifyClaimPhysicalWithDeps(
      { request: geoFailReq, pathParams: {}, headers: {} } as ServerContext,
      { claim: 'Factory fire in Évreux', claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({}),
        spacetimeDeps: {
          cachedFetch: async (_k, _t, fetcher) => ({ data: await fetcher() as never, source: 'fresh', leader: true }),
          checkRateLimit: async () => ({ allowed: false, degraded: true, remaining: 0, limit: 1, resetAt: T0 + 1000 }),
        },
      },
    );
    expect(geoFailRes.physicalState).toBe('media-only-unconfirmed');
    expect(geoFailRes.degraded).toBe(true);
    expect(geoFailRes.verdictTrace?.rulesEvaluated).toContain('rule:geocoder_unavailable');
    expect(drainResponseHeaders(geoFailReq)?.['X-No-Cache']).toBe('1');

    const geoEmptyReq = new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' });
    const geoEmptyRes = await verifyClaimPhysicalWithDeps(
      { request: geoEmptyReq, pathParams: {}, headers: {} } as ServerContext,
      { claim: 'Factory fire in Évreux', claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({}),
        spacetimeDeps: {
          cachedFetch: async (_k, _t, fetcher) => ({ data: await fetcher() as never, source: 'fresh', leader: true }),
          checkRateLimit: async () => ({ allowed: true, degraded: false, remaining: 5, limit: 6, resetAt: T0 + 1000 }),
          fetchFn: async () => new Response('[]', { status: 200 }),
        },
      },
    );
    expect(geoEmptyRes.physicalState).toBe('media-only-unconfirmed');
    expect(geoEmptyRes.degraded).toBe(false);
    expect(drainResponseHeaders(geoEmptyReq)?.['X-No-Cache']).toBeUndefined();

    // Already-expired handler deadline or slow pre-sensor lookup aborts before sensors without unhandled rejections
    const expiredReq = new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' });
    const neverSensor = vi.fn(async () => ({
      modality: 'thermal' as const,
      state: 'quiet' as const,
      summary: 'should not run',
      sourceKey: 'wildfire:fires:v1',
      evidenceIds: [],
      reasonCode: 'none',
    }));
    const expiredRes = await verifyClaimPhysicalWithDeps(
      { request: expiredReq, pathParams: {}, headers: {} } as ServerContext,
      { claim: 'Factory fire in Évreux', claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        deadlineMs: Date.now() - 10,
        readCache: makeCacheReader({}),
        sensorDeps: { adapters: { thermal: neverSensor } },
      },
    );
    expect(neverSensor).not.toHaveBeenCalled();
    expect(expiredRes.physicalState).toBe('media-only-unconfirmed');
    expect(expiredRes.degraded).toBe(true);
    expect(expiredRes.verdictTrace?.rulesEvaluated).toContain('rule:pre_sensor_budget_exhausted');
    expect(drainResponseHeaders(expiredReq)?.['X-No-Cache']).toBe('1');

    let unhandledRejections = 0;
    const onUnhandled = () => {
      unhandledRejections++;
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const slowPreSensorReq = new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' });
      const slowPreSensorRes = await verifyClaimPhysicalWithDeps(
        { request: slowPreSensorReq, pathParams: {}, headers: {} } as ServerContext,
        {
          claim: 'Factory fire in Évreux',
          claimedAtMs: T0,
          mediaUrls: ['https://cdn.example.org/hanging-clip.jpg'],
        },
        {
          nowMs: T0,
          deadlineMs: Date.now() + 25,
          readCache: () =>
            new Promise((_resolve, reject) => {
              setTimeout(() => reject(new Error('late pre-sensor cache rejection')), 60);
            }),
          sensorDeps: { adapters: { thermal: neverSensor } },
        },
      );
      expect(neverSensor).not.toHaveBeenCalled();
      expect(slowPreSensorRes.physicalState).toBe('media-only-unconfirmed');
      expect(slowPreSensorRes.degraded).toBe(true);
      expect(slowPreSensorRes.verdictTrace?.rulesEvaluated).toContain('rule:pre_sensor_budget_exhausted');
      expect(drainResponseHeaders(slowPreSensorReq)?.['X-No-Cache']).toBe('1');
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 90));
      expect(unhandledRejections).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('enforces FIRMS bbox/retention/completeness/usable-payload checks and prevents forward-clamping quiet windows', async () => {
    // FIRMS bbox parity check against scripts/wildfire/firms-area.mjs MONITORED_REGIONS
    const firmsAreaSource = readFileSync(resolve(process.cwd(), 'scripts/wildfire/firms-area.mjs'), 'utf8');
    const regionsBlock = firmsAreaSource.match(/export const MONITORED_REGIONS = Object\.freeze\(\{([\s\S]*?)\}\);/);
    expect(regionsBlock).not.toBeNull();
    const scriptRegions = Object.fromEntries(
      [...regionsBlock![1]!.matchAll(/(?:'([^']+)'|(\w+))\s*:\s*'([^']+)'/g)].map((m) => [
        m[1] ?? m[2]!,
        m[3]!,
      ]),
    );
    expect(Object.keys(FIRMS_MONITORED_BBOXES).sort()).toEqual(Object.keys(scriptRegions).sort());
    for (const [name, csv] of Object.entries(scriptRegions)) {
      expect(FIRMS_MONITORED_BBOXES[name]).toEqual(csv.split(',').map(Number));
    }

    const baseThermalRes = (lat: number, lon: number, windowStartMs: number, windowEndMs: number) => ({
      resolvedSpacetime: {
        lat,
        lon,
        radiusKm: 35,
        windowStartMs,
        windowEndMs,
        source: 'explicit' as const,
        locationConfidence: 1.0,
      },
      claimCategory: 'fire_industrial' as const,
      placeLabel: '',
      countryCode: null,
      countryName: null,
      surface: 'land' as const,
      nearbyWatchedSiteId: null,
      abstentionReason: null,
    });

    // Outside FIRMS monitored regions (Paris) -> blind, never quiet
    const parisRes = baseThermalRes(48.85, 2.35, T0 - 12 * 3_600_000, T0 + 2 * 3_600_000);
    const parisObs = await queryPhysicalSensors(parisRes.resolvedSpacetime, parisRes, {
      nowMs: T0,
      readCache: makeCacheReader({
        'wildfire:fires:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [] }),
        'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000 }),
        'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
      }),
    });
    expect(parisObs.find((o) => o.modality === 'thermal')?.reasonCode).toBe('thermal_outside_monitored_regions');

    // Inside Iran at 30h ago -> outside 24h FIRMS retention -> blind
    const oldIranRes = baseThermalRes(35.69, 51.39, T0 - 30 * 3_600_000, T0 - 26 * 3_600_000);
    const oldIranObs = await queryPhysicalSensors(oldIranRes.resolvedSpacetime, oldIranRes, {
      nowMs: T0,
      readCache: makeCacheReader({
        'wildfire:fires:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [] }),
        'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000 }),
        'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
      }),
    });
    expect(oldIranObs.find((o) => o.modality === 'thermal')?.state).toBe('blind');

    // Truncated / partial FIRMS -> blind
    const tehranRes = baseThermalRes(35.69, 51.39, T0 - 12 * 3_600_000, T0 + 2 * 3_600_000);
    const truncObs = await queryPhysicalSensors(tehranRes.resolvedSpacetime, tehranRes, {
      nowMs: T0,
      readCache: makeCacheReader({
        'wildfire:fires:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [], pagination: { totalCount: 15_001 } }),
        'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000 }),
        'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
      }),
    });
    expect(truncObs.find((o) => o.modality === 'thermal')?.reasonCode).toBe('thermal_detections_truncated');

    const partialObs = await queryPhysicalSensors(tehranRes.resolvedSpacetime, tehranRes, {
      nowMs: T0,
      readCache: makeCacheReader({
        'wildfire:fires:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [], _firmsPartial: true }),
        'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000 }),
      }),
    });
    expect(partialObs.find((o) => o.modality === 'thermal')?.state).toBe('unavailable');
    expect(partialObs.find((o) => o.modality === 'thermal')?.reasonCode).toBe('thermal_partial_firms_coverage');

    // Partial FIRMS read alongside uninspected orbital imagery sets degraded=true and X-No-Cache=1
    const partialReq = new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' });
    const partialRes = await verifyClaimPhysicalWithDeps(
      { request: partialReq, pathParams: {}, headers: {} } as ServerContext,
      { claim: 'Refinery fire in Tehran', lat: 35.69, lon: 51.39, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [], _firmsPartial: true }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000 }),
        }),
        sensorDeps: {
          adapters: {
            orbital: async () => ({
              modality: 'orbital',
              state: 'blind',
              summary: 'uninspected clear SAR',
              sourceKey: 'orbital:point-passes:v1',
              evidenceIds: ['stac:S1_PARTIAL'],
              reasonCode: 'orbital_imagery_uninspected',
            }),
          },
        },
      },
    );
    expect(partialRes.degraded).toBe(true);
    expect(drainResponseHeaders(partialReq)?.['X-No-Cache']).toBe('1');

    // Search radius extending past FIRMS monitored box boundary (center inside Iran, west edge in Iraq) -> blind partial coverage
    const borderRes = baseThermalRes(35, 44.01, T0 - 12 * 3_600_000, T0 + 2 * 3_600_000);
    const borderObs = await queryPhysicalSensors(borderRes.resolvedSpacetime, borderRes, {
      nowMs: T0,
      anchorMs: T0 - 3_600_000,
      readCache: makeCacheReader({
        'wildfire:fires:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [] }),
        'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000 }),
        'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
      }),
    });
    expect(borderObs.find((o) => o.modality === 'thermal')?.state).toBe('blind');
    expect(borderObs.find((o) => o.modality === 'thermal')?.reasonCode).toBe('thermal_partial_monitored_region_coverage');

    // Spherical cap north boundary near Iran lat=40 using exact EARTH_RADIUS_KM=6371 -> blind partial coverage
    const northEdgeRes = baseThermalRes(39.6854, 53, T0 - 12 * 3_600_000, T0 + 2 * 3_600_000);
    const northEdgeObs = await queryPhysicalSensors(northEdgeRes.resolvedSpacetime, northEdgeRes, {
      nowMs: T0,
      anchorMs: T0 - 3_600_000,
      readCache: makeCacheReader({
        'wildfire:fires:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [] }),
        'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000 }),
        'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
      }),
    });
    expect(northEdgeObs.find((o) => o.modality === 'thermal')?.state).toBe('blind');
    expect(northEdgeObs.find((o) => o.modality === 'thermal')?.reasonCode).toBe('thermal_partial_monitored_region_coverage');

    // Partial FIRMS snapshot on partial monitored region overlap returns unavailable (not blind) so X-No-Cache triggers
    const partialOverlapObs = await queryPhysicalSensors(borderRes.resolvedSpacetime, borderRes, {
      nowMs: T0,
      anchorMs: T0 - 3_600_000,
      readCache: makeCacheReader({
        'wildfire:fires:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [], _firmsPartial: true }),
        'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000 }),
      }),
    });
    expect(partialOverlapObs.find((o) => o.modality === 'thermal')?.state).toBe('unavailable');
    expect(partialOverlapObs.find((o) => o.modality === 'thermal')?.reasonCode).toBe('thermal_partial_firms_coverage');

    // Positive FIRMS match inside a partial snapshot keeps corroborated state while flagging degraded + X-No-Cache,
    // whereas a complete positive snapshot retains degraded=false and no X-No-Cache
    const makePositiveFirmsCache = (partialFlag: boolean) =>
      makeCacheReader({
        'wildfire:fires:v1': hit({
          fetchedAt: T0 - 60_000,
          _firmsPartial: partialFlag,
          fireDetections: [
            {
              id: 'firms-pos-1',
              location: { latitude: 35.69, longitude: 51.39 },
              detectedAt: T0 - 120_000,
              frp: 38,
            },
          ],
        }),
        'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000 }),
        'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
      });
    const partialPosReq = new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' });
    const partialPosRes = await verifyClaimPhysicalWithDeps(
      { request: partialPosReq, pathParams: {}, headers: {} } as ServerContext,
      { claim: 'Refinery fire in Tehran', lat: 35.69, lon: 51.39, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makePositiveFirmsCache(true),
        sensorDeps: {
          adapters: {
            orbital: async () => ({
              modality: 'orbital',
              state: 'blind',
              summary: 'uninspected clear SAR',
              sourceKey: 'orbital:point-passes:v1',
              evidenceIds: ['stac:S1_POS'],
              reasonCode: 'orbital_imagery_uninspected',
            }),
          },
        },
      },
    );
    expect(partialPosRes.physicalState).toBe('sensor-corroborated');
    expect(partialPosRes.degraded).toBe(true);
    expect(drainResponseHeaders(partialPosReq)?.['X-No-Cache']).toBe('1');

    const cleanPosReq = new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' });
    const cleanPosRes = await verifyClaimPhysicalWithDeps(
      { request: cleanPosReq, pathParams: {}, headers: {} } as ServerContext,
      { claim: 'Refinery fire in Tehran', lat: 35.69, lon: 51.39, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makePositiveFirmsCache(false),
        sensorDeps: {
          adapters: {
            orbital: async () => ({
              modality: 'orbital',
              state: 'blind',
              summary: 'uninspected clear SAR',
              sourceKey: 'orbital:point-passes:v1',
              evidenceIds: ['stac:S1_POS'],
              reasonCode: 'orbital_imagery_uninspected',
            }),
          },
        },
      },
    );
    expect(cleanPosRes.physicalState).toBe('sensor-corroborated');
    expect(cleanPosRes.degraded).toBe(false);
    expect(drainResponseHeaders(cleanPosReq)?.['X-No-Cache']).toBeUndefined();

    // Complete empty FIRMS snapshot with failed escalation read -> unavailable (never quiet), with degraded=true + X-No-Cache=1;
    // positive FIRMS match with failed escalation read stays corroborated + sourceDegraded=true.
    const escalationFailEmptyReq = new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' });
    const escalationFailEmptyRes = await verifyClaimPhysicalWithDeps(
      { request: escalationFailEmptyReq, pathParams: {}, headers: {} } as ServerContext,
      { claim: 'Refinery fire in Tehran', lat: 35.69, lon: 51.39, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [] }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000 }),
          'thermal:escalation:v1': errRead('escalation redis timeout'),
        }),
        sensorDeps: {
          adapters: {
            orbital: async () => ({
              modality: 'orbital',
              state: 'blind',
              summary: 'uninspected clear SAR',
              sourceKey: 'orbital:point-passes:v1',
              evidenceIds: ['stac:S1_ESC_ERR'],
              reasonCode: 'orbital_imagery_uninspected',
            }),
          },
        },
      },
    );
    const escEmptyThermal = escalationFailEmptyRes.observations.find((o) => o.modality === 'thermal');
    expect(escEmptyThermal?.state).toBe('unavailable');
    expect(escEmptyThermal?.reasonCode).toBe('thermal_escalation_cache_unavailable');
    expect(escalationFailEmptyRes.degraded).toBe(true);
    expect(drainResponseHeaders(escalationFailEmptyReq)?.['X-No-Cache']).toBe('1');

    const escalationFailPosReq = new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' });
    const escalationFailPosRes = await verifyClaimPhysicalWithDeps(
      { request: escalationFailPosReq, pathParams: {}, headers: {} } as ServerContext,
      { claim: 'Refinery fire in Tehran', lat: 35.69, lon: 51.39, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires:v1': hit({
            fetchedAt: T0 - 60_000,
            fireDetections: [
              { id: 'firms-esc-pos', location: { latitude: 35.69, longitude: 51.39 }, detectedAt: T0 - 120_000, frp: 45 },
            ],
          }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000 }),
          'thermal:escalation:v1': errRead('escalation redis timeout'),
        }),
        sensorDeps: {
          adapters: {
            orbital: async () => ({
              modality: 'orbital',
              state: 'blind',
              summary: 'uninspected clear SAR',
              sourceKey: 'orbital:point-passes:v1',
              evidenceIds: ['stac:S1_ESC_POS'],
              reasonCode: 'orbital_imagery_uninspected',
            }),
          },
        },
      },
    );
    expect(escalationFailPosRes.physicalState).toBe('sensor-corroborated');
    expect(escalationFailPosRes.degraded).toBe(true);
    expect(drainResponseHeaders(escalationFailPosReq)?.['X-No-Cache']).toBe('1');

    // Missing thermal:escalation:v1 or dataAvailable=false -> thermal_escalation_feed_missing on empty FIRMS;
    // positive FIRMS match with missing escalation stays corroborated while setting degraded=true + X-No-Cache=1.
    const escalationMissEmptyReq = new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' });
    const escalationMissEmptyRes = await verifyClaimPhysicalWithDeps(
      { request: escalationMissEmptyReq, pathParams: {}, headers: {} } as ServerContext,
      { claim: 'Refinery fire in Tehran', lat: 35.69, lon: 51.39, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [] }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000 }),
        }),
        sensorDeps: {
          adapters: {
            orbital: async () => ({
              modality: 'orbital',
              state: 'blind',
              summary: 'uninspected clear SAR',
              sourceKey: 'orbital:point-passes:v1',
              evidenceIds: ['stac:S1_ESC_MISS'],
              reasonCode: 'orbital_imagery_uninspected',
            }),
          },
        },
      },
    );
    const escMissThermal = escalationMissEmptyRes.observations.find((o) => o.modality === 'thermal');
    expect(escMissThermal?.state).toBe('unavailable');
    expect(escMissThermal?.reasonCode).toBe('thermal_escalation_feed_missing');
    expect(escalationMissEmptyRes.degraded).toBe(true);
    expect(drainResponseHeaders(escalationMissEmptyReq)?.['X-No-Cache']).toBe('1');

    const escalationFlaggedEmptyObs = await queryPhysicalSensors(tehranRes.resolvedSpacetime, tehranRes, {
      nowMs: T0,
      readCache: makeCacheReader({
        'wildfire:fires:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [] }),
        'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000 }),
        'thermal:escalation:v1': hit({ clusters: [], dataAvailable: false }),
      }),
    });
    expect(escalationFlaggedEmptyObs.find((o) => o.modality === 'thermal')?.state).toBe('unavailable');
    expect(escalationFlaggedEmptyObs.find((o) => o.modality === 'thermal')?.reasonCode).toBe('thermal_escalation_feed_missing');

    const escalationMissPosReq = new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' });
    const escalationMissPosRes = await verifyClaimPhysicalWithDeps(
      { request: escalationMissPosReq, pathParams: {}, headers: {} } as ServerContext,
      { claim: 'Refinery fire in Tehran', lat: 35.69, lon: 51.39, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires:v1': hit({
            fetchedAt: T0 - 60_000,
            fireDetections: [
              { id: 'firms-esc-miss-pos', location: { latitude: 35.69, longitude: 51.39 }, detectedAt: T0 - 120_000, frp: 45 },
            ],
          }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000 }),
        }),
        sensorDeps: {
          adapters: {
            orbital: async () => ({
              modality: 'orbital',
              state: 'blind',
              summary: 'uninspected clear SAR',
              sourceKey: 'orbital:point-passes:v1',
              evidenceIds: ['stac:S1_ESC_MISS_POS'],
              reasonCode: 'orbital_imagery_uninspected',
            }),
          },
        },
      },
    );
    expect(escalationMissPosRes.physicalState).toBe('sensor-corroborated');
    expect(escalationMissPosRes.degraded).toBe(true);
    expect(drainResponseHeaders(escalationMissPosReq)?.['X-No-Cache']).toBe('1');

    // Search radius covered by union of abutting Syria + Turkey FIRMS boxes -> quiet
    const unionSt = { ...tehranRes.resolvedSpacetime, lat: 36.5, lon: 39.0, radiusKm: 80 };
    const unionObs = await queryPhysicalSensors(
      unionSt,
      { ...tehranRes, resolvedSpacetime: unionSt },
      {
        nowMs: T0,
        anchorMs: T0 - 3_600_000,
        readCache: makeCacheReader({
          'wildfire:fires:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [] }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000 }),
          'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
        }),
      },
    );
    expect(unionObs.find((o) => o.modality === 'thermal')?.state).toBe('quiet');

    // Live claim anchored at nowMs with snapshot fetched 2h earlier -> blind partial coverage
    const liveLagObs = await queryPhysicalSensors(tehranRes.resolvedSpacetime, tehranRes, {
      nowMs: T0,
      anchorMs: T0,
      readCache: makeCacheReader({
        'wildfire:fires:v1': hit({ fetchedAt: T0 - 2 * 3_600_000, fireDetections: [] }),
        'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 2 * 3_600_000 }),
        'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
      }),
    });
    expect(liveLagObs.find((o) => o.modality === 'thermal')?.state).toBe('blind');
    expect(liveLagObs.find((o) => o.modality === 'thermal')?.reasonCode).toBe('thermal_partial_window_coverage');

    // Missing wildfire:fires:v1 with fresh seed-meta and empty thermal:escalation:v1 -> blind (never quiet)
    const missingFirmsObs = await queryPhysicalSensors(tehranRes.resolvedSpacetime, tehranRes, {
      nowMs: T0,
      readCache: makeCacheReader({
        'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000 }),
        'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
      }),
    });
    expect(missingFirmsObs.find((o) => o.modality === 'thermal')?.state).toBe('blind');
    expect(missingFirmsObs.find((o) => o.modality === 'thermal')?.reasonCode).toBe('thermal_firms_feed_missing');

    // Snapshot fetched at T0 - 2h cannot corroborate quiet for a future-anchored claim at T0 + 23h (window T0 - 1h .. T0 + 29h)
    const futureAnchor = T0 + 23 * 3_600_000;
    const futureSt = {
      lat: 26.56,
      lon: 56.25,
      radiusKm: 75,
      windowStartMs: futureAnchor - 24 * 3_600_000,
      windowEndMs: futureAnchor + 6 * 3_600_000,
      source: 'explicit' as const,
      locationConfidence: 1.0,
    };
    const futureObs = await queryPhysicalSensors(
      futureSt,
      {
        resolvedSpacetime: futureSt,
        claimCategory: 'general',
        placeLabel: 'Iran',
        countryCode: 'IR',
        countryName: 'Iran',
        surface: 'maritime',
        nearbyWatchedSiteId: null,
        abstentionReason: null,
      },
      {
        nowMs: T0,
        anchorMs: futureAnchor,
        readCache: makeCacheReader({
          'wildfire:fires:v1': hit({ fetchedAt: T0 - 2 * 3_600_000, fireDetections: [] }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 2 * 3_600_000 }),
          'maritime:ukmto-incidents:v1': hit({ dataAvailable: true, fetchedAt: T0 - 2 * 3_600_000, stale: false, incidents: [] }),
          'infra:outages:v1': hit({ fetchedAt: T0 - 2 * 3_600_000, outages: [] }),
          'seed-meta:infra:outages': hit({ fetchedAt: T0 - 2 * 3_600_000 }),
          'seismology:earthquakes:v1': hit({ earthquakes: [] }),
          'seed-meta:seismology:earthquakes': hit({ fetchedAt: T0 - 2 * 3_600_000 }),
        }),
      },
    );
    for (const obs of futureObs) {
      expect(obs.state).not.toBe('quiet');
    }
  });

  it('marks orbital partial archive failures unavailable, skips aborted computation, and isolates slow setCache', async () => {
    const st = {
      lat: 26.56,
      lon: 56.25,
      radiusKm: 35,
      windowStartMs: T0 - 6 * 3_600_000,
      windowEndMs: T0 + 2 * 3_600_000,
      source: 'explicit' as const,
      locationConfidence: 1.0,
    };
    const res = {
      resolvedSpacetime: st,
      claimCategory: 'kinetic_strike' as const,
      placeLabel: '',
      countryCode: null,
      countryName: null,
      surface: 'land' as const,
      nearbyWatchedSiteId: null,
      abstentionReason: null,
    };

    const partialArchiveObs = await queryPhysicalSensors(st, res, {
      nowMs: T0,
      readCache: makeCacheReader({
        'orbital:point-passes:v1:26.56:56.25': hit({
          stale: false,
          archiveStatus: 'partial',
          failedSources: ['earth-search'],
          acquisitions: [
            {
              key: 's1-partial',
              profileId: 'sentinel-1',
              platform: 'sentinel-1a',
              orbit: 1,
              startMs: T0 - 1_800_000,
              endMs: T0 - 1_700_000,
              itemIds: ['S1A_PARTIAL'],
              archives: ['copernicus-cdse'],
              cloudCoverPct: undefined,
              resolutionM: 10,
              imageUrl: '',
              passNoradId: 0,
              passTimeMs: 0,
            },
          ],
          passes: [],
        }),
      }),
    });
    const orbPartial = partialArchiveObs.find((o) => o.modality === 'orbital');
    expect(orbPartial?.state).toBe('unavailable');
    expect(orbPartial?.reasonCode).toBe('orbital_archive_partial_failure');
    expect(orbPartial?.evidenceIds).toContain('stac:S1A_PARTIAL');

    // Slow cache read exceeding orbitalTimeoutMs must abort before computeOrbitalPasses runs
    const computeMock = vi.fn(async () => ({
      stale: false,
      archiveStatus: 'complete',
      failedSources: [],
      acquisitions: [],
      passes: [],
    }));
    let resolveCatalog!: (value: CacheReadResult) => void;
    const deferredCatalog = new Promise<CacheReadResult>((resolve) => {
      resolveCatalog = resolve;
    });
    const abortedObs = await queryPhysicalSensors(st, res, {
      nowMs: T0,
      orbitalTimeoutMs: 25,
      sensorTimeoutMs: 25,
      readCache: async (key) => (key === 'orbital:catalog:v1' ? deferredCatalog : { status: 'miss' }),
      computeOrbitalPasses: computeMock as never,
    });
    expect(abortedObs.find((o) => o.modality === 'orbital')?.reasonCode).toBe('sensor_timeout');
    resolveCatalog(hit({ satellites: [] }));
    await new Promise((resolve) => setImmediate(resolve));
    expect(computeMock).not.toHaveBeenCalled();

    // Slow setCache write must not discard a completed orbital observation
    const hangingWriteObs = await queryPhysicalSensors(st, res, {
      nowMs: T0,
      orbitalTimeoutMs: 80,
      sensorTimeoutMs: 80,
      readCache: async (key) => (key === 'orbital:catalog:v1' ? hit({ satellites: [] }) : { status: 'miss' }),
      computeOrbitalPasses: (async () => ({
        stale: false,
        archiveStatus: 'complete',
        failedSources: [],
        acquisitions: [],
        passes: [{ timeMs: T0 - 1_000_000, noradId: '1', mission: 'S1', elevationDeg: 50 }],
      })) as never,
      setCache: () => new Promise(() => undefined),
    });
    const orbDone = hangingWriteObs.find((o) => o.modality === 'orbital');
    expect(orbDone?.state).toBe('blind');
    expect(orbDone?.reasonCode).toBe('orbital_no_published_acquisition');

    // Already-expired handler deadline skips invoking adapters completely
    const neverCalledAdapter = vi.fn(async () => ({
      modality: 'thermal' as const,
      state: 'quiet' as const,
      summary: 'should not run',
      sourceKey: 'wildfire:fires:v1',
      evidenceIds: [],
      reasonCode: 'none',
    }));
    const expiredObs = await queryPhysicalSensors(st, res, {
      nowMs: T0,
      deadlineMs: Date.now() - 25,
      adapters: { thermal: neverCalledAdapter },
    });
    expect(neverCalledAdapter).not.toHaveBeenCalled();
    expect(expiredObs.every((o) => o.state === 'unavailable' && o.reasonCode === 'sensor_timeout')).toBe(true);
  });

  it('rejects historical aviation windows and isolates named-airport NOTAMs from neighboring hubs', async () => {
    const jfkPast = await resolveClaimSpacetime(
      { claim: 'NOTAM closes JFK runway yesterday', claimedAtMs: T0 - 24 * 3_600_000 },
      { nowMs: T0, readCache: makeCacheReader({}) },
    );
    const pastAvObs = await queryPhysicalSensors(jfkPast.resolvedSpacetime!, jfkPast, {
      nowMs: T0,
      anchorMs: T0 - 24 * 3_600_000,
      readCache: makeCacheReader({
        'aviation:delays:faa:v1': hit({ alerts: [] }),
        'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
        'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
      }),
      loadNotams: async () => ({
        data: { closedIcaos: ['KJFK'], restrictedIcaos: [], reasons: { KJFK: 'Closed today' }, coveredIcaos: ['KJFK'] },
        unavailable: false,
      }),
    });
    expect(pastAvObs.find((o) => o.modality === 'aviation')?.state).toBe('blind');
    expect(pastAvObs.find((o) => o.modality === 'aviation')?.reasonCode).toBe('aviation_historical_window_not_archived');

    // Named JFK claim must ignore EWR closure ~34 km away
    const jfkNow = await resolveClaimSpacetime(
      { claim: 'NOTAM closes JFK runway today', claimedAtMs: T0 },
      { nowMs: T0, readCache: makeCacheReader({}) },
    );
    expect(jfkNow.targetAirportIata).toBe('JFK');
    const jfkIsolated = await queryPhysicalSensors(jfkNow.resolvedSpacetime!, jfkNow, {
      nowMs: T0,
      readCache: makeCacheReader({
        'aviation:delays:faa:v1': hit({ alerts: [] }),
        'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
        'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
      }),
      loadNotams: async () => ({
        data: { closedIcaos: ['KEWR'], restrictedIcaos: [], reasons: { KEWR: 'Newark closure' }, coveredIcaos: ['KJFK', 'KEWR'] },
        unavailable: false,
      }),
    });
    const jfkAv = jfkIsolated.find((o) => o.modality === 'aviation');
    expect(jfkAv?.state).toBe('quiet');
    expect(jfkAv?.evidenceIds).toEqual(['airport:JFK']);

    // Named JFK claim with explicit JFK coordinates preserves JFK target isolation and ignores EWR closure
    const jfkExplicit = await resolveClaimSpacetime(
      { claim: 'NOTAM closes JFK runway today', lat: 40.6413, lon: -73.7781, claimedAtMs: T0 },
      { nowMs: T0, readCache: makeCacheReader({}) },
    );
    expect(jfkExplicit.targetAirportIata).toBe('JFK');
    expect(jfkExplicit.targetAirportIcao).toBe('KJFK');
    const jfkExplicitObs = await queryPhysicalSensors(jfkExplicit.resolvedSpacetime!, jfkExplicit, {
      nowMs: T0,
      readCache: makeCacheReader({
        'aviation:delays:faa:v1': hit({ alerts: [] }),
        'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
        'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
      }),
      loadNotams: async () => ({
        data: { closedIcaos: ['KEWR'], restrictedIcaos: [], reasons: { KEWR: 'Newark closure' }, coveredIcaos: ['KJFK', 'KEWR'] },
        unavailable: false,
      }),
    });
    expect(jfkExplicitObs.find((o) => o.modality === 'aviation')?.state).toBe('quiet');
    expect(jfkExplicitObs.find((o) => o.modality === 'aviation')?.evidenceIds).toEqual(['airport:JFK']);

    // Named JFK claim with distant London coordinates conflicts -> blind (never matches EGLL)
    const jfkLondonMismatch = await resolveClaimSpacetime(
      { claim: 'NOTAM closes JFK runway today', lat: 51.47, lon: -0.45, claimedAtMs: T0 },
      { nowMs: T0, readCache: makeCacheReader({}) },
    );
    const mismatchObs = await queryPhysicalSensors(jfkLondonMismatch.resolvedSpacetime!, jfkLondonMismatch, {
      nowMs: T0,
      readCache: makeCacheReader({
        'aviation:delays:faa:v1': hit({ alerts: [] }),
        'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
        'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
      }),
      loadNotams: async () => ({
        data: { closedIcaos: ['EGLL'], restrictedIcaos: [], reasons: { EGLL: 'London closure' }, coveredIcaos: ['EGLL'] },
        unavailable: false,
      }),
    });
    expect(mismatchObs.find((o) => o.modality === 'aviation')?.state).toBe('blind');
    expect(mismatchObs.find((o) => o.modality === 'aviation')?.reasonCode).toBe('aviation_named_airport_conflict');

    // Unavailable NOTAM feed with valid empty FAA delays -> unavailable (not quiet); positive FAA alert still corroborates
    const notamUnavailableObs = await queryPhysicalSensors(jfkExplicit.resolvedSpacetime!, jfkExplicit, {
      nowMs: T0,
      readCache: makeCacheReader({
        'aviation:delays:faa:v1': hit({ alerts: [] }),
        'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
        'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
      }),
      loadNotams: async () => ({ data: null, unavailable: true }),
    });
    expect(notamUnavailableObs.find((o) => o.modality === 'aviation')?.state).toBe('unavailable');
    expect(notamUnavailableObs.find((o) => o.modality === 'aviation')?.reasonCode).toBe('aviation_feeds_unavailable');

    const positiveFaaWhileNotamDown = await queryPhysicalSensors(jfkExplicit.resolvedSpacetime!, jfkExplicit, {
      nowMs: T0,
      readCache: makeCacheReader({
        'aviation:delays:faa:v1': hit({
          alerts: [
            {
              iata: 'JFK',
              severity: 'FLIGHT_DELAY_SEVERITY_SEVERE',
              updatedAt: T0 - 60_000,
              reason: 'Ground stop',
              delayedFlightsPct: 50,
            },
          ],
        }),
        'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
        'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
      }),
      loadNotams: async () => ({ data: null, unavailable: true }),
    });
    expect(positiveFaaWhileNotamDown.find((o) => o.modality === 'aviation')?.state).toBe('corroborated');
    expect(positiveFaaWhileNotamDown.find((o) => o.modality === 'aviation')?.evidenceIds).toContain('airport:JFK');

    // Handler test: positive FAA alert with unavailable NOTAM keeps corroborated AND marks response degraded + X-No-Cache
    const avHandlerReq = new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' });
    const avHandlerRes = await verifyClaimPhysicalWithDeps(
      { request: avHandlerReq, pathParams: {}, headers: {} } as ServerContext,
      { claim: 'NOTAM closes JFK runway today', lat: 40.6413, lon: -73.7781, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'aviation:delays:faa:v1': hit({
            alerts: [
              {
                iata: 'JFK',
                severity: 'FLIGHT_DELAY_SEVERITY_SEVERE',
                updatedAt: T0 - 60_000,
                reason: 'Ground stop',
                delayedFlightsPct: 50,
              },
            ],
          }),
          'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
          'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
        }),
        sensorDeps: {
          loadNotams: async () => ({ data: null, unavailable: true }),
        },
      },
    );
    expect(avHandlerRes.physicalState).toBe('sensor-corroborated');
    expect(avHandlerRes.observations.find((o) => o.modality === 'aviation')?.state).toBe('corroborated');
    expect(avHandlerRes.degraded).toBe(true);
    expect(drainResponseHeaders(avHandlerReq)?.['X-No-Cache']).toBe('1');

    // Lowercase airport IATA in airport-specific context keeps scoping; ordinary words ("can", "sea") do not false-match
    const jfkLowercase = await resolveClaimSpacetime(
      { claim: 'NOTAM closes jfk runway today', lat: 40.6413, lon: -73.7781, claimedAtMs: T0 },
      { nowMs: T0, readCache: makeCacheReader({}) },
    );
    expect(jfkLowercase.targetAirportIata).toBe('JFK');
    expect(jfkLowercase.targetAirportIcao).toBe('KJFK');
    const jfkLowerObs = await queryPhysicalSensors(jfkLowercase.resolvedSpacetime!, jfkLowercase, {
      nowMs: T0,
      readCache: makeCacheReader({
        'aviation:delays:faa:v1': hit({ alerts: [] }),
        'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
        'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
      }),
      loadNotams: async () => ({
        data: { closedIcaos: ['KEWR'], restrictedIcaos: [], reasons: { KEWR: 'Newark closure' }, coveredIcaos: ['KJFK', 'KEWR'] },
        unavailable: false,
      }),
    });
    expect(jfkLowerObs.find((o) => o.modality === 'aviation')?.state).toBe('quiet');

    const ambiguousWords = await resolveClaimSpacetime(
      { claim: 'Airspace closure can delay flights near the sea', lat: 40.6895, lon: -74.1745, claimedAtMs: T0 },
      { nowMs: T0, readCache: makeCacheReader({}) },
    );
    expect(ambiguousWords.targetAirportIata).toBeNull();
    expect(ambiguousWords.targetAirportIcao).toBeNull();
    const ewrRadiusObs = await queryPhysicalSensors(ambiguousWords.resolvedSpacetime!, ambiguousWords, {
      nowMs: T0,
      readCache: makeCacheReader({
        'aviation:delays:faa:v1': hit({ alerts: [] }),
        'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
        'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
      }),
      loadNotams: async () => ({
        data: { closedIcaos: ['KEWR'], restrictedIcaos: [], reasons: { KEWR: 'Newark closure' }, coveredIcaos: ['KEWR'] },
        unavailable: false,
      }),
    });
    expect(ewrRadiusObs.find((o) => o.modality === 'aviation')?.state).toBe('corroborated');
    expect(ewrRadiusObs.find((o) => o.modality === 'aviation')?.evidenceIds).toContain('notam:KEWR');

    // Explicit lowercase ambiguous IATA constructions ("closes saw runway", "runway at jfk") scope to that airport,
    // while English words in prose do not select an airport.
    const sawLower = await resolveClaimSpacetime(
      { claim: 'NOTAM closes saw runway today', lat: 40.8986, lon: 29.3092, claimedAtMs: T0 },
      { nowMs: T0, readCache: makeCacheReader({}) },
    );
    expect(sawLower.targetAirportIata).toBe('SAW');
    expect(sawLower.targetAirportIcao).toBe('LTFJ');
    const sawLowerObs = await queryPhysicalSensors(sawLower.resolvedSpacetime!, sawLower, {
      nowMs: T0,
      readCache: makeCacheReader({
        'aviation:delays:faa:v1': hit({ alerts: [] }),
        'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
        'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
      }),
      loadNotams: async () => ({
        data: { closedIcaos: ['LTFM'], restrictedIcaos: [], reasons: { LTFM: 'IST closure' }, coveredIcaos: ['LTFM', 'LTFJ'] },
        unavailable: false,
      }),
    });
    expect(sawLowerObs.find((o) => o.modality === 'aviation')?.state).not.toBe('corroborated');

    const jfkPrepLower = await resolveClaimSpacetime(
      { claim: 'NOTAM closes the runway at jfk today', lat: 40.6413, lon: -73.7781, claimedAtMs: T0 },
      { nowMs: T0, readCache: makeCacheReader({}) },
    );
    expect(jfkPrepLower.targetAirportIata).toBe('JFK');
    expect(jfkPrepLower.targetAirportIcao).toBe('KJFK');

    for (const proseClaim of ['Witnesses saw runway fire', 'The airport can reopen', 'Red Sea airspace closed']) {
      const proseRes = await resolveClaimSpacetime(
        { claim: proseClaim, lat: 40.8986, lon: 29.3092, claimedAtMs: T0 },
        { nowMs: T0, readCache: makeCacheReader({}) },
      );
      expect(proseRes.targetAirportIata).toBeNull();
    }

    // Multi-airport claim without coords does not collapse EWR+JFK via label sort order; single-airport EWR still targets EWR
    const multiAirportNoCoords = await resolveClaimSpacetime(
      { claim: 'NOTAM closes EWR runway; jfk runway remains open', claimedAtMs: T0 },
      { nowMs: T0, readCache: makeCacheReader({}) },
    );
    expect(multiAirportNoCoords.targetAirportConflict).toBe(true);
    expect(multiAirportNoCoords.targetAirportIata).toBeNull();
    expect(multiAirportNoCoords.targetAirportIcao).toBeNull();
    const multiAirportObs = await queryPhysicalSensors(multiAirportNoCoords.resolvedSpacetime!, multiAirportNoCoords, {
      nowMs: T0,
      readCache: makeCacheReader({
        'aviation:delays:faa:v1': hit({ alerts: [] }),
        'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
        'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
      }),
      loadNotams: async () => ({
        data: { closedIcaos: ['KJFK'], restrictedIcaos: [], reasons: { KJFK: 'JFK closure' }, coveredIcaos: ['KJFK', 'KEWR'] },
        unavailable: false,
      }),
    });
    expect(multiAirportObs.find((o) => o.modality === 'aviation')?.state).toBe('blind');
    expect(multiAirportObs.find((o) => o.modality === 'aviation')?.reasonCode).toBe('aviation_named_airport_conflict');

    const singleEwr = await resolveClaimSpacetime(
      { claim: 'NOTAM closes EWR runway', claimedAtMs: T0 },
      { nowMs: T0, readCache: makeCacheReader({}) },
    );
    expect(singleEwr.targetAirportConflict).toBe(false);
    expect(singleEwr.targetAirportIata).toBe('EWR');
    const singleEwrObs = await queryPhysicalSensors(singleEwr.resolvedSpacetime!, singleEwr, {
      nowMs: T0,
      readCache: makeCacheReader({
        'aviation:delays:faa:v1': hit({ alerts: [] }),
        'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
        'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
      }),
      loadNotams: async () => ({
        data: { closedIcaos: ['KEWR'], restrictedIcaos: [], reasons: { KEWR: 'Newark closure' }, coveredIcaos: ['KEWR'] },
        unavailable: false,
      }),
    });
    expect(singleEwrObs.find((o) => o.modality === 'aviation')?.state).toBe('corroborated');

    // Two-pass airport matcher: generic multi-airport city ("Tokyo airport") flags conflict across HND+NRT,
    // while specific IATA ("at HND") or exact airport name ("Istanbul Airport") beats multi-airport city fallback.
    const tokyoCityGeneric = await resolveClaimSpacetime(
      { claim: 'NOTAM closes Tokyo airport runway', claimedAtMs: T0 },
      { nowMs: T0, readCache: makeCacheReader({}) },
    );
    expect(tokyoCityGeneric.targetAirportConflict).toBe(true);
    expect(tokyoCityGeneric.targetAirportIata).toBeNull();
    expect(tokyoCityGeneric.targetAirportIcao).toBeNull();
    const tokyoGenericObs = await queryPhysicalSensors(tokyoCityGeneric.resolvedSpacetime!, tokyoCityGeneric, {
      nowMs: T0,
      readCache: makeCacheReader({
        'aviation:delays:faa:v1': hit({ alerts: [] }),
        'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
        'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
      }),
      loadNotams: async () => ({
        data: { closedIcaos: ['RJTT'], restrictedIcaos: [], reasons: { RJTT: 'Haneda closure' }, coveredIcaos: ['RJTT', 'RJAA'] },
        unavailable: false,
      }),
    });
    expect(tokyoGenericObs.find((o) => o.modality === 'aviation')?.state).toBe('blind');
    expect(tokyoGenericObs.find((o) => o.modality === 'aviation')?.reasonCode).toBe('aviation_named_airport_conflict');

    const tokyoHndSpecific = await resolveClaimSpacetime(
      { claim: 'NOTAM closes Tokyo airport at HND runway', claimedAtMs: T0 },
      { nowMs: T0, readCache: makeCacheReader({}) },
    );
    expect(tokyoHndSpecific.targetAirportConflict).toBe(false);
    expect(tokyoHndSpecific.targetAirportIata).toBe('HND');
    expect(tokyoHndSpecific.targetAirportIcao).toBe('RJTT');
    const tokyoHndObs = await queryPhysicalSensors(tokyoHndSpecific.resolvedSpacetime!, tokyoHndSpecific, {
      nowMs: T0,
      readCache: makeCacheReader({
        'aviation:delays:faa:v1': hit({ alerts: [] }),
        'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
        'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
      }),
      loadNotams: async () => ({
        data: { closedIcaos: ['RJTT'], restrictedIcaos: [], reasons: { RJTT: 'Haneda closure' }, coveredIcaos: ['RJTT'] },
        unavailable: false,
      }),
    });
    expect(tokyoHndObs.find((o) => o.modality === 'aviation')?.state).toBe('corroborated');

    const istSpecific = await resolveClaimSpacetime(
      { claim: 'NOTAM closes Istanbul Airport runway', claimedAtMs: T0 },
      { nowMs: T0, readCache: makeCacheReader({}) },
    );
    expect(istSpecific.targetAirportConflict).toBe(false);
    expect(istSpecific.targetAirportIata).toBe('IST');
    expect(istSpecific.targetAirportIcao).toBe('LTFM');

    // Applicable delay feed requirement: live JFK with FAA cache error and valid empty Intl payload -> unavailable + degraded + X-No-Cache;
    // positive KJFK NOTAM with FAA cache error -> corroborated + degraded + X-No-Cache.
    const jfkFaaErrReq = new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' });
    const jfkFaaErrRes = await verifyClaimPhysicalWithDeps(
      { request: jfkFaaErrReq, pathParams: {}, headers: {} } as ServerContext,
      { claim: 'NOTAM closes JFK runway today', lat: 40.6413, lon: -73.7781, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'aviation:delays:faa:v1': errRead('faa redis timeout'),
          'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
          'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
        }),
        sensorDeps: {
          loadNotams: async () => ({
            data: { closedIcaos: [], restrictedIcaos: [], reasons: {}, coveredIcaos: ['KJFK'] },
            unavailable: false,
          }),
        },
      },
    );
    expect(jfkFaaErrRes.observations.find((o) => o.modality === 'aviation')?.state).toBe('unavailable');
    expect(jfkFaaErrRes.observations.find((o) => o.modality === 'aviation')?.reasonCode).toBe('aviation_feeds_unavailable');
    expect(jfkFaaErrRes.degraded).toBe(true);
    expect(drainResponseHeaders(jfkFaaErrReq)?.['X-No-Cache']).toBe('1');

    const jfkNotamPosFaaErrReq = new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' });
    const jfkNotamPosFaaErrRes = await verifyClaimPhysicalWithDeps(
      { request: jfkNotamPosFaaErrReq, pathParams: {}, headers: {} } as ServerContext,
      { claim: 'NOTAM closes JFK runway today', lat: 40.6413, lon: -73.7781, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'aviation:delays:faa:v1': errRead('faa redis timeout'),
          'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
          'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
        }),
        sensorDeps: {
          loadNotams: async () => ({
            data: { closedIcaos: ['KJFK'], restrictedIcaos: [], reasons: { KJFK: 'JFK runway closure' }, coveredIcaos: ['KJFK'] },
            unavailable: false,
          }),
        },
      },
    );
    expect(jfkNotamPosFaaErrRes.physicalState).toBe('sensor-corroborated');
    expect(jfkNotamPosFaaErrRes.observations.find((o) => o.modality === 'aviation')?.state).toBe('corroborated');
    expect(jfkNotamPosFaaErrRes.degraded).toBe(true);
    expect(drainResponseHeaders(jfkNotamPosFaaErrReq)?.['X-No-Cache']).toBe('1');

    // International hub (LHR) requires explicit Intl 'normal' coverage before reporting quiet;
    // 'disruption' without a severe/major alert returns blind (aviation_nonsevere_disruption_observed).
    const lhrRes = await resolveClaimSpacetime(
      { claim: 'NOTAM closes LHR runway today', lat: 51.47, lon: -0.4543, claimedAtMs: T0 },
      { nowMs: T0, readCache: makeCacheReader({}) },
    );
    const lhrOmittedObs = await queryPhysicalSensors(lhrRes.resolvedSpacetime!, lhrRes, {
      nowMs: T0,
      readCache: makeCacheReader({
        'aviation:delays:faa:v1': hit({ alerts: [] }),
        'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
        'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
      }),
      loadNotams: async () => ({
        data: { closedIcaos: [], restrictedIcaos: [], reasons: {}, coveredIcaos: ['EGLL'] },
        unavailable: false,
      }),
    });
    expect(lhrOmittedObs.find((o) => o.modality === 'aviation')?.state).toBe('blind');
    expect(lhrOmittedObs.find((o) => o.modality === 'aviation')?.reasonCode).toBe('aviation_airport_not_covered');

    const lhrCoveredObs = await queryPhysicalSensors(lhrRes.resolvedSpacetime!, lhrRes, {
      nowMs: T0,
      readCache: makeCacheReader({
        'aviation:delays:faa:v1': hit({ alerts: [] }),
        'aviation:delays:intl:v3': hit({ alerts: [], coverage: [{ iata: 'LHR', status: 'normal', flightCount: 120 }] }),
        'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
      }),
      loadNotams: async () => ({
        data: { closedIcaos: [], restrictedIcaos: [], reasons: {}, coveredIcaos: ['EGLL'] },
        unavailable: false,
      }),
    });
    expect(lhrCoveredObs.find((o) => o.modality === 'aviation')?.state).toBe('quiet');

    const lhrNonSevereObs = await queryPhysicalSensors(lhrRes.resolvedSpacetime!, lhrRes, {
      nowMs: T0,
      readCache: makeCacheReader({
        'aviation:delays:faa:v1': hit({ alerts: [] }),
        'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
        'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
        'aviation:delays:intl:v3': hit({
          alerts: [
            {
              id: 'intl-lhr-mod',
              iata: 'LHR',
              icao: 'EGLL',
              name: 'Heathrow',
              city: 'London',
              country: 'UK',
              location: { latitude: 51.47, longitude: -0.4543 },
              region: 'AIRPORT_REGION_EUROPE',
              delayType: 'DELAY_TYPE_GROUND_DELAY',
              severity: 'FLIGHT_DELAY_SEVERITY_MODERATE',
              avgDelayMinutes: 25,
              delayedFlightsPct: 12,
              cancelledFlights: 1,
              totalFlights: 120,
              reason: 'Moderate weather delays',
              source: 'AVSTACK',
              updatedAt: T0 - 60_000,
            },
          ],
          coverage: [{ iata: 'LHR', status: 'disruption', flightCount: 120 }],
        }),
      }),
      loadNotams: async () => ({
        data: { closedIcaos: [], restrictedIcaos: [], reasons: {}, coveredIcaos: ['EGLL'] },
        unavailable: false,
      }),
    });
    const lhrNonSevereAv = lhrNonSevereObs.find((o) => o.modality === 'aviation');
    expect(lhrNonSevereAv?.state).toBe('blind');
    expect(lhrNonSevereAv?.reasonCode).toBe('aviation_nonsevere_disruption_observed');
    expect(lhrNonSevereAv?.evidenceIds).toEqual(['airport:LHR']);

    const londonUnnamedSt = {
      lat: 51.16,
      lon: -0.19,
      radiusKm: 100,
      windowStartMs: T0 - 4 * 3_600_000,
      windowEndMs: T0 + 2 * 3_600_000,
      source: 'explicit' as const,
      locationConfidence: 1.0,
    };
    const londonMixedObs = await queryPhysicalSensors(
      londonUnnamedSt,
      {
        resolvedSpacetime: londonUnnamedSt,
        claimCategory: 'airspace_closure',
        placeLabel: '',
        countryCode: 'GB',
        countryName: null,
        surface: 'land',
        nearbyWatchedSiteId: null,
        abstentionReason: null,
      },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'aviation:delays:faa:v1': hit({ alerts: [] }),
          'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
          'aviation:delays:intl:v3': hit({
            alerts: [],
            coverage: [
              { iata: 'LGW', status: 'normal', flightCount: 90 },
              { iata: 'LHR', status: 'disruption', flightCount: 120 },
            ],
          }),
        }),
        loadNotams: async () => ({
          data: { closedIcaos: [], restrictedIcaos: [], reasons: {}, coveredIcaos: ['EGKK', 'EGLL'] },
          unavailable: false,
        }),
      },
    );
    const londonMixedAv = londonMixedObs.find((o) => o.modality === 'aviation');
    expect(londonMixedAv?.state).toBe('blind');
    expect(londonMixedAv?.reasonCode).toBe('aviation_nonsevere_disruption_observed');
    expect(londonMixedAv?.evidenceIds).toEqual(['airport:LHR']);

    // Unnamed coordinate claim near EWR still detects KEWR NOTAM
    const unnamedSt = {
      lat: 40.6895,
      lon: -74.1745,
      radiusKm: 100,
      windowStartMs: T0 - 4 * 3_600_000,
      windowEndMs: T0 + 2 * 3_600_000,
      source: 'explicit' as const,
      locationConfidence: 1.0,
    };
    const unnamedAv = await queryPhysicalSensors(
      unnamedSt,
      {
        resolvedSpacetime: unnamedSt,
        claimCategory: 'airspace_closure',
        placeLabel: '',
        countryCode: 'US',
        countryName: null,
        surface: 'land',
        nearbyWatchedSiteId: null,
        abstentionReason: null,
      },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'aviation:delays:faa:v1': hit({ alerts: [] }),
          'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
          'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
        }),
        loadNotams: async () => ({
          data: { closedIcaos: ['KEWR'], restrictedIcaos: [], reasons: { KEWR: 'Newark closure' }, coveredIcaos: ['KEWR'] },
          unavailable: false,
        }),
      },
    );
    expect(unnamedAv.find((o) => o.modality === 'aviation')?.state).toBe('corroborated');
    expect(unnamedAv.find((o) => o.modality === 'aviation')?.evidenceIds).toContain('notam:KEWR');
  });

  it('matches nationwide outages via normalized ISO2 on Tehran coordinates, blocks localized markers on point claims, and guards partial windows', async () => {
    // Explicit Tehran (35.69, 51.39) -> IR -> matches nationwide Iran outage (>200 km centroid) without bogus distanceKm
    const tehranOutageRes = await resolveClaimSpacetime(
      { claim: 'Internet blackout hit Tehran', lat: 35.69, lon: 51.39, claimedAtMs: T0 },
      { nowMs: T0, readCache: makeCacheReader({}) },
    );
    expect(tehranOutageRes.countryCode).toBe('IR');

    const nationwideObs = await queryPhysicalSensors(tehranOutageRes.resolvedSpacetime!, tehranOutageRes, {
      nowMs: T0,
      readCache: makeCacheReader({
        'infra:outages:v1': hit({
          fetchedAt: T0 - 60_000,
          outages: [
            {
              id: 'cf-ir-nat',
              title: 'NATIONWIDE outage in Iran',
              link: '',
              description: '',
              detectedAt: T0 - 1_200_000,
              country: 'Iran',
              region: '',
              location: { latitude: 32.4279, longitude: 53.688 }, // >400km centroid
              severity: 'OUTAGE_SEVERITY_TOTAL',
              categories: [],
              cause: '',
              outageType: 'NATIONWIDE',
              endedAt: 0,
            },
          ],
        }),
        'seed-meta:infra:outages': hit({ fetchedAt: T0 - 60_000 }),
      }),
    });
    expect(nationwideObs[0]?.state).toBe('corroborated');
    expect(nationwideObs[0]?.distanceKm).toBeUndefined();
    expect(nationwideObs[0]?.evidenceIds).toEqual(['outage:cf-ir-nat']);

    // Localized sub-national outage on point-scoped Tehran claim -> blind (centroid cannot verify local point)
    const localPointObs = await queryPhysicalSensors(tehranOutageRes.resolvedSpacetime!, tehranOutageRes, {
      nowMs: T0,
      readCache: makeCacheReader({
        'infra:outages:v1': hit({
          fetchedAt: T0 - 60_000,
          outages: [
            {
              id: 'cf-ir-net',
              title: 'NETWORK outage in Iran',
              link: '',
              description: '',
              detectedAt: T0 - 1_200_000,
              country: 'Iran',
              region: '',
              location: { latitude: 32.4279, longitude: 53.688 },
              severity: 'OUTAGE_SEVERITY_PARTIAL',
              categories: [],
              cause: '',
              outageType: 'NETWORK',
              endedAt: 0,
            },
          ],
        }),
        'seed-meta:infra:outages': hit({ fetchedAt: T0 - 60_000 }),
      }),
    });
    expect(localPointObs[0]?.state).toBe('blind');
    expect(localPointObs[0]?.reasonCode).toBe('outage_subnational_scope_unverifiable');

    // Ocean (0, 0) -> unresolved country -> blind
    const oceanOutageRes = await resolveClaimSpacetime(
      { claim: 'Internet outage reported', lat: 0, lon: 0, claimedAtMs: T0 },
      { nowMs: T0, readCache: makeCacheReader({}) },
    );
    const oceanObs = await queryPhysicalSensors(oceanOutageRes.resolvedSpacetime!, oceanOutageRes, {
      nowMs: T0,
      readCache: makeCacheReader({
        'infra:outages:v1': hit({ fetchedAt: T0 - 60_000, outages: [] }),
        'seed-meta:infra:outages': hit({ fetchedAt: T0 - 60_000 }),
      }),
    });
    expect(oceanObs[0]?.state).toBe('blind');
    expect(oceanObs[0]?.reasonCode).toBe('outage_country_unresolved');

    // Window extending past feed snapshot (windowEnd <= nowMs && fetchedAt < windowEnd) -> blind partial coverage
    const partialOutSt = {
      lat: 35.69,
      lon: 51.39,
      radiusKm: 150,
      windowStartMs: T0 - 10 * 3_600_000,
      windowEndMs: T0 - 1_000,
      source: 'explicit' as const,
      locationConfidence: 1.0,
    };
    const partialOutObs = await queryPhysicalSensors(
      partialOutSt,
      { ...tehranOutageRes, resolvedSpacetime: partialOutSt, isCountryScoped: true },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'infra:outages:v1': hit({ fetchedAt: T0 - 30 * 60_000, outages: [] }),
          'seed-meta:infra:outages': hit({ fetchedAt: T0 - 30 * 60_000 }),
        }),
      },
    );
    expect(partialOutObs[0]?.state).toBe('blind');
    expect(partialOutObs[0]?.reasonCode).toBe('outage_partial_window_coverage');
  });

  it('marks submitted media degraded when historical media sighting index is absent, and clears once indexed', async () => {
    const cleanSensors = makeCacheReader({
      'wildfire:fires:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [] }),
      'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000 }),
      'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
    });
    const cleanSensorDeps = {
      readCache: cleanSensors,
      adapters: {
        orbital: async () => ({
          modality: 'orbital' as const,
          state: 'blind' as const,
          summary: 'uninspected clear SAR',
          sourceKey: 'orbital:point-passes:v1',
          evidenceIds: ['stac:S1_SCENE'],
          reasonCode: 'orbital_imagery_uninspected',
        }),
      },
    };

    const noIndex = await runVerifyClaimPhysical(
      {
        claim: 'Refinery fire tonight',
        lat: 27.18,
        lon: 56.27,
        claimedAtMs: T0,
        mediaUrls: ['https://cdn.example.org/new-clip.jpg'],
      },
      { nowMs: T0, readCache: cleanSensors, sensorDeps: cleanSensorDeps },
    );
    expect(noIndex.degraded).toBe(true);
    expect(noIndex.verdictTrace?.rulesEvaluated).toContain('rule:media_history_index_unavailable');
    expect(noIndex.caveat).toContain('Historical media-reuse archive check is currently unavailable');

    const withIndex = await runVerifyClaimPhysical(
      {
        claim: 'Refinery fire tonight',
        lat: 27.18,
        lon: 56.27,
        claimedAtMs: T0,
        mediaUrls: ['https://cdn.example.org/new-clip.jpg'],
      },
      {
        nowMs: T0,
        readCache: async (key, raw) =>
          key === `${MEDIA_SIGHTING_KEY_PREFIX}meta`
            ? hit({ updatedAtMs: T0 - 60_000 })
            : cleanSensors(key, raw),
        sensorDeps: cleanSensorDeps,
      },
    );
    expect(withIndex.degraded).toBe(false);
    expect(withIndex.verdictTrace?.rulesEvaluated).not.toContain('rule:media_history_index_unavailable');

    // Mixed pair (URL1 has historical row, URL2 misses) without index metadata preserves reuse and stays degraded
    const recycledUrl = 'https://cdn.example.org/known-old-clip.jpg';
    const recycledKey = `${MEDIA_SIGHTING_KEY_PREFIX}url:${await sha256Hex(recycledUrl)}`;
    const mixedNoIndex = await runVerifyClaimPhysical(
      {
        claim: 'Refinery fire tonight',
        lat: 27.18,
        lon: 56.27,
        claimedAtMs: T0,
        mediaUrls: [recycledUrl, 'https://cdn.example.org/unchecked-second-clip.jpg'],
      },
      {
        nowMs: T0,
        readCache: async (key, raw) =>
          key === recycledKey
            ? hit({ url: recycledUrl, firstSeenAtMs: T0 - 7 * 24 * 3_600_000, firstSeenUploader: 'wire', title: 'Prior clip' })
            : cleanSensors(key, raw),
        sensorDeps: cleanSensorDeps,
      },
    );
    expect(mixedNoIndex.mediaOrigins.some((o) => o.canonicalUrl === recycledUrl && o.recycledAcrossWindows)).toBe(true);
    expect(mixedNoIndex.degraded).toBe(true);
    expect(mixedNoIndex.verdictTrace?.rulesEvaluated).toContain('rule:media_history_index_unavailable');

    // Mixed pair (URL1 has historical row, URL2 Redis read fails) preserves reuse AND marks rule + caveat unchecked
    const erroredUrl = 'https://cdn.example.org/errored-second-clip.jpg';
    const erroredKey = `${MEDIA_SIGHTING_KEY_PREFIX}url:${await sha256Hex(erroredUrl)}`;
    const mixedErrorRead = await runVerifyClaimPhysical(
      {
        claim: 'Refinery fire tonight',
        lat: 27.18,
        lon: 56.27,
        claimedAtMs: T0,
        mediaUrls: [recycledUrl, erroredUrl],
      },
      {
        nowMs: T0,
        readCache: async (key, raw) => {
          if (key === recycledKey) {
            return hit({ url: recycledUrl, firstSeenAtMs: T0 - 7 * 24 * 3_600_000, firstSeenUploader: 'wire', title: 'Prior clip' });
          }
          if (key === erroredKey) {
            return errRead('redis timeout');
          }
          return cleanSensors(key, raw);
        },
        sensorDeps: cleanSensorDeps,
      },
    );
    expect(mixedErrorRead.mediaOrigins.some((o) => o.canonicalUrl === recycledUrl && o.recycledAcrossWindows)).toBe(true);
    expect(mixedErrorRead.degraded).toBe(true);
    expect(mixedErrorRead.verdictTrace?.rulesEvaluated).toContain('rule:media_history_index_unavailable');
    expect(mixedErrorRead.caveat).toContain('Historical media-reuse archive check is currently unavailable');
  });

  it('keeps generated OpenAPI contract and success example aligned with PHYSICAL_VERDICT_CAVEAT and HTTPS media URL rules', () => {
    const spec = JSON.parse(readFileSync(resolve(process.cwd(), 'docs/api/NewsService.openapi.json'), 'utf8'));
    const mediaUrlsSchema = spec.components?.schemas?.VerifyClaimPhysicalRequest?.properties?.mediaUrls;
    expect(mediaUrlsSchema?.maxItems).toBe(5);
    expect(mediaUrlsSchema?.items?.maxLength).toBe(2048);
    expect(mediaUrlsSchema?.items?.pattern).toBe('^https://\\S+$');

    const example =
      spec.paths?.['/api/news/v1/verify-claim-physical']?.post?.responses?.['200']?.content?.['application/json']?.example;
    expect(example?.physicalState).toBe('sensor-corroborated');
    expect(example?.observations?.map((o: { modality: string; state: string }) => [o.modality, o.state])).toEqual([
      ['orbital', 'blind'],
      ['thermal', 'corroborated'],
    ]);
    expect(example?.verdictTrace?.sensorsQueried).toEqual(['orbital', 'thermal']);
    expect(example?.verdictTrace?.finalState).toBe('sensor-corroborated');
    expect(example?.caveat).toBe(PHYSICAL_VERDICT_CAVEAT);
  });

  it('builds physical:verdict:v1 cache keys distinguishing claim casing, internal whitespace, media multiplicity, fine coords, and timestamps (#11766)', async () => {
    const k1 = await buildPhysicalVerdictCacheKey({
      claim: '  Tanker fire near Equator ',
      lat: 0,
      lon: -0,
      claimedAtMs: T0,
      mediaUrls: ['https://cdn.example.org/b.jpg', 'https://cdn.example.org/a.jpg'],
    });
    const kReorderedMedia = await buildPhysicalVerdictCacheKey({
      claim: 'Tanker fire near Equator',
      lat: 0,
      lon: 0,
      claimedAtMs: T0,
      mediaUrls: ['https://cdn.example.org/a.jpg', 'https://cdn.example.org/b.jpg'],
    });
    const kDuplicateMedia = await buildPhysicalVerdictCacheKey({
      claim: 'Tanker fire near Equator',
      lat: 0,
      lon: 0,
      claimedAtMs: T0,
      mediaUrls: ['https://cdn.example.org/a.jpg', 'https://cdn.example.org/b.jpg', 'https://cdn.example.org/a.jpg'],
    });
    const kDifferentCase = await buildPhysicalVerdictCacheKey({
      claim: 'tanker fire near equator',
      lat: 0,
      lon: 0,
      claimedAtMs: T0,
      mediaUrls: ['https://cdn.example.org/a.jpg', 'https://cdn.example.org/b.jpg'],
    });
    const kExtraWhitespace = await buildPhysicalVerdictCacheKey({
      claim: 'Tanker  fire near Equator',
      lat: 0,
      lon: 0,
      claimedAtMs: T0,
      mediaUrls: ['https://cdn.example.org/a.jpg', 'https://cdn.example.org/b.jpg'],
    });
    const kFineCoordDiff = await buildPhysicalVerdictCacheKey({
      claim: 'Tanker fire near Equator',
      lat: 0.00001,
      lon: 0,
      claimedAtMs: T0,
      mediaUrls: ['https://cdn.example.org/a.jpg', 'https://cdn.example.org/b.jpg'],
    });
    const kOmittedCoords = await buildPhysicalVerdictCacheKey({
      claim: 'Tanker fire near Equator',
      claimedAtMs: T0,
      mediaUrls: ['https://cdn.example.org/a.jpg', 'https://cdn.example.org/b.jpg'],
    });
    const kDifferentTime = await buildPhysicalVerdictCacheKey({
      claim: 'Tanker fire near Equator',
      lat: 0,
      lon: 0,
      claimedAtMs: T0 + 60_000,
      mediaUrls: ['https://cdn.example.org/a.jpg', 'https://cdn.example.org/b.jpg'],
    });

    expect(k1.startsWith(PHYSICAL_VERDICT_CACHE_KEY_PREFIX)).toBe(true);
    expect(k1).toBe(kReorderedMedia);
    expect(kDuplicateMedia).not.toBe(k1);
    expect(kDifferentCase).not.toBe(k1);
    expect(kExtraWhitespace).not.toBe(k1);
    expect(kFineCoordDiff).not.toBe(k1);
    expect(kOmittedCoords).not.toBe(k1);
    expect(kDifferentTime).not.toBe(k1);
  });

  it('serves valid clean physical:verdict:v1 hits without re-querying sensors and skips caching degraded responses (#11766)', async () => {
    const cleanReadCache = async (key: string, raw?: boolean) => {
      if (key === 'wildfire:fires:v1' && raw === true) {
        return hit({
          fetchedAt: T0 - 60_000,
          fireDetections: [
            {
              id: 'firms-hit-1',
              location: { latitude: 26.56, longitude: 56.25 },
              brightness: 370,
              frp: 82,
              confidence: 'FIRE_CONFIDENCE_HIGH',
              satellite: 'VIIRS',
              detectedAt: T0 - 30_000,
              region: 'Strait of Hormuz',
              dayNight: 'D',
              possibleExplosion: true,
              source: 'FIRMS',
              kind: 'hotspot',
              emergency: true,
              agencyFireId: '',
              agencyCode: '',
              fireSize: 0,
            },
          ],
        });
      }
      if (key === 'seed-meta:wildfire:fires' && raw === true) {
        return hit({ fetchedAt: T0 - 60_000 });
      }
      if (key === 'thermal:escalation:v1' && raw === true) {
        return hit({ fetchedAt: new Date(T0 - 60_000).toISOString(), observationWindowHours: 24, sourceVersion: 'v1', clusters: [], dataAvailable: true });
      }
      return { status: 'miss' as const };
    };

    const orbitalCleanAdapter = async () => ({
      modality: 'orbital' as const,
      state: 'blind' as const,
      summary: 'uninspected clear SAR',
      sourceKey: 'orbital:point-passes:v1',
      evidenceIds: ['stac:S1_CLEAN'],
      reasonCode: 'orbital_imagery_uninspected',
    });

    const req = new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' });
    const ctx = { request: req, pathParams: {}, headers: {} } as ServerContext;
    const writes: Array<{ key: string; value: unknown; ttl: number; raw?: boolean }> = [];
    const writeCache = vi.fn(async (key: string, value: unknown, ttl: number, raw?: boolean) => {
      writes.push({ key, value, ttl, raw });
      return true;
    });

    const cleanRes = await verifyClaimPhysicalWithDeps(
      ctx,
      { claim: 'Refinery fire at storage depot', lat: 26.56, lon: 56.25, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: cleanReadCache,
        writeCache,
        sensorDeps: {
          readCache: cleanReadCache,
          adapters: { orbital: orbitalCleanAdapter },
        },
      },
    );

    const expectedKey = await buildPhysicalVerdictCacheKey({
      claim: 'Refinery fire at storage depot',
      lat: 26.56,
      lon: 56.25,
      claimedAtMs: T0,
      mediaUrls: [],
    });
    expect(cleanRes.physicalState).toBe('sensor-corroborated');
    expect(cleanRes.degraded).toBe(false);
    expect(writeCache).toHaveBeenCalledTimes(1);
    expect(writes[0]?.key).toBe(expectedKey);
    expect(writes[0]?.ttl).toBe(PHYSICAL_VERDICT_CACHE_TTL_SECONDS);
    expect(writes[0]?.raw).toBe(false);
    expect(writes[0]?.value).toEqual(cleanRes);
    expect(drainResponseHeaders(req)?.['X-No-Cache']).toBeUndefined();

    // Subsequent warm cache hit short-circuits both spacetime resolution and sensor queries
    const geocodeClaim = 'Refinery fire in Testport';
    const geocodeExpectedKey = await buildPhysicalVerdictCacheKey({
      claim: geocodeClaim,
      claimedAtMs: T0,
      mediaUrls: [],
    });
    const missSpacetimeRead = vi.fn(async () => ({ status: 'miss' as const }));
    const missCachedFetch = vi.fn(async () => ({
      data: [
        {
          name: 'Testport',
          lat: 26.56,
          lon: 56.25,
          kind: 'city',
          countryCode: 'IR',
          source: 'nominatim',
        },
      ] as never,
      source: 'fresh' as const,
      leader: true,
    }));
    const geocodeMissReq = new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' });
    const geocodeMissRes = await verifyClaimPhysicalWithDeps(
      { request: geocodeMissReq, pathParams: {}, headers: {} } as ServerContext,
      { claim: geocodeClaim, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: async () => ({ status: 'miss' as const }),
        writeCache: vi.fn(async () => true),
        spacetimeDeps: {
          readCache: missSpacetimeRead,
          cachedFetch: missCachedFetch,
          checkRateLimit: async () => ({ allowed: true, degraded: false, remaining: 5, limit: 6, resetAt: T0 + 1_000 }),
          watchedSites: [],
        },
        sensorDeps: {
          readCache: cleanReadCache,
          adapters: { orbital: orbitalCleanAdapter },
        },
      },
    );
    expect(geocodeMissRes.physicalState).toBe('sensor-corroborated');
    expect(missSpacetimeRead).toHaveBeenCalledTimes(1);
    expect(missCachedFetch).toHaveBeenCalledTimes(1);

    const hitOrbitalSpy = vi.fn(orbitalCleanAdapter);
    const hitSpacetimeRead = vi.fn(async () => ({ status: 'miss' as const }));
    const hitCachedFetch = vi.fn(async () => ({ data: [] as never, source: 'fresh' as const, leader: true }));
    const hitReq = new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' });
    const hitRes = await verifyClaimPhysicalWithDeps(
      { request: hitReq, pathParams: {}, headers: {} } as ServerContext,
      { claim: geocodeClaim, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: async (key, raw) =>
          key === geocodeExpectedKey && raw === false ? hit(geocodeMissRes) : { status: 'miss' as const },
        writeCache: vi.fn(async () => true),
        spacetimeDeps: {
          readCache: hitSpacetimeRead,
          cachedFetch: hitCachedFetch,
          watchedSites: [],
        },
        sensorDeps: { adapters: { orbital: hitOrbitalSpy } },
      },
    );
    expect(hitRes).toEqual(geocodeMissRes);
    expect(hitSpacetimeRead).not.toHaveBeenCalled();
    expect(hitCachedFetch).not.toHaveBeenCalled();
    expect(hitOrbitalSpy).not.toHaveBeenCalled();

    // Corrupted, degraded, or claim-mismatched cached entries are ignored and recomputed; degraded fresh results are never written
    expect(isValidCachedPhysicalResponse({ ...cleanRes, degraded: true })).toBe(false);
    expect(isValidCachedPhysicalResponse(cleanRes, 'Different claim')).toBe(false);
    expect(isValidCachedPhysicalResponse({ bad: true })).toBe(false);

    // Mismatched cached verdictTrace.claim forces recompute instead of serving wrong claim's verdict
    const wrongClaimRes: VerifyClaimPhysicalResponse = {
      ...cleanRes,
      verdictTrace: { ...cleanRes.verdictTrace, claim: 'refinery fire at storage depot' },
    };
    const mismatchReq = new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' });
    const recomputed = await verifyClaimPhysicalWithDeps(
      { request: mismatchReq, pathParams: {}, headers: {} } as ServerContext,
      { claim: 'Refinery fire at storage depot', lat: 26.56, lon: 56.25, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: async (key, raw) => {
          if (key === expectedKey && raw === false) return hit(wrongClaimRes);
          return cleanReadCache(key, raw);
        },
        writeCache: vi.fn(async () => true),
        spacetimeDeps: { watchedSites: [] },
        sensorDeps: {
          readCache: cleanReadCache,
          adapters: { orbital: orbitalCleanAdapter },
        },
      },
    );
    expect(recomputed.verdictTrace.claim).toBe('Refinery fire at storage depot');

    // A stalled Redis cache write is capped well below the full handler deadline
    const startMs = Date.now();
    const stalledReq = new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' });
    const stalledRes = await verifyClaimPhysicalWithDeps(
      { request: stalledReq, pathParams: {}, headers: {} } as ServerContext,
      { claim: 'Refinery fire at storage depot', lat: 26.56, lon: 56.25, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        deadlineMs: Date.now() + 8_000,
        readCache: cleanReadCache,
        writeCache: () => new Promise<boolean>(() => {}),
        sensorDeps: {
          readCache: cleanReadCache,
          adapters: { orbital: orbitalCleanAdapter },
        },
      },
    );
    expect(stalledRes.physicalState).toBe('sensor-corroborated');
    expect(Date.now() - startMs).toBeLessThan(1_000);

    const degradedReadCache = async (key: string, raw?: boolean) => {
      if (key === expectedKey && raw === false) return hit({ ...cleanRes, degraded: true });
      if (key === 'wildfire:fires:v1') return errRead('redis timeout');
      return cleanReadCache(key, raw);
    };
    const degradedReq = new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' });
    const degradedWrite = vi.fn(async () => true);
    const degradedRes = await verifyClaimPhysicalWithDeps(
      { request: degradedReq, pathParams: {}, headers: {} } as ServerContext,
      { claim: 'Refinery fire at storage depot', lat: 26.56, lon: 56.25, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: degradedReadCache,
        writeCache: degradedWrite,
        sensorDeps: {
          readCache: degradedReadCache,
          adapters: { orbital: orbitalCleanAdapter },
        },
      },
    );
    expect(degradedRes.degraded).toBe(true);
    expect(degradedWrite).not.toHaveBeenCalled();
    expect(drainResponseHeaders(degradedReq)?.['X-No-Cache']).toBe('1');

    // Expired deadline skips both verdict cache read and write
    const expiredRead = vi.fn(async () => hit(cleanRes));
    const expiredWrite = vi.fn(async () => true);
    const expiredReq = new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' });
    const expiredRes = await verifyClaimPhysicalWithDeps(
      { request: expiredReq, pathParams: {}, headers: {} } as ServerContext,
      { claim: 'Refinery fire at storage depot', claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        deadlineMs: Date.now() - 10,
        readCache: expiredRead,
        writeCache: expiredWrite,
      },
    );
    expect(expiredRes.degraded).toBe(true);
    expect(expiredRead).not.toHaveBeenCalled();
    expect(expiredWrite).not.toHaveBeenCalled();
  });

  it('hardens rolling live windows, thermal filtering/bootstrap/Canada errors, orbital >7d short-circuit, aviation freshness/severity, maritime water/security filters, outage grid/point scope, seismic depth/M4.5+ floor, general abstention, empty uploaders, and single-flight coalescing', async () => {
    // 1. Live omitted-claimedAtMs reaches quiet with 20m-old snapshot, while explicit claimedAtMs > fetchedAt fails closed
    const liveQuietRes = await runVerifyClaimPhysical(
      { claim: 'Refinery fire near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({ fetchedAt: T0 - 20 * 60_000, fireDetections: [], pagination: { totalCount: 0 } }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 20 * 60_000, sourceState: 'ok' }),
          'thermal:escalation:v1': hit({ fetchedAt: new Date(T0 - 20 * 60_000).toISOString(), clusters: [], dataAvailable: true }),
        }),
      },
    );
    expect(liveQuietRes.physicalState).toBe('observed-quiet');

    const futurePointRes = await runVerifyClaimPhysical(
      { claim: 'Refinery fire near Tehran', lat: 35.69, lon: 51.39, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({ fetchedAt: T0 - 20 * 60_000, fireDetections: [], pagination: { totalCount: 0 } }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 20 * 60_000, sourceState: 'ok' }),
          'thermal:escalation:v1': hit({ fetchedAt: new Date(T0 - 20 * 60_000).toISOString(), clusters: [], dataAvailable: true }),
        }),
      },
    );
    expect(futurePointRes.physicalState).toBe('sensors-blind');
    expect(futurePointRes.observations[0]?.reasonCode).toBe('thermal_partial_window_coverage');

    // 2. Thermal: bootstrap-first fast path skips canonical; fallback catches >500; filters prescribed/low-conf/low-FRP; Canada-only errorCode isolated; signal-aware truncation
    const bootstrapHitSpy = vi.fn(async (key: string) => {
      if (key === 'wildfire:fires-bootstrap:v1') {
        return hit({
          fetchedAt: T0 - 60_000,
          fireDetections: [
            {
              id: 'boot-hit-1',
              location: { latitude: 35.69, longitude: 51.39 },
              frp: 40,
              confidence: 'FIRE_CONFIDENCE_HIGH',
              detectedAt: T0 - 300_000,
              kind: 'active',
              emergency: true,
              possibleExplosion: false,
              source: 'FIRMS',
            },
          ],
          pagination: { totalCount: 1500 },
        });
      }
      if (key === 'seed-meta:wildfire:fires-bootstrap') return hit({ fetchedAt: T0 - 60_000, sourceState: 'ok' });
      if (key === 'thermal:escalation:v1') return hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true });
      return { status: 'miss' as const };
    });
    const bootRes = await runVerifyClaimPhysical(
      { claim: 'Refinery fire near Tehran', lat: 35.69, lon: 51.39, claimedAtMs: T0, mediaUrls: [] },
      { nowMs: T0, readCache: bootstrapHitSpy },
    );
    expect(bootRes.physicalState).toBe('sensor-corroborated');
    expect(bootstrapHitSpy.mock.calls.some(([k]) => k === 'wildfire:fires:v1')).toBe(false);

    const canadaErrNonCanadaTarget = await runVerifyClaimPhysical(
      { claim: 'Refinery fire near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({
            fetchedAt: T0 - 60_000,
            fireDetections: [
              { id: 'prescribed-1', location: { latitude: 35.69, longitude: 51.39 }, frp: 90, confidence: 'FIRE_CONFIDENCE_HIGH', detectedAt: T0 - 120_000, kind: 'prescribed', emergency: true },
              { id: 'non-emerg-1', location: { latitude: 35.69, longitude: 51.39 }, frp: 90, confidence: 'FIRE_CONFIDENCE_HIGH', detectedAt: T0 - 120_000, emergency: false },
              { id: 'low-conf-1', location: { latitude: 35.69, longitude: 51.39 }, frp: 90, confidence: 'FIRE_CONFIDENCE_LOW', detectedAt: T0 - 120_000, emergency: true },
              { id: 'low-frp-1', location: { latitude: 35.69, longitude: 51.39 }, frp: 5, confidence: 'FIRE_CONFIDENCE_HIGH', detectedAt: T0 - 120_000, emergency: true },
            ],
            pagination: { totalCount: 4 },
          }),
          'seed-meta:wildfire:fires-bootstrap': hit({
            fetchedAt: T0 - 60_000,
          }),
          'seed-meta:wildfire:fires': hit({
            fetchedAt: T0 - 60_000,
            sourceState: 'degraded',
            errorCode: 'BC_WILDFIRE_SOURCE_FAILED',
          }),
          'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
        }),
      },
    );
    expect(canadaErrNonCanadaTarget.physicalState).toBe('observed-quiet');

    const staleEscRes = await runVerifyClaimPhysical(
      { claim: 'Refinery fire near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [], pagination: { totalCount: 0 } }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 60_000 }),
          'thermal:escalation:v1': hit({ fetchedAt: new Date(T0 - 8 * 3_600_000).toISOString(), clusters: [], dataAvailable: true }),
        }),
      },
    );
    expect(staleEscRes.physicalState).toBe('unavailable');
    expect(staleEscRes.observations[0]?.reasonCode).toBe('thermal_escalation_feed_missing');

    const largeCapDetections = Array.from({ length: 1_000 }, (_, idx) => ({
      id: `far-${idx}`,
      location: { latitude: 52.0, longitude: 30.0 },
      frp: idx === 0 ? 5 : 35,
      confidence: idx === 0 ? 'FIRE_CONFIDENCE_LOW' : 'FIRE_CONFIDENCE_HIGH',
      possibleExplosion: idx === 0,
      detectedAt: T0 - 120_000,
      emergency: true,
    }));
    const canonicalCapBlindRes = await runVerifyClaimPhysical(
      { claim: 'Refinery fire near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires:v1': hit({
            fetchedAt: T0 - 60_000,
            fireDetections: largeCapDetections,
            pagination: { totalCount: 5_000 },
          }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000, sourceState: 'ok' }),
          'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
        }),
      },
    );
    expect(canonicalCapBlindRes.physicalState).toBe('sensors-blind');
    expect(canonicalCapBlindRes.observations[0]?.reasonCode).toBe('thermal_detections_truncated');

    // 3. Orbital >7d claim short-circuits before catalog lookup or STAC compute
    const orbitalComputeSpy = vi.fn();
    const oldClaimMs = T0 - 10 * 24 * 3_600_000;
    const oldOrbitalObs = await queryPhysicalSensors(
      {
        lat: 26.56,
        lon: 56.25,
        radiusKm: 35,
        windowStartMs: oldClaimMs - 24 * 3_600_000,
        windowEndMs: oldClaimMs + 6 * 3_600_000,
        source: 'explicit',
        locationConfidence: 1.0,
      },
      {
        resolvedSpacetime: {
          lat: 26.56,
          lon: 56.25,
          radiusKm: 35,
          windowStartMs: oldClaimMs - 24 * 3_600_000,
          windowEndMs: oldClaimMs + 6 * 3_600_000,
          source: 'explicit',
          locationConfidence: 1.0,
        },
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
        readCache: makeCacheReader({}),
        computeOrbitalPasses: orbitalComputeSpy as never,
      },
    );
    expect(oldOrbitalObs.find((o) => o.modality === 'orbital')?.reasonCode).toBe('orbital_outside_retention_window');
    expect(orbitalComputeSpy).not.toHaveBeenCalled();

    // 4. Aviation: stale meta -> unavailable; FAA moderate -> blind (not quiet); non-airspace claim ignores FAA delay; real feed fetchedAt stamped
    const jfkSt = {
      lat: 40.6413,
      lon: -73.7781,
      radiusKm: 100,
      windowStartMs: T0 - 6 * 3_600_000,
      windowEndMs: T0 + 2 * 3_600_000,
      source: 'cluster' as const,
      locationConfidence: 0.85,
    };
    const staleNotamObs = await queryPhysicalSensors(
      jfkSt,
      {
        resolvedSpacetime: jfkSt,
        claimCategory: 'airspace_closure',
        placeLabel: 'JFK',
        countryCode: 'US',
        countryName: 'USA',
        surface: 'land',
        nearbyWatchedSiteId: null,
        targetAirportIata: 'JFK',
        targetAirportIcao: 'KJFK',
        abstentionReason: null,
      },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'aviation:delays:faa:v1': hit({ alerts: [] }),
          'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
          'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 300 * 60_000 }),
          'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 30 * 60_000 }),
          'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 30 * 60_000 }),
        }),
        loadNotams: async () => ({
          data: { closedIcaos: [], restrictedIcaos: [], reasons: {}, coveredIcaos: ['KJFK'] },
          unavailable: false,
        }),
      },
    );
    expect(staleNotamObs[0]?.state).toBe('unavailable');

    const faaModerateObs = await queryPhysicalSensors(
      jfkSt,
      {
        resolvedSpacetime: jfkSt,
        claimCategory: 'airspace_closure',
        placeLabel: 'JFK',
        countryCode: 'US',
        countryName: 'USA',
        surface: 'land',
        nearbyWatchedSiteId: null,
        targetAirportIata: 'JFK',
        targetAirportIcao: 'KJFK',
        abstentionReason: null,
      },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'aviation:delays:faa:v1': hit({
            alerts: [
              { iata: 'JFK', severity: 'FLIGHT_DELAY_SEVERITY_MODERATE', updatedAt: T0 - 180_000, reason: 'Volume' },
            ],
          }),
          'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
          'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 120_000 }),
          'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 120_000 }),
          'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 120_000 }),
        }),
        loadNotams: async () => ({
          data: { closedIcaos: [], restrictedIcaos: [], reasons: {}, coveredIcaos: ['KJFK'] },
          unavailable: false,
        }),
      },
    );
    expect(faaModerateObs[0]?.state).toBe('blind');
    expect(faaModerateObs[0]?.reasonCode).toBe('aviation_nonsevere_disruption_observed');
    expect(faaModerateObs[0]?.observedAtMs).toBe(T0 - 180_000);

    const strikeIgnoreFaaObs = await queryPhysicalSensors(
      jfkSt,
      {
        resolvedSpacetime: jfkSt,
        claimCategory: 'kinetic_strike',
        placeLabel: 'JFK',
        countryCode: 'US',
        countryName: 'USA',
        surface: 'land',
        nearbyWatchedSiteId: null,
        targetAirportIata: 'JFK',
        targetAirportIcao: 'KJFK',
        abstentionReason: null,
      },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'aviation:delays:faa:v1': hit({
            alerts: [
              { iata: 'JFK', severity: 'FLIGHT_DELAY_SEVERITY_SEVERE', updatedAt: T0 - 120_000, reason: 'Thunderstorms' },
            ],
          }),
          'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
          'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 300_000 }),
          'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 120_000 }),
          'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 120_000 }),
        }),
        loadNotams: async () => ({
          data: { closedIcaos: [], restrictedIcaos: [], reasons: {}, coveredIcaos: ['KJFK'] },
          unavailable: false,
        }),
      },
    );
    expect(strikeIgnoreFaaObs.find((o) => o.modality === 'aviation')?.state).toBe('blind');

    // 5. Maritime: Riyadh inland -> maritime_inland_target; routine navwarning ignored vs security warning corroborated; stale UKMTO -> unavailable
    const riyadhSt = {
      lat: 24.71,
      lon: 46.67,
      radiusKm: 75,
      windowStartMs: T0 - 6 * 3_600_000,
      windowEndMs: T0 + 2 * 3_600_000,
      source: 'explicit' as const,
      locationConfidence: 1.0,
    };
    const inlandMaritime = await queryPhysicalSensors(
      riyadhSt,
      {
        resolvedSpacetime: riyadhSt,
        claimCategory: 'maritime_incident',
        placeLabel: 'Riyadh',
        countryCode: 'SA',
        countryName: 'Saudi Arabia',
        surface: null,
        nearbyWatchedSiteId: null,
        abstentionReason: null,
      },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'maritime:ukmto-incidents:v1': hit({ dataAvailable: true, fetchedAt: T0 - 60_000, incidents: [] }),
        }),
      },
    );
    expect(inlandMaritime[0]?.state).toBe('blind');
    expect(inlandMaritime[0]?.reasonCode).toBe('maritime_inland_target');

    const hormuzSt = {
      lat: 26.56,
      lon: 56.25,
      radiusKm: 75,
      windowStartMs: T0 - 6 * 3_600_000,
      windowEndMs: T0 + 2 * 3_600_000,
      source: 'cluster' as const,
      locationConfidence: 0.85,
    };
    const staleUkmtoRoutineNavwarn = await queryPhysicalSensors(
      hormuzSt,
      {
        resolvedSpacetime: hormuzSt,
        claimCategory: 'maritime_incident',
        placeLabel: 'Strait of Hormuz',
        countryCode: 'IR',
        countryName: null,
        surface: 'maritime',
        nearbyWatchedSiteId: 'chokepoint:hormuz',
        abstentionReason: null,
      },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'maritime:ukmto-incidents:v1': hit({ dataAvailable: true, fetchedAt: T0 - 8 * 3_600_000, incidents: [] }),
          'maritime:navwarnings:v3': hit({
            dataAvailable: true,
            warnings: [
              { id: 'nw-hydro', issuedAt: T0 - 300_000, title: 'Dredging', area: 'Strait of Hormuz', text: 'Routine hydrographic cable survey buoy light unlit' },
            ],
          }),
        }),
      },
    );
    expect(staleUkmtoRoutineNavwarn[0]?.state).toBe('unavailable');
    expect(staleUkmtoRoutineNavwarn[0]?.reasonCode).toBe('maritime_snapshot_stale');

    const freshRoutineNavwarn = await queryPhysicalSensors(
      hormuzSt,
      {
        resolvedSpacetime: hormuzSt,
        claimCategory: 'maritime_incident',
        placeLabel: 'Strait of Hormuz',
        countryCode: 'IR',
        countryName: null,
        surface: 'maritime',
        nearbyWatchedSiteId: 'chokepoint:hormuz',
        abstentionReason: null,
      },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'maritime:ukmto-incidents:v1': hit({ dataAvailable: true, fetchedAt: T0 - 60_000, incidents: [] }),
          'maritime:navwarnings:v3': hit({
            dataAvailable: true,
            warnings: [
              { id: 'nw-hydro', issuedAt: T0 - 300_000, title: 'Dredging', area: 'Strait of Hormuz', text: 'Routine hydrographic cable survey buoy light unlit' },
            ],
          }),
        }),
      },
    );
    expect(freshRoutineNavwarn[0]?.state).toBe('quiet');

    // 6. Outage: power-grid & point-scoped claims return blind instead of quiet; 65m-old snapshot -> unavailable
    const tehranOutage = await resolveClaimSpacetime(
      { claim: 'Power outage strikes Tehran substation', lat: 35.69, lon: 51.39 },
      { nowMs: T0, readCache: makeCacheReader({}) },
    );
    expect(tehranOutage.isPowerGridClaim).toBe(true);
    const gridObs = await queryPhysicalSensors(
      tehranOutage.resolvedSpacetime!,
      tehranOutage,
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'infra:outages:v1': hit({ fetchedAt: T0 - 60_000, outages: [] }),
          'seed-meta:infra:outages': hit({ fetchedAt: T0 - 60_000 }),
        }),
      },
    );
    expect(gridObs[0]?.state).toBe('blind');
    expect(gridObs[0]?.reasonCode).toBe('outage_power_grid_not_monitored');

    const staleOutage = await queryPhysicalSensors(
      tehranOutage.resolvedSpacetime!,
      { ...tehranOutage, isCountryScoped: true, isPowerGridClaim: false },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'infra:outages:v1': hit({ fetchedAt: T0 - 65 * 60_000, outages: [] }),
          'seed-meta:infra:outages': hit({ fetchedAt: T0 - 65 * 60_000 }),
        }),
      },
    );
    expect(staleOutage[0]?.state).toBe('unavailable');
    expect(staleOutage[0]?.reasonCode).toBe('outage_feed_stale');

    // 7. Seismic: excludes depthKm > 10 tectonic quakes on kinetic_strike (verified with Tehran footprint + shallow control); M3.8 earthquake fails closed to blind on M4.5+ catalog
    const tehranSt = {
      lat: 35.69,
      lon: 51.39,
      radiusKm: 35,
      windowStartMs: T0 - 6 * 3_600_000,
      windowEndMs: T0 + 2 * 3_600_000,
      source: 'explicit' as const,
      locationConfidence: 1.0,
    };
    const tehranResolution = {
      resolvedSpacetime: tehranSt,
      claimCategory: 'kinetic_strike' as const,
      placeLabel: '',
      countryCode: 'IR',
      countryName: 'Iran',
      surface: 'land' as const,
      nearbyWatchedSiteId: null,
      abstentionReason: null,
    };
    const deepTectonicIgnored = await queryPhysicalSensors(
      tehranSt,
      tehranResolution,
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [], pagination: { totalCount: 0 } }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000, sourceState: 'ok' }),
          'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
          'orbital:point-passes:v1:35.69:51.39': hit({ stale: false, archiveStatus: 'complete', acquisitions: [], passes: [] }),
          'seismology:earthquakes:v1': hit({
            earthquakes: [
              { id: 'deep-1', magnitude: 5.2, depthKm: 45, occurredAt: T0 - 120_000, place: 'Deep tectonic', location: { latitude: 35.69, longitude: 51.39 } },
            ],
          }),
          'seed-meta:seismology:earthquakes': hit({ fetchedAt: T0 - 60_000 }),
        }),
      },
    );
    expect(deepTectonicIgnored.find((o) => o.modality === 'seismic')?.state).toBe('blind');

    const shallowBlastControl = await queryPhysicalSensors(
      tehranSt,
      tehranResolution,
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [], pagination: { totalCount: 0 } }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000, sourceState: 'ok' }),
          'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
          'orbital:point-passes:v1:35.69:51.39': hit({ stale: false, archiveStatus: 'complete', acquisitions: [], passes: [] }),
          'seismology:earthquakes:v1': hit({
            earthquakes: [
              { id: 'shallow-1', magnitude: 5.1, depthKm: 4, occurredAt: T0 - 120_000, place: 'Near Tehran', location: { latitude: 35.69, longitude: 51.39 } },
            ],
          }),
          'seed-meta:seismology:earthquakes': hit({ fetchedAt: T0 - 60_000 }),
        }),
      },
    );
    expect(shallowBlastControl.find((o) => o.modality === 'seismic')?.state).toBe('corroborated');

    const minorQuakeRes = await runVerifyClaimPhysical(
      { claim: 'M3.8 earthquake shakes northern Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'seismology:earthquakes:v1': hit({ earthquakes: [] }),
          'seed-meta:seismology:earthquakes': hit({ fetchedAt: T0 - 60_000 }),
        }),
      },
    );
    expect(minorQuakeRes.physicalState).toBe('sensors-blind');
    expect(minorQuakeRes.observations[0]?.reasonCode).toBe('seismic_below_catalog_magnitude_floor');

    // 8. Spacetime: non-physical claims reject before geocoding/sensors; empty uploader preserved; bare airport.city does not hijack Frankfurt
    const geocodeSpy = vi.fn(async () => ({
      data: [{ name: 'Paris, France', lat: 48.8566, lon: 2.3522, kind: 'city' }],
      source: 'fresh' as const,
      stale: false,
      unavailable: false,
    }));
    const laborStrike = await runVerifyClaimPhysical(
      { claim: 'Workers go on labor strike in Paris', mediaUrls: ['https://cdn.example.org/march.jpg'] },
      {
        nowMs: T0,
        readCache: makeCacheReader({}),
        request: new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' }),
        spacetimeDeps: { cachedFetch: geocodeSpy as never },
      },
    );
    expect(geocodeSpy).not.toHaveBeenCalled();
    expect(laborStrike.physicalState).toBe('media-only-unconfirmed');
    expect(laborStrike.verdictTrace?.rulesEvaluated).toContain('rule:claim_not_physically_observable');
    expect(laborStrike.mediaOrigins[0]?.firstSeenUploader).toBe('');

    const frankfurtCacheKey = await placeSearchCacheKey('frankfurt');
    const frankfurtFireSpacetime = await resolveClaimSpacetime(
      { claim: 'Refinery fire in Frankfurt' },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          [frankfurtCacheKey]: hit([{ name: 'Frankfurt, Germany', lat: 50.1109, lon: 8.6821, kind: 'city' }]),
        }),
      },
    );
    expect(frankfurtFireSpacetime.resolvedSpacetime?.source).toBe('geocoder');
    expect(frankfurtFireSpacetime.resolvedSpacetime?.lat).toBeCloseTo(50.1109, 3);

    const sahelExcluded = await resolveClaimSpacetime(
      { claim: 'Missile strike in the Sahel' },
      { nowMs: T0, readCache: makeCacheReader({}) },
    );
    expect(sahelExcluded.resolvedSpacetime).toBeNull();

    // 9. Single-flight coalescing on verifyClaimPhysical with empty deps shares Redis GET and applies per-request headers
    const origUrl = process.env.UPSTASH_REDIS_REST_URL;
    const origToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    const origFetch = globalThis.fetch;
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.unit.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'unit-token';
    let redisGets = 0;
    let redisSets = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.includes('/get/')) redisGets += 1;
      else redisSets += 1;
      await new Promise((r) => setTimeout(r, 25));
      return new Response(JSON.stringify({ result: null }), { status: 200 });
    }) as typeof fetch;
    try {
      const req1 = new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' });
      const req2 = new Request('https://worldmonitor.app/api/news/v1/verify-claim-physical', { method: 'POST' });
      const [res1, res2] = await Promise.all([
        verifyClaimPhysical({ request: req1, pathParams: {}, headers: {} } as ServerContext, {
          claim: 'Dockworkers go on strike in Rotterdam',
          mediaUrls: [],
        }),
        verifyClaimPhysical({ request: req2, pathParams: {}, headers: {} } as ServerContext, {
          claim: 'Dockworkers go on strike in Rotterdam',
          mediaUrls: [],
        }),
      ]);
      expect(redisGets).toBe(1);
      expect(redisSets).toBe(1);
      expect(res1.verdictTrace?.rulesEvaluated).toContain('rule:claim_not_physically_observable');
      expect(res2.verdictTrace?.rulesEvaluated).toContain('rule:claim_not_physically_observable');
    } finally {
      globalThis.fetch = origFetch;
      if (origUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
      else process.env.UPSTASH_REDIS_REST_URL = origUrl;
      if (origToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
      else process.env.UPSTASH_REDIS_REST_TOKEN = origToken;
    }
  });

  it('closes reviewer-identified loopholes across power grids, wildfire bootstrap/staleness, escalation dataAvailable, core windows, aviation closure/airport precedence, Suez mask/navwarn, and seismic floors', async () => {
    expect(PHYSICAL_VERDICT_CACHE_KEY_PREFIX).toBe('physical:verdict:v2:');

    // 1. Electrical cable vs telecom/undersea cable + power outage cannot corroborate from Cloudflare internet outage
    expect(detectPowerGridClaim('Power grid blackout caused by a damaged electrical cable in Tehran')).toBe(true);
    expect(detectPowerGridClaim('Undersea cable cut causes internet outage in Egypt')).toBe(false);
    const gridDuringBgpOutage = await runVerifyClaimPhysical(
      { claim: 'Power outage in Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'infra:outages:v1': hit({
            fetchedAt: T0 - 60_000,
            outages: [
              { id: 'ir-bgp-1', title: 'Iran nationwide outage', country: 'IR', outageType: 'NATIONWIDE', severity: 'OUTAGE_SEVERITY_TOTAL', detectedAt: T0 - 300_000 },
            ],
          }),
          'seed-meta:infra:outages': hit({ fetchedAt: T0 - 60_000 }),
        }),
      },
    );
    expect(gridDuringBgpOutage.physicalState).toBe('sensors-blind');
    expect(gridDuringBgpOutage.observations[0]?.reasonCode).toBe('outage_power_grid_not_monitored');

    const internetOutageMatch = await runVerifyClaimPhysical(
      { claim: 'Internet outage in Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'infra:outages:v1': hit({
            fetchedAt: T0 - 60_000,
            outages: [
              { id: 'ir-bgp-1', title: 'Iran nationwide outage', country: 'IR', outageType: 'NATIONWIDE', severity: 'OUTAGE_SEVERITY_TOTAL', detectedAt: T0 - 300_000 },
            ],
          }),
          'seed-meta:infra:outages': hit({ fetchedAt: T0 - 60_000 }),
        }),
      },
    );
    expect(internetOutageMatch.physicalState).toBe('sensor-corroborated');

    // 2. Airport specificity overrides shared city alias ("NOTAM closes London airport at LHR" -> Heathrow)
    const londonLhr = await resolveClaimSpacetime(
      { claim: 'NOTAM closes London airport at LHR', claimedAtMs: T0 },
      { nowMs: T0, readCache: makeCacheReader({}) },
    );
    expect(londonLhr.targetAirportIata).toBe('LHR');
    expect(londonLhr.resolvedSpacetime?.lat).toBeCloseTo(51.47, 2);

    // 3. Bootstrap reads still enforce canonical seed-meta sourceState/errorCode & fall back on stale bootstrap
    const canonicalDegradedOnBootstrap = await runVerifyClaimPhysical(
      { claim: 'Refinery fire near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [], pagination: { totalCount: 0 } }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000, sourceState: 'degraded', errorCode: 'FIRMS_PARTIAL_COVERAGE' }),
          'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
        }),
      },
    );
    expect(canonicalDegradedOnBootstrap.physicalState).toBe('unavailable');
    expect(canonicalDegradedOnBootstrap.observations[0]?.reasonCode).toBe('thermal_partial_firms_coverage');

    const canadaDegradedOnCanadaTarget = await runVerifyClaimPhysical(
      { claim: 'Forest fire near Toronto', lat: 43.65, lon: -79.38, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [], pagination: { totalCount: 0 } }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000, sourceState: 'degraded', errorCode: 'BC_WILDFIRE_SOURCE_FAILED' }),
          'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
        }),
      },
    );
    expect(canadaDegradedOnCanadaTarget.physicalState).toBe('unavailable');

    const staleBootstrapFallbackHit = await runVerifyClaimPhysical(
      { claim: 'Refinery fire near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({ fetchedAt: T0 - 7 * 3_600_000, fireDetections: [], pagination: { totalCount: 0 } }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 7 * 3_600_000 }),
          'wildfire:fires:v1': hit({
            fetchedAt: T0 - 60_000,
            fireDetections: [
              { id: 'canon-1', location: { latitude: 35.69, longitude: 51.39 }, frp: 42, confidence: 'FIRE_CONFIDENCE_HIGH', detectedAt: T0 - 120_000, emergency: true },
            ],
            pagination: { totalCount: 1 },
          }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000, sourceState: 'ok' }),
          'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
        }),
      },
    );
    expect(staleBootstrapFallbackHit.physicalState).toBe('sensor-corroborated');

    // 4. Thermal escalation clusters with dataAvailable: false cannot corroborate
    const unavailableClusterIgnored = await runVerifyClaimPhysical(
      { claim: 'Refinery fire near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [], pagination: { totalCount: 0 } }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000, sourceState: 'ok' }),
          'thermal:escalation:v1': hit({
            fetchedAt: T0 - 60_000,
            dataAvailable: false,
            clusters: [
              {
                id: 'esc-unavail',
                status: 'STATUS_SPIKE',
                confidence: 'THERMAL_CONFIDENCE_HIGH',
                maxFrp: 45,
                totalFrp: 90,
                centroid: { latitude: 35.69, longitude: 51.39 },
                firstDetectedAt: new Date(T0 - 600_000).toISOString(),
                lastDetectedAt: new Date(T0 - 120_000).toISOString(),
                zScore: 5.2,
              },
            ],
          }),
        }),
      },
    );
    expect(unavailableClusterIgnored.physicalState).toBe('unavailable');

    // 5. Explicitly timestamped past claim fails closed to blind when 24h claimed window exceeds feed retention
    const anchor3hAgo = T0 - 3 * 3_600_000;
    const coreOnlyQuietRes = await runVerifyClaimPhysical(
      { claim: 'Refinery fire near Tehran', lat: 35.69, lon: 51.39, claimedAtMs: anchor3hAgo, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({ fetchedAt: T0 - 30 * 60_000, fireDetections: [], pagination: { totalCount: 0 } }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 30 * 60_000 }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 30 * 60_000, sourceState: 'ok' }),
          'thermal:escalation:v1': hit({ fetchedAt: T0 - 30 * 60_000, clusters: [], dataAvailable: true }),
        }),
      },
    );
    expect(coreOnlyQuietRes.physicalState).toBe('sensors-blind');
    expect(coreOnlyQuietRes.observations[0]?.reasonCode).toBe('thermal_partial_window_coverage');

    // 6. Explicit closure claim rejects severe weather delay without closure/ground-stop, while delay claim still corroborates
    const closureWithThunderstorm = await runVerifyClaimPhysical(
      { claim: 'NOTAM closes JFK runway today', lat: 40.6413, lon: -73.7781, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'aviation:delays:faa:v1': hit({
            alerts: [
              { iata: 'JFK', severity: 'FLIGHT_DELAY_SEVERITY_SEVERE', updatedAt: T0 - 120_000, reason: 'Thunderstorms' },
            ],
          }),
          'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
          'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
        }),
        sensorDeps: {
          loadNotams: async () => ({
            data: { closedIcaos: [], restrictedIcaos: [], reasons: {}, coveredIcaos: ['KJFK'] },
            unavailable: false,
          }),
        },
      },
    );
    expect(closureWithThunderstorm.physicalState).toBe('sensors-blind');
    expect(closureWithThunderstorm.observations[0]?.reasonCode).toBe('aviation_nonsevere_disruption_observed');

    const delayWithThunderstorm = await runVerifyClaimPhysical(
      { claim: 'Flights delayed at JFK airport today', lat: 40.6413, lon: -73.7781, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'aviation:delays:faa:v1': hit({
            alerts: [
              { iata: 'JFK', severity: 'FLIGHT_DELAY_SEVERITY_SEVERE', updatedAt: T0 - 120_000, reason: 'Thunderstorms' },
            ],
          }),
          'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
          'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
        }),
        sensorDeps: {
          loadNotams: async () => ({
            data: { closedIcaos: [], restrictedIcaos: [], reasons: {}, coveredIcaos: ['KJFK'] },
            unavailable: false,
          }),
        },
      },
    );
    expect(delayWithThunderstorm.physicalState).toBe('sensor-corroborated');

    // 7. Maritime: Suez Canal point inside corridor reaches quiet; routine dredging closure navwarning is ignored
    const suezRoutineNavwarn = await runVerifyClaimPhysical(
      { claim: 'Tanker incident near Suez Canal', mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'maritime:ukmto-incidents:v1': hit({ dataAvailable: true, fetchedAt: T0 - 60_000, incidents: [] }),
          'maritime:navwarnings:v3': hit({
            dataAvailable: true,
            warnings: [
              {
                id: 'suez-dredge',
                issuedAt: T0 - 300_000,
                title: 'Maintenance notice',
                area: 'Suez Canal approaches',
                text: 'Temporary closure for routine dredging operations',
              },
            ],
          }),
        }),
      },
    );
    expect(suezRoutineNavwarn.physicalState).toBe('observed-quiet');

    // 8. Seismic: M3.8 blind even with unrelated M5.2 nearby; unspecified small earthquake stays blind on empty catalog; M5.5 reaches quiet
    const m38DespiteM52 = await runVerifyClaimPhysical(
      { claim: 'Magnitude-3.8 earthquake hits northern Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'seismology:earthquakes:v1': hit({
            earthquakes: [
              { id: 'eq-m52', magnitude: 5.2, depthKm: 12, occurredAt: T0 - 120_000, place: 'Tehran', location: { latitude: 35.69, longitude: 51.39 } },
            ],
          }),
          'seed-meta:seismology:earthquakes': hit({ fetchedAt: T0 - 60_000 }),
        }),
      },
    );
    expect(m38DespiteM52.physicalState).toBe('sensors-blind');
    expect(m38DespiteM52.observations[0]?.reasonCode).toBe('seismic_below_catalog_magnitude_floor');

    const smallQuakeEmpty = await runVerifyClaimPhysical(
      { claim: 'Small earthquake near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'seismology:earthquakes:v1': hit({ earthquakes: [] }),
          'seed-meta:seismology:earthquakes': hit({ fetchedAt: T0 - 60_000 }),
        }),
      },
    );
    expect(smallQuakeEmpty.physicalState).toBe('sensors-blind');
    expect(smallQuakeEmpty.observations[0]?.reasonCode).toBe('seismic_magnitude_unspecified_below_floor');

    const strongQuakeQuiet = await runVerifyClaimPhysical(
      { claim: 'M5.5 earthquake near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'seismology:earthquakes:v1': hit({ earthquakes: [] }),
          'seed-meta:seismology:earthquakes': hit({ fetchedAt: T0 - 60_000 }),
        }),
      },
    );
    expect(strongQuakeQuiet.physicalState).toBe('observed-quiet');
    expect(strongQuakeQuiet.observations[0]?.summary).toContain('through the latest feed snapshot');

    // 9. Second review round invariants:
    // - Mw moment magnitude parsed & corroborated
    const mwHit = await runVerifyClaimPhysical(
      { claim: 'Mw 5.2 earthquake near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'seismology:earthquakes:v1': hit({
            earthquakes: [
              { id: 'eq-mw52', magnitude: 5.2, depthKm: 12, occurredAt: T0 - 120_000, place: 'Tehran', location: { latitude: 35.69, longitude: 51.39 } },
            ],
          }),
          'seed-meta:seismology:earthquakes': hit({ fetchedAt: T0 - 60_000 }),
        }),
      },
    );
    expect(mwHit.physicalState).toBe('sensor-corroborated');

    // - M7.0 claim does not corroborate from an unrelated M4.6 catalog event
    const m70VsM46 = await runVerifyClaimPhysical(
      { claim: 'M7.0 earthquake near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'seismology:earthquakes:v1': hit({
            earthquakes: [
              { id: 'eq-m46', magnitude: 4.6, depthKm: 10, occurredAt: T0 - 120_000, place: 'Tehran', location: { latitude: 35.69, longitude: 51.39 } },
            ],
          }),
          'seed-meta:seismology:earthquakes': hit({ fetchedAt: T0 - 60_000 }),
        }),
      },
    );
    expect(m70VsM46.physicalState).toBe('observed-quiet');

    // - Explicit power grid outage mentioning internet remains blind under Cloudflare internet outage
    expect(detectPowerGridClaim('Power grid outage disrupts internet in Tehran')).toBe(true);
    const gridMentioningInternet = await runVerifyClaimPhysical(
      { claim: 'Power grid outage disrupts internet in Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'infra:outages:v1': hit({
            fetchedAt: T0 - 60_000,
            outages: [
              { id: 'ir-bgp-2', title: 'Iran internet disruption', country: 'IR', outageType: 'NATIONWIDE', severity: 'OUTAGE_SEVERITY_TOTAL', detectedAt: T0 - 180_000 },
            ],
          }),
          'seed-meta:infra:outages': hit({ fetchedAt: T0 - 60_000 }),
        }),
      },
    );
    expect(gridMentioningInternet.physicalState).toBe('sensors-blind');
    expect(gridMentioningInternet.observations[0]?.reasonCode).toBe('outage_power_grid_not_monitored');

    // - "NOTAM reports flight delays at JFK" does not require closure wording and corroborates from severe FAA delay
    const notamDelayClaim = await runVerifyClaimPhysical(
      { claim: 'NOTAM reports flight delays at JFK', lat: 40.6413, lon: -73.7781, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'aviation:delays:faa:v1': hit({
            alerts: [
              { iata: 'JFK', severity: 'FLIGHT_DELAY_SEVERITY_SEVERE', updatedAt: T0 - 120_000, reason: 'Thunderstorms' },
            ],
          }),
          'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
          'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
        }),
        sensorDeps: {
          loadNotams: async () => ({
            data: { closedIcaos: [], restrictedIcaos: [], reasons: {}, coveredIcaos: ['KJFK'] },
            unavailable: false,
          }),
        },
      },
    );
    expect(notamDelayClaim.physicalState).toBe('sensor-corroborated');

    // - Specific airport in one city keeps city-only airport matches in another city ambiguous
    const multiCityAirport = await resolveClaimSpacetime(
      { claim: 'NOTAM closes LHR and Tokyo airport', claimedAtMs: T0 },
      { nowMs: T0, readCache: makeCacheReader({}) },
    );
    expect(multiCityAirport.abstentionReason).toBe('ambiguous_multiple_locations');
    const multiCityAirportExplicit = await resolveClaimSpacetime(
      { claim: 'NOTAM closes LHR and Tokyo airport', lat: 51.47, lon: -0.4543, claimedAtMs: T0 },
      { nowMs: T0, readCache: makeCacheReader({}) },
    );
    expect(multiCityAirportExplicit.targetAirportConflict).toBe(true);
    expect(multiCityAirportExplicit.targetAirportIata).toBeNull();

    // - Future-dated thermal claim returns blind even when an earlier hotspot sits inside the window
    const futureThermalMatch = await runVerifyClaimPhysical(
      { claim: 'Refinery fire near Tehran', lat: 35.69, lon: 51.39, claimedAtMs: T0 + 2 * 3_600_000, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({
            fetchedAt: T0 - 60_000,
            fireDetections: [
              { id: 'early-hot', location: { latitude: 35.69, longitude: 51.39 }, frp: 60, confidence: 'FIRE_CONFIDENCE_HIGH', detectedAt: T0 - 600_000, emergency: true },
            ],
            pagination: { totalCount: 1 },
          }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000, sourceState: 'ok' }),
          'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
        }),
      },
    );
    expect(futureThermalMatch.physicalState).toBe('sensors-blind');
    expect(futureThermalMatch.observations[0]?.reasonCode).toBe('future_window_not_yet_observed');

    // - Older escalation feed that does not reach live coreEnd prevents false quiet claim across both thermal feeds
    const staleEscCoreRes = await runVerifyClaimPhysical(
      { claim: 'Refinery fire near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({ fetchedAt: T0 - 30 * 60_000, fireDetections: [], pagination: { totalCount: 0 } }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 30 * 60_000 }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 30 * 60_000, sourceState: 'ok' }),
          'thermal:escalation:v1': hit({ fetchedAt: T0 - 5 * 3_600_000, clusters: [], dataAvailable: true }),
        }),
      },
    );
    expect(staleEscCoreRes.physicalState).toBe('sensors-blind');
    expect(staleEscCoreRes.observations[0]?.reasonCode).toBe('thermal_partial_window_coverage');
    expect(staleEscCoreRes.observations[0]?.sourceKey).toBe('thermal:escalation:v1');

    // - Maritime land target near chokepoint returns blind even with active security navwarning + stale UKMTO incident ignored
    const bandarAbbasLandSt = {
      lat: 27.18,
      lon: 56.28,
      radiusKm: 35,
      windowStartMs: T0 - 6 * 3_600_000,
      windowEndMs: T0 + 2 * 3_600_000,
      source: 'cluster' as const,
      locationConfidence: 0.85,
    };
    const landNearHormuzWithNavwarn = await queryPhysicalSensors(
      bandarAbbasLandSt,
      {
        resolvedSpacetime: bandarAbbasLandSt,
        claimCategory: 'kinetic_strike',
        placeLabel: 'Bandar Abbas',
        countryCode: 'IR',
        countryName: null,
        surface: 'land',
        nearbyWatchedSiteId: 'chokepoint:hormuz',
        abstentionReason: null,
      },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [], pagination: { totalCount: 0 } }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000, sourceState: 'ok' }),
          'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
          'orbital:point-passes:v1:26.56:56.25': hit({ stale: false, archiveStatus: 'complete', acquisitions: [], passes: [] }),
          'seismology:earthquakes:v1': hit({ earthquakes: [] }),
          'seed-meta:seismology:earthquakes': hit({ fetchedAt: T0 - 60_000 }),
          'maritime:ukmto-incidents:v1': hit({
            dataAvailable: true,
            stale: false,
            fetchedAt: T0 - 60_000,
            incidents: [
              { id: 'ukmto-bandar', incidentNumber: 9, incidentType: 'Attack', place: 'Hormuz', description: 'Attack', occurredAt: T0 - 120_000, reportedAt: T0 - 120_000, location: { latitude: 26.56, longitude: 56.25 } },
            ],
          }),
          'maritime:navwarnings:v3': hit({
            dataAvailable: true,
            warnings: [
              { id: 'nw-hostile', issuedAt: T0 - 120_000, title: 'Alert', area: 'Strait of Hormuz', text: 'Missile attack reported in Strait of Hormuz' },
            ],
          }),
        }),
      },
    );
    const landMaritimeObs = landNearHormuzWithNavwarn.find((o) => o.modality === 'maritime');
    expect(landMaritimeObs?.state).toBe('blind');
    expect(landMaritimeObs?.reasonCode).toBe('maritime_inland_target');

    const staleUkmtoIncidentIgnored = await runVerifyClaimPhysical(
      { claim: 'Tanker attack in Strait of Hormuz', mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'maritime:ukmto-incidents:v1': hit({
            dataAvailable: true,
            stale: true,
            fetchedAt: T0 - 8 * 3_600_000,
            incidents: [
              { id: 'ukmto-stale', incidentNumber: 12, incidentType: 'Attack', place: 'Hormuz', description: 'Old incident', occurredAt: T0 - 120_000, reportedAt: T0 - 120_000, location: { latitude: 26.5, longitude: 56.5 } },
            ],
          }),
        }),
      },
    );
    expect(staleUkmtoIncidentIgnored.physicalState).toBe('unavailable');
    expect(staleUkmtoIncidentIgnored.observations[0]?.reasonCode).toBe('maritime_snapshot_stale');

    // 10. Third review round invariants:
    // - "M: 4.3 earthquake" parses colon separator and fails closed below M4.5 floor; "M: 5.2 earthquake" corroborates
    expect(extractClaimedMagnitude('M: 4.3 earthquake near Tehran', 'seismic_event')).toBe(4.3);
    expect(extractClaimedMagnitude('M: 5.2 earthquake near Tehran', 'seismic_event')).toBe(5.2);
    const mColon43DespiteM52 = await runVerifyClaimPhysical(
      { claim: 'M: 4.3 earthquake near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'seismology:earthquakes:v1': hit({
            earthquakes: [
              { id: 'eq-colon-m52', magnitude: 5.2, depthKm: 10, occurredAt: T0 - 120_000, place: 'Tehran', location: { latitude: 35.69, longitude: 51.39 } },
            ],
          }),
          'seed-meta:seismology:earthquakes': hit({ fetchedAt: T0 - 60_000 }),
        }),
      },
    );
    expect(mColon43DespiteM52.physicalState).toBe('sensors-blind');
    expect(mColon43DespiteM52.observations[0]?.reasonCode).toBe('seismic_below_catalog_magnitude_floor');

    const mColon52Matches = await runVerifyClaimPhysical(
      { claim: 'M: 5.2 earthquake near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'seismology:earthquakes:v1': hit({
            earthquakes: [
              { id: 'eq-colon-m52', magnitude: 5.2, depthKm: 10, occurredAt: T0 - 120_000, place: 'Tehran', location: { latitude: 35.69, longitude: 51.39 } },
            ],
          }),
          'seed-meta:seismology:earthquakes': hit({ fetchedAt: T0 - 60_000 }),
        }),
      },
    );
    expect(mColon52Matches.physicalState).toBe('sensor-corroborated');

    // - "Electricity outage disrupts internet in Tehran" is power-grid blind under BGP outage, while "Internet outage across Tehran" still corroborates
    expect(detectPowerGridClaim('Electricity outage disrupts internet in Tehran')).toBe(true);
    expect(detectPowerGridClaim('Internet outage across Tehran')).toBe(false);
    const electricityOutageBlind = await runVerifyClaimPhysical(
      { claim: 'Electricity outage disrupts internet in Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'infra:outages:v1': hit({
            fetchedAt: T0 - 60_000,
            outages: [
              { id: 'ir-bgp-3', title: 'Iran internet disruption', country: 'IR', outageType: 'NATIONWIDE', severity: 'OUTAGE_SEVERITY_TOTAL', detectedAt: T0 - 180_000 },
            ],
          }),
          'seed-meta:infra:outages': hit({ fetchedAt: T0 - 60_000 }),
        }),
      },
    );
    expect(electricityOutageBlind.physicalState).toBe('sensors-blind');
    expect(electricityOutageBlind.observations[0]?.reasonCode).toBe('outage_power_grid_not_monitored');

    const internetOutageMatches = await runVerifyClaimPhysical(
      { claim: 'Internet outage across Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'infra:outages:v1': hit({
            fetchedAt: T0 - 60_000,
            outages: [
              { id: 'ir-bgp-3', title: 'Iran internet disruption', country: 'IR', outageType: 'NATIONWIDE', severity: 'OUTAGE_SEVERITY_TOTAL', detectedAt: T0 - 180_000 },
            ],
          }),
          'seed-meta:infra:outages': hit({ fetchedAt: T0 - 60_000 }),
        }),
      },
    );
    expect(internetOutageMatches.physicalState).toBe('sensor-corroborated');

    // - Non-aviation road closure does not trigger explicit aviation closure requirement, while "NOTAM closes JFK runway" still does
    expect(detectExplicitAirspaceClosureClaim('NOTAM reports flight delays at JFK after an access road closed', 'airspace_closure')).toBe(false);
    expect(detectExplicitAirspaceClosureClaim('NOTAM closes JFK runway', 'airspace_closure')).toBe(true);
    const roadClosureDelayRes = await runVerifyClaimPhysical(
      { claim: 'NOTAM reports flight delays at JFK after an access road closed', lat: 40.6413, lon: -73.7781, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'aviation:delays:faa:v1': hit({
            alerts: [
              { iata: 'JFK', severity: 'FLIGHT_DELAY_SEVERITY_SEVERE', updatedAt: T0 - 120_000, reason: 'Volume' },
            ],
          }),
          'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
          'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
        }),
        sensorDeps: {
          loadNotams: async () => ({
            data: { closedIcaos: [], restrictedIcaos: [], reasons: {}, coveredIcaos: ['KJFK'] },
            unavailable: false,
          }),
        },
      },
    );
    expect(roadClosureDelayRes.physicalState).toBe('sensor-corroborated');

    // - Stale 7h-old bootstrap FIRMS hotspot cannot corroborate on canonical miss, while fresh escalation cluster still corroborates degraded
    const staleBootstrapHotspotRejected = await runVerifyClaimPhysical(
      { claim: 'Refinery fire near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({
            fetchedAt: T0 - 7 * 3_600_000,
            fireDetections: [
              { id: 'stale-boot-1', location: { latitude: 35.69, longitude: 51.39 }, frp: 75, confidence: 'FIRE_CONFIDENCE_HIGH', detectedAt: T0 - 120_000, emergency: true },
            ],
            pagination: { totalCount: 1 },
          }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 7 * 3_600_000 }),
          'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
        }),
      },
    );
    expect(staleBootstrapHotspotRejected.physicalState).toBe('unavailable');
    expect(staleBootstrapHotspotRejected.observations[0]?.reasonCode).toBe('thermal_feed_stale');

    const freshEscalationWithStaleFirms = await runVerifyClaimPhysical(
      { claim: 'Refinery fire near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({
            fetchedAt: T0 - 7 * 3_600_000,
            fireDetections: [
              { id: 'stale-boot-2', location: { latitude: 35.69, longitude: 51.39 }, frp: 75, confidence: 'FIRE_CONFIDENCE_HIGH', detectedAt: T0 - 120_000, emergency: true },
            ],
            pagination: { totalCount: 1 },
          }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 7 * 3_600_000 }),
          'thermal:escalation:v1': hit({
            fetchedAt: T0 - 60_000,
            dataAvailable: true,
            clusters: [
              {
                id: 'fresh-esc-1',
                status: 'STATUS_SPIKE',
                confidence: 'THERMAL_CONFIDENCE_HIGH',
                maxFrp: 45,
                totalFrp: 90,
                centroid: { latitude: 35.69, longitude: 51.39 },
                firstDetectedAt: new Date(T0 - 600_000).toISOString(),
                lastDetectedAt: new Date(T0 - 120_000).toISOString(),
                zScore: 5.5,
              },
            ],
          }),
        }),
      },
    );
    expect(freshEscalationWithStaleFirms.physicalState).toBe('sensor-corroborated');
    expect(freshEscalationWithStaleFirms.degraded).toBe(true);
    expect(freshEscalationWithStaleFirms.observations[0]?.sourceKey).toBe('thermal:escalation:v1');

    // - Stale 2h-old seismic catalog and stale 2h-old outage feed do not corroborate matching events
    const staleSeismicCatalogRejected = await runVerifyClaimPhysical(
      { claim: 'M5.2 earthquake near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'seismology:earthquakes:v1': hit({
            earthquakes: [
              { id: 'eq-stale', magnitude: 5.2, depthKm: 10, occurredAt: T0 - 120_000, place: 'Tehran', location: { latitude: 35.69, longitude: 51.39 } },
            ],
          }),
          'seed-meta:seismology:earthquakes': hit({ fetchedAt: T0 - 2 * 3_600_000 }),
        }),
      },
    );
    expect(staleSeismicCatalogRejected.physicalState).toBe('unavailable');
    expect(staleSeismicCatalogRejected.observations[0]?.reasonCode).toBe('seismic_feed_stale');

    const staleOutageRejected = await runVerifyClaimPhysical(
      { claim: 'Internet outage across Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'infra:outages:v1': hit({
            fetchedAt: T0 - 2 * 3_600_000,
            outages: [
              { id: 'ir-stale', title: 'Iran outage', country: 'IR', outageType: 'NATIONWIDE', severity: 'OUTAGE_SEVERITY_TOTAL', detectedAt: T0 - 120_000 },
            ],
          }),
          'seed-meta:infra:outages': hit({ fetchedAt: T0 - 2 * 3_600_000 }),
        }),
      },
    );
    expect(staleOutageRejected.physicalState).toBe('unavailable');
    expect(staleOutageRejected.observations[0]?.reasonCode).toBe('outage_feed_stale');

    // - UKMTO title attack alert and scheduled missile firing exercise navwarnings do not corroborate maritime attacks, while real incident body still does
    const ukmtoTitleAndExerciseIgnored = await runVerifyClaimPhysical(
      { claim: 'Tanker attack in Strait of Hormuz', mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'maritime:ukmto-incidents:v1': hit({ dataAvailable: true, stale: false, fetchedAt: T0 - 60_000, incidents: [] }),
          'maritime:navwarnings:v3': hit({
            dataAvailable: true,
            warnings: [
              { id: 'nw-ukmto-dredge', issuedAt: T0 - 120_000, title: 'UKMTO WARNING: vessel attack alert 021-26', area: 'Strait of Hormuz', text: 'Temporary closure for routine dredging operations' },
              { id: 'nw-missile-ex', issuedAt: T0 - 120_000, title: 'NAVAREA IX', area: 'Strait of Hormuz', text: 'Scheduled naval missile firing exercise' },
            ],
          }),
        }),
      },
    );
    expect(ukmtoTitleAndExerciseIgnored.physicalState).toBe('observed-quiet');

    const realNavwarnBodyCorroborates = await runVerifyClaimPhysical(
      { claim: 'Tanker attack in Strait of Hormuz', mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'maritime:ukmto-incidents:v1': hit({ dataAvailable: true, stale: false, fetchedAt: T0 - 60_000, incidents: [] }),
          'maritime:navwarnings:v3': hit({
            dataAvailable: true,
            warnings: [
              { id: 'nw-attack', issuedAt: T0 - 120_000, title: 'UKMTO WARNING 022-26', area: 'Strait of Hormuz', text: 'Vessel struck by missile attack in Strait of Hormuz' },
            ],
          }),
        }),
      },
    );
    expect(realNavwarnBodyCorroborates.physicalState).toBe('sensor-corroborated');
    expect(realNavwarnBodyCorroborates.observations[0]?.reasonCode).toBe('maritime_navwarning_matched');

    // 11. Fourth review round invariants:
    // - Explicit runway/airport closure rejects restriction-grade NOTAMs (restrictedIcaos), while closedIcaos and non-closure restriction claims still corroborate
    const restrictedNotamClosureRejected = await runVerifyClaimPhysical(
      { claim: 'Runway 27 closed at JFK airport', lat: 40.6413, lon: -73.7781, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'aviation:delays:faa:v1': hit({ alerts: [] }),
          'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
          'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
        }),
        sensorDeps: {
          loadNotams: async () => ({
            data: { closedIcaos: [], restrictedIcaos: ['KJFK'], reasons: { KJFK: 'TFR restriction' }, coveredIcaos: ['KJFK'] },
            unavailable: false,
          }),
        },
      },
    );
    expect(restrictedNotamClosureRejected.physicalState).toBe('sensors-blind');
    expect(restrictedNotamClosureRejected.observations[0]?.reasonCode).toBe('aviation_nonsevere_disruption_observed');

    const closedNotamCorroborates = await runVerifyClaimPhysical(
      { claim: 'Runway 27 closed at JFK airport', lat: 40.6413, lon: -73.7781, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'aviation:delays:faa:v1': hit({ alerts: [] }),
          'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
          'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
        }),
        sensorDeps: {
          loadNotams: async () => ({
            data: { closedIcaos: ['KJFK'], restrictedIcaos: [], reasons: { KJFK: 'Runway closed' }, coveredIcaos: ['KJFK'] },
            unavailable: false,
          }),
        },
      },
    );
    expect(closedNotamCorroborates.physicalState).toBe('sensor-corroborated');

    // - Restriction-grade NOTAMs (restrictedIcaos) fail closed to blind rather than corroborating airspace or non-airspace claims
    const restrictionNotamMappedToBlind = await runVerifyClaimPhysical(
      { claim: 'NOTAM airspace restriction at JFK', lat: 40.6413, lon: -73.7781, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'aviation:delays:faa:v1': hit({ alerts: [] }),
          'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
          'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
        }),
        sensorDeps: {
          loadNotams: async () => ({
            data: { closedIcaos: [], restrictedIcaos: ['KJFK'], reasons: { KJFK: 'TFR restriction' }, coveredIcaos: ['KJFK'] },
            unavailable: false,
          }),
        },
      },
    );
    expect(restrictionNotamMappedToBlind.physicalState).toBe('sensors-blind');
    expect(restrictionNotamMappedToBlind.observations[0]?.reasonCode).toBe('aviation_nonsevere_disruption_observed');

    // - Pinned general claim abstains as unobservable even when explicit coordinates sit on a fresh FIRMS hotspot
    const pinnedGeneralAbstains = await runVerifyClaimPhysical(
      { claim: 'Trade summit held near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({
            fetchedAt: T0 - 60_000,
            fireDetections: [
              { id: 'summit-hot', location: { latitude: 35.69, longitude: 51.39 }, frp: 80, confidence: 'FIRE_CONFIDENCE_HIGH', detectedAt: T0 - 120_000, emergency: true },
            ],
            pagination: { totalCount: 1 },
          }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 60_000 }),
          'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
        }),
      },
    );
    expect(pinnedGeneralAbstains.physicalState).toBe('media-only-unconfirmed');
    expect(pinnedGeneralAbstains.verdictTrace.locationAbstained).toBe(true);
    expect(pinnedGeneralAbstains.observations).toEqual([]);
    expect(pinnedGeneralAbstains.verdictTrace.rulesEvaluated).toContain('rule:claim_not_physically_observable');

    // - Real Natural Earth UKMTO mask parity + inland pins through resolveClaimSpacetime reject navwarning matches + coord-bound navwarnings
    expect(UKMTO_LAND_MASK_ROWS.length).toBe(470);
    expect(classifyUkmtoWaterSurface(26.5, 56.5)).toBe('maritime');
    expect(classifyUkmtoWaterSurface(12.5, 43.3)).toBe('maritime');
    expect(classifyUkmtoWaterSurface(30.5, 32.3)).toBe('maritime');
    expect(classifyUkmtoWaterSurface(27.3, 56.8)).toBe('land');
    expect(classifyUkmtoWaterSurface(22.93, 57.53)).toBe('land');
    expect(classifyUkmtoWaterSurface(25.0, 55.3)).toBe('land');

    const inlandPinHormozgan = await runVerifyClaimPhysical(
      { claim: 'Tanker attack reported near Strait of Hormuz', lat: 27.3, lon: 56.8, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'maritime:ukmto-incidents:v1': hit({ dataAvailable: true, stale: false, fetchedAt: T0 - 60_000, incidents: [] }),
          'maritime:navwarnings:v3': hit({
            dataAvailable: true,
            warnings: [
              { id: 'nw-hormuz-real', issuedAt: T0 - 120_000, title: 'UKMTO WARNING', area: 'Strait of Hormuz', text: 'Vessel struck by missile attack in Strait of Hormuz' },
            ],
          }),
        }),
      },
    );
    expect(inlandPinHormozgan.physicalState).toBe('sensors-blind');
    expect(inlandPinHormozgan.observations[0]?.reasonCode).toBe('maritime_inland_target');

    const distantCoordsNavwarnIgnored = await runVerifyClaimPhysical(
      { claim: 'Tanker attack in Strait of Hormuz', lat: 26.5, lon: 56.5, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'maritime:ukmto-incidents:v1': hit({ dataAvailable: true, stale: false, fetchedAt: T0 - 60_000, incidents: [] }),
          'maritime:navwarnings:v3': hit({
            dataAvailable: true,
            warnings: [
              { id: 'nw-bab-coords', issuedAt: T0 - 120_000, title: 'NAVAREA IX', area: 'Strait of Hormuz approach', text: 'Vessel attacked near 12-30.0N 043-18.0E transiting from Strait of Hormuz' },
            ],
          }),
        }),
      },
    );
    expect(distantCoordsNavwarnIgnored.physicalState).toBe('observed-quiet');

    // - "A magnitude 5.2 explosion rocked the Isfahan refinery" classifies as kinetic_strike and ignores deep M5.2 tectonic quake & never-quiet rule
    const magExplosionDeepQuake = await runVerifyClaimPhysical(
      { claim: 'A magnitude 5.2 explosion rocked the Isfahan refinery', lat: 32.65, lon: 51.68, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [], pagination: { totalCount: 0 } }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 60_000, sourceState: 'ok' }),
          'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
          'orbital:point-passes:v1:32.65:51.68': hit({ stale: false, archiveStatus: 'complete', acquisitions: [], passes: [] }),
          'seismology:earthquakes:v1': hit({
            earthquakes: [
              { id: 'eq-isfahan-deep', magnitude: 5.2, depthKm: 45, occurredAt: T0 - 120_000, place: 'Isfahan', location: { latitude: 32.65, longitude: 51.68 } },
            ],
          }),
          'seed-meta:seismology:earthquakes': hit({ fetchedAt: T0 - 60_000 }),
        }),
      },
    );
    expect(magExplosionDeepQuake.verdictTrace.claimCategory).toBe('kinetic_strike');
    expect(magExplosionDeepQuake.physicalState).toBe('sensors-blind');
    expect(magExplosionDeepQuake.observations.find((o) => o.modality === 'seismic')?.reasonCode).toBe('seismic_below_detection_threshold');

    // - "M: 10.0 earthquake" parses 10 and rejects M5.2 event outside tolerance band
    expect(extractClaimedMagnitude('M: 10.0 earthquake near Tehran', 'seismic_event')).toBe(10);
    const m10VsM52 = await runVerifyClaimPhysical(
      { claim: 'M: 10.0 earthquake near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'seismology:earthquakes:v1': hit({
            earthquakes: [
              { id: 'eq-m52-only', magnitude: 5.2, depthKm: 10, occurredAt: T0 - 120_000, place: 'Tehran', location: { latitude: 35.69, longitude: 51.39 } },
            ],
          }),
          'seed-meta:seismology:earthquakes': hit({ fetchedAt: T0 - 60_000 }),
        }),
      },
    );
    expect(m10VsM52.physicalState).toBe('observed-quiet');

    // - Headline colon keeps aviation closure subject attached ("JFK runway: closed until further notice") while causal road closure stays unattached
    expect(detectExplicitAirspaceClosureClaim('JFK runway: closed until further notice', 'airspace_closure')).toBe(true);
    expect(detectExplicitAirspaceClosureClaim('Flight advisory: access road closed near JFK', 'airspace_closure')).toBe(false);
    const colonClosureWithStorm = await runVerifyClaimPhysical(
      { claim: 'JFK runway: closed until further notice', lat: 40.6413, lon: -73.7781, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'aviation:delays:faa:v1': hit({
            alerts: [
              { iata: 'JFK', severity: 'FLIGHT_DELAY_SEVERITY_SEVERE', updatedAt: T0 - 120_000, reason: 'Thunderstorms' },
            ],
          }),
          'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
          'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
        }),
        sensorDeps: {
          loadNotams: async () => ({
            data: { closedIcaos: [], restrictedIcaos: [], reasons: {}, coveredIcaos: ['KJFK'] },
            unavailable: false,
          }),
        },
      },
    );
    expect(colonClosureWithStorm.physicalState).toBe('sensors-blind');
    expect(colonClosureWithStorm.observations[0]?.reasonCode).toBe('aviation_nonsevere_disruption_observed');

    // - Live country-scoped outage capped at -10h retention never describes +2h future in quiet summary
    const iranCacheKey = await placeSearchCacheKey('iran');
    const cappedOutages = Array.from({ length: 50 }, (_, idx) => ({
      id: `cap-${idx}`,
      title: `Other country ${idx}`,
      country: 'US',
      detectedAt: T0 - 10 * 3_600_000 + idx * 1000,
    }));
    const liveCoreOutageSummary = await runVerifyClaimPhysical(
      { claim: 'Internet outage in Iran', mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          [iranCacheKey]: hit([{ name: 'Iran', lat: 32.4279, lon: 53.688, kind: 'country' }]),
          'infra:outages:v1': hit({ fetchedAt: T0 - 60_000, outages: cappedOutages }),
          'seed-meta:infra:outages': hit({ fetchedAt: T0 - 60_000 }),
        }),
      },
    );
    expect(liveCoreOutageSummary.physicalState).toBe('observed-quiet');
    expect(liveCoreOutageSummary.observations[0]?.summary).toContain('through the latest feed snapshot');
    expect(liveCoreOutageSummary.observations[0]?.summary).not.toContain('+2h');

    // - Out-of-range FIRMS detection (lat 144.31, lon -128.61) is rejected before distance check
    const outOfRangeFirms = await runVerifyClaimPhysical(
      { claim: 'Refinery fire near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({
            fetchedAt: T0 - 60_000,
            fireDetections: [
              { id: 'bad-coord-1', location: { latitude: 144.31, longitude: -128.61 }, frp: 90, confidence: 'FIRE_CONFIDENCE_HIGH', detectedAt: T0 - 120_000, emergency: true },
            ],
            pagination: { totalCount: 1 },
          }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 60_000, sourceState: 'ok' }),
          'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
        }),
      },
    );
    expect(outOfRangeFirms.physicalState).toBe('observed-quiet');

    // - Fresh out-of-window JFK NOTAM does not discard timely EWR FAA delay alert inside a custom window
    const nycCustomWindowSt = {
      lat: 40.66,
      lon: -73.98,
      radiusKm: 40,
      windowStartMs: T0 - 2 * 3_600_000,
      windowEndMs: T0 + 3_600_000,
      source: 'cluster' as const,
      locationConfidence: 0.85,
    };
    const ewrNotBlockedByOlderNotam = await queryPhysicalSensors(
      nycCustomWindowSt,
      {
        resolvedSpacetime: nycCustomWindowSt,
        claimCategory: 'airspace_closure',
        placeLabel: 'New York area',
        countryCode: 'US',
        countryName: null,
        surface: 'land',
        nearbyWatchedSiteId: null,
        targetAirportIata: null,
        targetAirportIcao: null,
        isExplicitClosureClaim: false,
        abstentionReason: null,
      },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'aviation:delays:faa:v1': hit({
            alerts: [
              { iata: 'EWR', severity: 'FLIGHT_DELAY_SEVERITY_SEVERE', updatedAt: T0 - 30 * 60_000, reason: 'Ground delay' },
            ],
          }),
          'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
          'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 3 * 3_600_000 }),
          'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
        }),
        loadNotams: async () => ({
          data: { closedIcaos: ['KJFK'], restrictedIcaos: [], reasons: { KJFK: 'Older window NOTAM' }, coveredIcaos: ['KJFK', 'KEWR'] },
          unavailable: false,
        }),
      },
    );
    expect(ewrNotBlockedByOlderNotam[0]?.state).toBe('corroborated');
    expect(ewrNotBlockedByOlderNotam[0]?.evidenceIds).toEqual(['airport:EWR']);
    expect(ewrNotBlockedByOlderNotam[0]?.observedAtMs).toBe(T0 - 30 * 60_000);

    // - Seismic envelope freshness rejects stale wrapped payload even when seed-meta was refreshed with recordCount: 0
    const staleEnvelopeRejected = await runVerifyClaimPhysical(
      { claim: 'M5.2 earthquake near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'seismology:earthquakes:v1': hit({
            _seed: { fetchedAt: T0 - 2 * 3_600_000, recordCount: 1, sourceVersion: 'usgs-v1', schemaVersion: 1, state: 'OK' },
            data: {
              earthquakes: [
                { id: 'eq-env-stale', magnitude: 5.2, depthKm: 10, occurredAt: T0 - 120_000, place: 'Tehran', location: { latitude: 35.69, longitude: 51.39 } },
              ],
            },
          }),
          'seed-meta:seismology:earthquakes': hit({ fetchedAt: T0 - 60_000, recordCount: 0 }),
        }),
      },
    );
    expect(staleEnvelopeRejected.physicalState).toBe('unavailable');
    expect(staleEnvelopeRejected.observations[0]?.reasonCode).toBe('seismic_feed_stale');

    const zeroMetaOverBareCatalogRejected = await runVerifyClaimPhysical(
      { claim: 'M5.2 earthquake near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'seismology:earthquakes:v1': hit({
            earthquakes: [
              { id: 'eq-bare-old', magnitude: 5.2, depthKm: 10, occurredAt: T0 - 120_000, place: 'Tehran', location: { latitude: 35.69, longitude: 51.39 } },
            ],
          }),
          'seed-meta:seismology:earthquakes': hit({ fetchedAt: T0 - 60_000, recordCount: 0 }),
        }),
      },
    );
    expect(zeroMetaOverBareCatalogRejected.physicalState).toBe('unavailable');
    expect(zeroMetaOverBareCatalogRejected.observations[0]?.reasonCode).toBe('seismic_feed_stale');

    const freshEnvelopeCorroborates = await runVerifyClaimPhysical(
      { claim: 'M5.2 earthquake near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'seismology:earthquakes:v1': hit({
            _seed: { fetchedAt: T0 - 60_000, recordCount: 1, sourceVersion: 'usgs-v1', schemaVersion: 1, state: 'OK' },
            data: {
              earthquakes: [
                { id: 'eq-env-fresh', magnitude: 5.2, depthKm: 10, occurredAt: T0 - 120_000, place: 'Tehran', location: { latitude: 35.69, longitude: 51.39 } },
              ],
            },
          }),
          'seed-meta:seismology:earthquakes': hit({ fetchedAt: T0 - 2 * 3_600_000 }),
        }),
      },
    );
    expect(freshEnvelopeCorroborates.physicalState).toBe('sensor-corroborated');

    // 12. Fifth review round invariants:
    // - Production runVerifyClaimPhysical (without deps.readCache) preserves _seed envelopes for seismic reads
    const prevUpstashUrl = process.env.UPSTASH_REDIS_REST_URL;
    const prevUpstashToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    const prevLocalMode = process.env.LOCAL_API_MODE;
    const prevFetch = globalThis.fetch;
    try {
      process.env.UPSTASH_REDIS_REST_URL = 'https://mock-upstash.test';
      process.env.UPSTASH_REDIS_REST_TOKEN = 'mock-token';
      delete process.env.LOCAL_API_MODE;

      let envelopePayload: Record<string, unknown> = {
        _seed: { fetchedAt: T0 - 2 * 3_600_000, recordCount: 1, sourceVersion: 'usgs-v1', schemaVersion: 1, state: 'OK' },
        data: {
          earthquakes: [
            { id: 'eq-prod-env', magnitude: 5.2, depthKm: 10, occurredAt: T0 - 120_000, place: 'Tehran', location: { latitude: 35.69, longitude: 51.39 } },
          ],
        },
      };
      let metaPayload: Record<string, unknown> = { fetchedAt: T0 - 60_000, recordCount: 0 };

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const prefix = 'https://mock-upstash.test/get/';
        if (!url.startsWith(prefix)) {
          return new Response(JSON.stringify({ result: null }), { status: 200 });
        }
        const key = decodeURIComponent(url.slice(prefix.length));
        const val =
          key === 'seismology:earthquakes:v1'
            ? envelopePayload
            : key === 'seed-meta:seismology:earthquakes'
              ? metaPayload
              : null;
        return new Response(JSON.stringify({ result: val ? JSON.stringify(val) : null }), { status: 200 });
      }) as typeof fetch;

      const prodStaleEnvelopeRes = await runVerifyClaimPhysical(
        { claim: 'M5.2 earthquake near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
        { nowMs: T0 },
      );
      expect(prodStaleEnvelopeRes.physicalState).toBe('unavailable');
      expect(prodStaleEnvelopeRes.observations[0]?.reasonCode).toBe('seismic_feed_stale');

      envelopePayload = {
        ...envelopePayload,
        _seed: { fetchedAt: T0 - 60_000, recordCount: 1, sourceVersion: 'usgs-v1', schemaVersion: 1, state: 'OK' },
      };
      metaPayload = { fetchedAt: T0 - 2 * 3_600_000 };

      const prodFreshEnvelopeRes = await runVerifyClaimPhysical(
        { claim: 'M5.2 earthquake near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
        { nowMs: T0 },
      );
      expect(prodFreshEnvelopeRes.physicalState).toBe('sensor-corroborated');
    } finally {
      globalThis.fetch = prevFetch;
      if (prevUpstashUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
      else process.env.UPSTASH_REDIS_REST_URL = prevUpstashUrl;
      if (prevUpstashToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
      else process.env.UPSTASH_REDIS_REST_TOKEN = prevUpstashToken;
      if (prevLocalMode === undefined) delete process.env.LOCAL_API_MODE;
      else process.env.LOCAL_API_MODE = prevLocalMode;
    }

    // - Bomb/detonation/warhead claims with magnitude classify as kinetic_strike and ignore deep quakes
    const quietOrbitalAdapter = async () => ({
      modality: 'orbital' as const,
      state: 'quiet' as const,
      summary: 'Clear orbital pass with no surface change detected',
      observedAtMs: T0 - 120_000,
      cloudCoverPct: 0,
      sourceKey: 'orbital:point-passes:v1',
      evidenceIds: ['orb-quiet-round5'],
      reasonCode: 'orbital_no_change_detected',
    });

    const bombMagDeepQuakeIgnored = await runVerifyClaimPhysical(
      { claim: 'Bomb exploded at magnitude 5.2 near Isfahan', lat: 32.65, lon: 51.68, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [], pagination: { totalCount: 0 } }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000, sourceState: 'ok' }),
          'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
          'seismology:earthquakes:v1': hit({
            earthquakes: [
              { id: 'eq-isfahan-deep-2', magnitude: 5.2, depthKm: 45, occurredAt: T0 - 120_000, place: 'Isfahan', location: { latitude: 32.65, longitude: 51.68 } },
            ],
          }),
          'seed-meta:seismology:earthquakes': hit({ fetchedAt: T0 - 60_000 }),
        }),
        sensorDeps: { adapters: { orbital: quietOrbitalAdapter } },
      },
    );
    expect(bombMagDeepQuakeIgnored.verdictTrace.claimCategory).toBe('kinetic_strike');
    expect(bombMagDeepQuakeIgnored.physicalState).toBe('sensors-blind');
    const bombSeismicObs = bombMagDeepQuakeIgnored.observations.find((o) => o.modality === 'seismic');
    expect(bombSeismicObs?.state).toBe('blind');
    expect(bombSeismicObs?.reasonCode).toBe('seismic_below_detection_threshold');

    // - Slash runway identifiers & "out of service" closures + restrictedIcaos never corroborate any category
    expect(detectExplicitAirspaceClosureClaim('Runway 04L/22R closed at JFK airport', 'airspace_closure')).toBe(true);
    expect(detectExplicitAirspaceClosureClaim('Runway 27 out of service at JFK airport', 'airspace_closure')).toBe(true);

    const slashRunwayStormDelayBlind = await runVerifyClaimPhysical(
      { claim: 'Runway 04L/22R closed at JFK airport', lat: 40.6413, lon: -73.7781, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'aviation:delays:faa:v1': hit({
            alerts: [
              { id: 'jfk-wx', iata: 'JFK', severity: 'FLIGHT_DELAY_SEVERITY_SEVERE', reason: 'Weather / Thunderstorms' },
            ],
          }),
          'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
          'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
        }),
        sensorDeps: {
          loadNotams: async () => ({
            data: { closedIcaos: [], restrictedIcaos: ['KJFK'], reasons: { KJFK: 'TFR restriction' }, coveredIcaos: ['KJFK'] },
            unavailable: false,
          }),
        },
      },
    );
    expect(slashRunwayStormDelayBlind.physicalState).toBe('sensors-blind');
    expect(slashRunwayStormDelayBlind.observations[0]?.reasonCode).toBe('aviation_nonsevere_disruption_observed');

    const kineticNearRestrictedAirportIgnored = await runVerifyClaimPhysical(
      { claim: 'Missile strike near JFK airport', lat: 40.6413, lon: -73.7781, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [], pagination: { totalCount: 0 } }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000, sourceState: 'ok' }),
          'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
          'seismology:earthquakes:v1': hit({ earthquakes: [] }),
          'seed-meta:seismology:earthquakes': hit({ fetchedAt: T0 - 60_000 }),
          'aviation:delays:faa:v1': hit({ alerts: [] }),
          'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
          'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
        }),
        sensorDeps: {
          adapters: { orbital: quietOrbitalAdapter },
          loadNotams: async () => ({
            data: { closedIcaos: [], restrictedIcaos: ['KJFK'], reasons: { KJFK: 'VIP TFR' }, coveredIcaos: ['KJFK'] },
            unavailable: false,
          }),
        },
      },
    );
    expect(kineticNearRestrictedAirportIgnored.physicalState).toBe('sensors-blind');
    const kineticAviObs = kineticNearRestrictedAirportIgnored.observations.find((o) => o.modality === 'aviation');
    expect(kineticAviObs?.state).toBe('blind');
    expect(kineticAviObs?.reasonCode).toBe('aviation_nonsevere_disruption_observed');

    // - Electric / unattributed outages fail closed as power-grid unmonitored even under nationwide BGP outage
    expect(detectPowerGridClaim('Electric outage across Iran leaves millions without power')).toBe(true);
    expect(detectPowerGridClaim('Mains supply failure in Tehran')).toBe(true);
    expect(detectPowerGridClaim('Outage across Iran')).toBe(true);
    expect(detectPowerGridClaim('Telecom blackout reported in Tehran')).toBe(false);

    const electricOutageBlind = await runVerifyClaimPhysical(
      { claim: 'Electric outage across Iran leaves millions without power', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'infra:outages:v1': hit({
            fetchedAt: T0 - 60_000,
            outages: [
              { id: 'ir-net', title: 'Iran internet outage', country: 'IR', outageType: 'NATIONWIDE', severity: 'OUTAGE_SEVERITY_TOTAL', detectedAt: T0 - 120_000 },
            ],
          }),
          'seed-meta:infra:outages': hit({ fetchedAt: T0 - 60_000 }),
        }),
      },
    );
    expect(electricOutageBlind.physicalState).toBe('sensors-blind');
    expect(electricOutageBlind.observations[0]?.reasonCode).toBe('outage_power_grid_not_monitored');

    // - Thermal escalation cluster reliability floor & authoritative fresh FIRMS precedence
    const lowConfLowFrpClusterQuiet = await runVerifyClaimPhysical(
      { claim: 'Refinery fire near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({
            fetchedAt: T0 - 60_000,
            fireDetections: [
              { id: 'low-firms-1', location: { latitude: 35.69, longitude: 51.39 }, frp: 4, confidence: 'FIRE_CONFIDENCE_LOW', detectedAt: T0 - 120_000, emergency: true },
            ],
            pagination: { totalCount: 1 },
          }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000, sourceState: 'ok' }),
          'thermal:escalation:v1': hit({
            fetchedAt: T0 - 60_000,
            dataAvailable: true,
            clusters: [
              {
                id: 'esc-low-1',
                status: 'STATUS_SPIKE',
                confidence: 'THERMAL_CONFIDENCE_LOW',
                maxFrp: 4,
                totalFrp: 24,
                centroid: { latitude: 35.69, longitude: 51.39 },
                firstDetectedAt: new Date(T0 - 600_000).toISOString(),
                lastDetectedAt: new Date(T0 - 120_000).toISOString(),
                zScore: 5.5,
              },
            ],
          }),
        }),
        sensorDeps: { adapters: { orbital: quietOrbitalAdapter } },
      },
    );
    expect(lowConfLowFrpClusterQuiet.physicalState).toBe('observed-quiet');

    const highFrpLowConfFirmsAuthoritativeQuiet = await runVerifyClaimPhysical(
      { claim: 'Refinery fire near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({
            fetchedAt: T0 - 60_000,
            fireDetections: [
              { id: 'low-firms-40', location: { latitude: 35.69, longitude: 51.39 }, frp: 40, confidence: 'FIRE_CONFIDENCE_LOW', detectedAt: T0 - 120_000, emergency: true },
            ],
            pagination: { totalCount: 1 },
          }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000, sourceState: 'ok' }),
          'thermal:escalation:v1': hit({
            fetchedAt: T0 - 60_000,
            dataAvailable: true,
            clusters: [
              {
                id: 'esc-lowconf-authoritative',
                status: 'STATUS_SPIKE',
                confidence: 'THERMAL_CONFIDENCE_HIGH',
                maxFrp: 40,
                totalFrp: 240,
                centroid: { latitude: 35.69, longitude: 51.39 },
                firstDetectedAt: new Date(T0 - 600_000).toISOString(),
                lastDetectedAt: new Date(T0 - 120_000).toISOString(),
                zScore: 5.5,
              },
            ],
          }),
        }),
        sensorDeps: { adapters: { orbital: quietOrbitalAdapter } },
      },
    );
    expect(highFrpLowConfFirmsAuthoritativeQuiet.physicalState).toBe('observed-quiet');

    const staleFirmsLowClusterRejected = await runVerifyClaimPhysical(
      { claim: 'Refinery fire near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({
            fetchedAt: T0 - 7 * 3_600_000,
            fireDetections: [],
            pagination: { totalCount: 0 },
          }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 7 * 3_600_000 }),
          'thermal:escalation:v1': hit({
            fetchedAt: T0 - 60_000,
            dataAvailable: true,
            clusters: [
              {
                id: 'esc-low-stale-1',
                status: 'STATUS_SPIKE',
                confidence: 'THERMAL_CONFIDENCE_LOW',
                maxFrp: 4,
                totalFrp: 24,
                centroid: { latitude: 35.69, longitude: 51.39 },
                firstDetectedAt: new Date(T0 - 600_000).toISOString(),
                lastDetectedAt: new Date(T0 - 120_000).toISOString(),
                zScore: 5.5,
              },
            ],
          }),
        }),
        sensorDeps: { adapters: { orbital: quietOrbitalAdapter } },
      },
    );
    expect(staleFirmsLowClusterRejected.physicalState).toBe('unavailable');
    expect(staleFirmsLowClusterRejected.degraded).toBe(true);
    const lowClusterThermalObs = staleFirmsLowClusterRejected.observations.find((o) => o.modality === 'thermal');
    expect(lowClusterThermalObs?.state).toBe('unavailable');
    expect(lowClusterThermalObs?.reasonCode).toBe('thermal_feed_stale');

    const staleFirmsSub30ClusterRejected = await runVerifyClaimPhysical(
      { claim: 'Refinery fire near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({
            fetchedAt: T0 - 7 * 3_600_000,
            fireDetections: [],
            pagination: { totalCount: 0 },
          }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 7 * 3_600_000 }),
          'thermal:escalation:v1': hit({
            fetchedAt: T0 - 60_000,
            dataAvailable: true,
            clusters: [
              {
                id: 'esc-med-lowfrp',
                status: 'STATUS_SPIKE',
                confidence: 'THERMAL_CONFIDENCE_MEDIUM',
                maxFrp: 12,
                totalFrp: 60,
                centroid: { latitude: 35.69, longitude: 51.39 },
                firstDetectedAt: new Date(T0 - 600_000).toISOString(),
                lastDetectedAt: new Date(T0 - 120_000).toISOString(),
                zScore: 5.5,
              },
            ],
          }),
        }),
        sensorDeps: { adapters: { orbital: quietOrbitalAdapter } },
      },
    );
    expect(staleFirmsSub30ClusterRejected.physicalState).toBe('unavailable');
    expect(staleFirmsSub30ClusterRejected.degraded).toBe(true);
    const sub30ThermalObs = staleFirmsSub30ClusterRejected.observations.find((o) => o.modality === 'thermal');
    expect(sub30ThermalObs?.state).toBe('unavailable');
    expect(sub30ThermalObs?.reasonCode).toBe('thermal_feed_stale');

    // 13. Sixth review round invariant:
    // - Kinetic strikes/bombings near airports classify as kinetic_strike so routine severe weather delays never mint sensor-corroborated
    const bombingWithCancelledFlights = await runVerifyClaimPhysical(
      { claim: 'Bombing at JFK airport left flights cancelled', lat: 40.6413, lon: -73.7781, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [], pagination: { totalCount: 0 } }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000, sourceState: 'ok' }),
          'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
          'seismology:earthquakes:v1': hit({ earthquakes: [] }),
          'seed-meta:seismology:earthquakes': hit({ fetchedAt: T0 - 60_000 }),
          'aviation:delays:faa:v1': hit({
            alerts: [
              { id: 'jfk-wx-severe', iata: 'JFK', severity: 'FLIGHT_DELAY_SEVERITY_SEVERE', reason: 'Weather / Thunderstorms' },
            ],
          }),
          'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
          'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
        }),
        sensorDeps: {
          adapters: { orbital: quietOrbitalAdapter },
          loadNotams: async () => ({
            data: { closedIcaos: [], restrictedIcaos: [], reasons: {}, coveredIcaos: ['KJFK'] },
            unavailable: false,
          }),
        },
      },
    );
    expect(bombingWithCancelledFlights.verdictTrace.claimCategory).toBe('kinetic_strike');
    expect(bombingWithCancelledFlights.physicalState).toBe('sensors-blind');
    const bombingAviObs = bombingWithCancelledFlights.observations.find((o) => o.modality === 'aviation');
    expect(bombingAviObs?.state).toBe('blind');
    expect(bombingAviObs?.reasonCode).toBe('aviation_nonsevere_disruption_observed');

    // 14. Seventh review round invariant:
    // - Kinetic claims mentioning internet down/outage keep kinetic_strike modality set and cannot corroborate off BGP outage alone
    const kineticWithInternetOutage = await runVerifyClaimPhysical(
      { claim: 'Explosions in Tehran, internet down in Iran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [], pagination: { totalCount: 0 } }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000, sourceState: 'ok' }),
          'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
          'seismology:earthquakes:v1': hit({ earthquakes: [] }),
          'seed-meta:seismology:earthquakes': hit({ fetchedAt: T0 - 60_000 }),
          'infra:outages:v1': hit({
            fetchedAt: T0 - 60_000,
            outages: [
              { id: 'ir-net-kinetic', title: 'Iran nationwide outage', country: 'IR', outageType: 'NATIONWIDE', severity: 'OUTAGE_SEVERITY_TOTAL', detectedAt: T0 - 120_000 },
            ],
          }),
          'seed-meta:infra:outages': hit({ fetchedAt: T0 - 60_000 }),
        }),
        sensorDeps: { adapters: { orbital: quietOrbitalAdapter } },
      },
    );
    expect(kineticWithInternetOutage.verdictTrace.claimCategory).toBe('kinetic_strike');
    expect(kineticWithInternetOutage.physicalState).toBe('sensors-blind');
    expect(kineticWithInternetOutage.observations.some((o) => o.modality === 'outage')).toBe(false);
    expect(kineticWithInternetOutage.observations.some((o) => o.modality === 'thermal')).toBe(true);

    // 15. Eighth review round invariant:
    // - Intransitive "strikes" on fire/weather claims cannot route fires into kinetic_strike where unrelated seismic/aviation corroborates
    const fireStrikesQuietNotSeismic = await runVerifyClaimPhysical(
      { claim: 'Blaze strikes warehouse district near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [], pagination: { totalCount: 0 } }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000, sourceState: 'ok' }),
          'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
          'seismology:earthquakes:v1': hit({
            earthquakes: [
              { id: 'eq-tehran-shallow', magnitude: 5.1, depthKm: 5, occurredAt: T0 - 120_000, place: 'Tehran', location: { latitude: 35.69, longitude: 51.39 } },
            ],
          }),
          'seed-meta:seismology:earthquakes': hit({ fetchedAt: T0 - 60_000 }),
        }),
        sensorDeps: { adapters: { orbital: quietOrbitalAdapter } },
      },
    );
    expect(fireStrikesQuietNotSeismic.verdictTrace.claimCategory).toBe('fire_industrial');
    expect(fireStrikesQuietNotSeismic.physicalState).toBe('observed-quiet');
    expect(fireStrikesQuietNotSeismic.observations.some((o) => o.modality === 'seismic')).toBe(false);

    const fireStrikesNearJfkNotAviation = await runVerifyClaimPhysical(
      { claim: 'Blaze strikes warehouse district near JFK', lat: 40.6413, lon: -73.7781, claimedAtMs: T0, mediaUrls: [] },
      {
        nowMs: T0,
        readCache: makeCacheReader({
          'wildfire:fires-bootstrap:v1': hit({ fetchedAt: T0 - 60_000, fireDetections: [], pagination: { totalCount: 0 } }),
          'seed-meta:wildfire:fires-bootstrap': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:wildfire:fires': hit({ fetchedAt: T0 - 60_000, sourceState: 'ok' }),
          'thermal:escalation:v1': hit({ fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true }),
          'aviation:delays:faa:v1': hit({ alerts: [] }),
          'aviation:delays:intl:v3': hit({ alerts: [], coverage: [] }),
          'seed-meta:aviation:notam': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:faa': hit({ fetchedAt: T0 - 60_000 }),
          'seed-meta:aviation:intl': hit({ fetchedAt: T0 - 60_000 }),
        }),
        sensorDeps: {
          adapters: { orbital: quietOrbitalAdapter },
          loadNotams: async () => ({
            data: { closedIcaos: ['KJFK'], restrictedIcaos: [], reasons: { KJFK: 'Closed runway' }, coveredIcaos: ['KJFK'] },
            unavailable: false,
          }),
        },
      },
    );
    expect(fireStrikesNearJfkNotAviation.verdictTrace.claimCategory).toBe('fire_industrial');
    expect(fireStrikesNearJfkNotAviation.physicalState).toBe('sensors-blind');
    expect(fireStrikesNearJfkNotAviation.observations.some((o) => o.modality === 'aviation')).toBe(false);
  });
});

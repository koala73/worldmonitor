import { bindIncidentAccess } from '../server/_shared/incident-access';
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  IncidentTracker,
  type IncidentClass,
  type IncidentConfidence,
  type IncidentLocation,
  type IncidentRecord,
  type IncidentSeverity,
  type IncidentTombstone,
  type LifecycleState,
  type LocationPrecision,
  type RawIncidentReport,
  type SourceAuthority,
  asIncidentId,
  asPublisherFamilyId,
  asReportId,
} from '../server/worldmonitor/incidents/index.ts';
import {
  EU27_COUNTRY_CODES,
  isRecordRevoked,
  parseBoundingBox,
  parseListIncidentsFilter,
  parseRadiusFilter,
  type AccessScope,
} from '../server/worldmonitor/incidents/v1/filters.ts';
import {
  SNAPSHOT_CURSOR_TTL_MS,
  SYNC_CHECKPOINT_TTL_MS,
  decodeOpaqueToken,
  encodeOpaqueToken,
} from '../server/worldmonitor/incidents/v1/cursors.ts';
import {
  EXPECTED_INCIDENT_SOURCES,
  buildCoverageBreakdown,
  evaluateSourceHealth,
  expectedSourcesForCountry,
  type ExpectedIncidentSource,
  type SourceCheckpointObservation,
} from '../server/worldmonitor/incidents/v1/coverage.ts';
import { EU_PUBLIC_SAFETY_SOURCES } from '../shared/eu-public-safety-sources.ts';
import {
  RedisIncidentDataSource,
  resetIncidentDataSource,
  resetIncidentSnapshotMemoForTests,
  setIncidentDataSource,
  type IncidentDataSource,
  type IncidentStoreSnapshot,
} from '../server/worldmonitor/incidents/v1/store.ts';
import { executeListIncidents } from '../server/worldmonitor/incidents/v1/list-incidents.ts';
import { executeListIncidentChanges } from '../server/worldmonitor/incidents/v1/list-incident-changes.ts';
import { executeGetIncidentCoverage } from '../server/worldmonitor/incidents/v1/get-incident-coverage.ts';
import { incidentsHandler } from '../server/worldmonitor/incidents/v1/handler.ts';
import { createDomainGateway, serverOptions } from '../server/gateway.ts';
import { IncidentsServiceClient } from '../src/services/incidents/index.ts';
import { PREMIUM_RPC_PATHS } from '../src/shared/premium-paths.ts';
import {
  ValidationError,
  createIncidentsServiceRoutes,
  type FilteredOutSummary,
  type Incident,
  type ServerContext,
} from '../src/generated/server/worldmonitor/incidents/v1/service_server.ts';
import { createRedisFetch } from './helpers/fake-upstash-redis.mts';

const BASE_NOW = Date.UTC(2026, 5, 15, 12, 0, 0);
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const PRO_SCOPE: AccessScope = {
  tier: 1,
  commercialRedistributionAllowed: false,
  principalScope: 'key-pro-a',
};

const RESTRICTED_SCOPE: AccessScope = {
  tier: 2,
  commercialRedistributionAllowed: true,
  principalScope: 'key-biz-a',
};

const EMPTY_FILTERED_OUT: FilteredOutSummary = {
  restrictedRights: 0,
  revoked: 0,
  unknownLocation: 0,
  approximateLocation: 0,
};

function makeContext(headers: Record<string, string> = {}): ServerContext {
  const req = new Request('https://api.worldmonitor.app/api/incidents/v1/list-incidents', {
    method: 'GET',
    headers: {
      'x-wm-plan-tier': 'pro',
      'x-wm-api-key-hash': 'key-pro-a',
      ...headers,
    },
  });
  return {
    request: req,
    pathParams: {},
    headers: {},
  };
}

interface IncidentBuilderOpts {
  id: string;
  revision?: number;
  title?: string;
  summary?: string;
  incidentClass?: IncidentClass;
  severity?: IncidentSeverity;
  confidence?: IncidentConfidence;
  lifecycle?: LifecycleState;
  occurredAt?: number;
  updatedAt?: number;
  firstSeenAt?: number;
  country?: string;
  lat?: number | null;
  lon?: number | null;
  precision?: LocationPrecision;
  placeName?: string;
  sources?: Array<{
    url: string;
    source: string;
    authority?: SourceAuthority;
    isLowConfidenceSignal?: boolean;
  }>;
  tombstone?: IncidentTombstone;
}

function buildLocation(opts: IncidentBuilderOpts): IncidentLocation {
  const countryCode = opts.country ?? 'DE';
  const label = opts.placeName ?? 'Berlin Hauptbahnhof';
  const precision = opts.precision ?? (opts.lat === null || opts.lon === null ? 'unknown' : 'point');
  const lat = opts.lat ?? 52.52;
  const lon = opts.lon ?? 13.405;

  if (precision === 'unknown') {
    return {
      precision: 'unknown',
      label,
      countryCode,
      provenance: 'missing',
      approximate: true,
      redactedPersonalAddress: false,
      eligibleForPreciseMapQuery: false,
    };
  }
  if (precision === 'region') {
    return {
      precision: 'region',
      label,
      coordinates: { latitude: lat, longitude: lon },
      uncertaintyRadiusKm: 25,
      countryCode,
      adminCodes: { countryCode, admin1: 'Berlin' },
      provenance: 'gazetteer_disambiguated',
      approximate: true,
      redactedPersonalAddress: false,
      eligibleForPreciseMapQuery: false,
    };
  }
  if (precision === 'locality') {
    return {
      precision: 'locality',
      label,
      coordinates: { latitude: lat, longitude: lon },
      uncertaintyRadiusKm: 5,
      countryCode,
      adminCodes: { countryCode, admin2: 'Berlin' },
      provenance: 'provider_geometry',
      approximate: true,
      redactedPersonalAddress: false,
      eligibleForPreciseMapQuery: true,
    };
  }
  return {
    precision: 'point',
    label,
    coordinates: { latitude: lat, longitude: lon },
    uncertaintyRadiusKm: 0.2,
    countryCode,
    adminCodes: { countryCode, admin2: 'Berlin' },
    provenance: 'provider_geometry',
    approximate: false,
    redactedPersonalAddress: false,
    eligibleForPreciseMapQuery: true,
  };
}

function makeIncident(opts: IncidentBuilderOpts): IncidentRecord {
  const occurredAt = opts.occurredAt ?? BASE_NOW - 2 * HOUR_MS;
  const updatedAt = opts.updatedAt ?? occurredAt + 10 * 60 * 1000;
  const firstSeenAt = opts.firstSeenAt ?? occurredAt;
  const rawSources = opts.sources ?? [
    {
      url: `https://official.example.eu/alerts/${opts.id}`,
      source: 'EU Civil Protection',
      authority: 'official' as const,
    },
  ];
  const sources = rawSources.map((s, idx) => ({
    reportId: asReportId(`rep-${opts.id}-${idx}`),
    source: s.source,
    publisherFamily: asPublisherFamilyId(`pub-${idx}`),
    authority: s.authority ?? 'official',
    language: 'en',
    originalTitle: opts.title ?? `Incident ${opts.id}`,
    originalUrl: s.url,
    publishedAt: occurredAt,
    ingestedAt: firstSeenAt,
    reportKind: 'incident_report' as const,
    isLowConfidenceSignal: s.isLowConfidenceSignal ?? false,
  }));

  const families = sources.map((s) => s.publisherFamily);
  const hasOfficialConfirmation = sources.some((s) => s.authority === 'official');
  const hasLowConfidenceOnly = sources.every((s) => s.isLowConfidenceSignal);

  return {
    id: asIncidentId(opts.id),
    revision: opts.revision ?? 1,
    title: opts.title ?? `Public safety incident ${opts.id}`,
    summary: opts.summary ?? `Verified report for ${opts.id}.`,
    originalLanguage: 'en',
    translations: [],
    incidentClass: opts.incidentClass ?? 'transport_disruption',
    severity: opts.severity ?? 'high',
    confidence: opts.confidence ?? 'confirmed',
    corroboration: {
      independentFamilyCount: families.length,
      totalReportCount: sources.length,
      families,
      hasOfficialConfirmation,
      hasLowConfidenceOnly,
    },
    impact: {
      evacuation: 'none',
      disruptedServices: ['rail'],
      closureArea: 'corridor',
      durationMinutes: 60,
      affectedPopulation: 'unknown',
      casualties: {
        fatalities: 'unknown',
        injuries: 'unknown',
      },
    },
    location: buildLocation(opts),
    lifecycle: opts.lifecycle ?? 'developing',
    timestamps: {
      occurredAt,
      firstSeenAt,
      updatedAt,
      resolvedAt: opts.lifecycle === 'resolved' ? updatedAt : null,
      withdrawnAt: opts.lifecycle === 'withdrawn' ? updatedAt : null,
      expiresAt: null,
    },
    sources,
    history: [
      {
        revision: opts.revision ?? 1,
        recordedAt: updatedAt,
        changeKind: opts.lifecycle === 'withdrawn' ? 'withdrawn' : 'created',
        summary: 'Initial revision',
        reportIds: sources.map((s) => s.reportId),
      },
    ],
    tombstone: opts.tombstone,
  };
}

function makeHealthyObservations(
  countries: string[],
  nowMs: number = BASE_NOW,
): Map<string, SourceCheckpointObservation> {
  const map = new Map<string, SourceCheckpointObservation>();
  for (const country of countries) {
    for (const src of expectedSourcesForCountry(country, EXPECTED_INCIDENT_SOURCES)) {
      map.set(src.sourceId, {
        sourceId: src.sourceId,
        lastCheckAt: nowMs - 5 * 60 * 1000,
        lastSuccessAt: nowMs - 5 * 60 * 1000,
        lastFeedPublishedAt: nowMs - 10 * 60_000,
        lastUsableContentAt: nowMs - 15 * 60 * 1000,
        consecutiveFailures: 0,
        lastErrorCode: null,
        missingIntervals: [],
      });
    }
  }
  return map;
}

function makeDataSource(snapshot: IncidentStoreSnapshot): IncidentDataSource {
  return {
    async loadSnapshot(): Promise<IncidentStoreSnapshot> {
      return snapshot;
    },
  };
}

afterEach(() => {
  resetIncidentDataSource();
  resetIncidentSnapshotMemoForTests();
});

describe('Incidents RPC — filters, geography, deduplication, and confidence', () => {
  it('withholds seeded incidents if any source no longer has a redistribution grant', async (t) => {
    const env = process.env;
    process.env = { ...env, UPSTASH_REDIS_REST_URL: 'https://redis.invalid', UPSTASH_REDIS_REST_TOKEN: 'fixture', LOCAL_API_MODE: '' };
    t.after(() => { process.env = env; });
    const removed = { source: 'Removed publisher', url: 'https://removed.example/story' };
    // Simulate a scheduled official source disappearing from the rights registry.
    const official = EXPECTED_INCIDENT_SOURCES.find(spec => spec.sourceId === 'CERT-FR')!;
    const originalId = official.sourceId;
    Object.assign(official, { sourceId: removed.source });
    t.after(() => { Object.assign(official, { sourceId: originalId }); });
    const contentBySource = {
      [removed.source]: { publishedAt: BASE_NOW, url: removed.url },
      'EU Civil Protection': { publishedAt: BASE_NOW, url: 'https://example.org/allowed' },
    };
    const incidents = [
      makeIncident({ id: 'allowed' }),
      makeIncident({ id: 'removed', sources: [removed] }),
      makeIncident({ id: 'mixed', sources: [{ source: 'CERT-FR', url: 'https://www.cert.ssi.gouv.fr/story' }, removed] }),
      makeIncident({ id: 'unattributed', sources: [] }),
    ];
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const commands: string[][] = JSON.parse(String(init.body));
      return Response.json(commands.map(([command, ...keys]) => {
        if (command === 'SMEMBERS') return { result: [] };
        if (command === 'MGET') return { result: keys.map(() => JSON.stringify({ lastSuccessAt: BASE_NOW })) };
        return { result: JSON.stringify({ version: 1, incidents, contentBySource }) };
      }));
    });
    const snapshot = await new RedisIncidentDataSource().loadSnapshot(BASE_NOW);
    assert.equal(snapshot.storeUnavailable, false);
    assert.deepEqual(snapshot.records.map(record => record.id), ['allowed']);
    assert.equal(snapshot.sourceObservations.get('EU Civil Protection')?.lastUsableContentAt, BASE_NOW);
    const health = evaluateSourceHealth(official, snapshot.sourceObservations.get(removed.source), BASE_NOW);
    assert.equal(health.lastUsableContentAt, 0);
    assert.equal(health.state, 'failed');
  });

  it('enforces EU-27 membership vs European non-members (CH, NO, GB) and country intersections', async () => {
    const dataSource = makeDataSource({
      records: [
        makeIncident({ id: 'inc-de', country: 'DE', lat: 52.52, lon: 13.405 }),
        makeIncident({ id: 'inc-fr', country: 'FR', lat: 48.8566, lon: 2.3522 }),
        makeIncident({ id: 'inc-ch', country: 'CH', lat: 47.3769, lon: 8.5417 }),
        makeIncident({ id: 'inc-no', country: 'NO', lat: 59.9139, lon: 10.7522 }),
        makeIncident({ id: 'inc-gb', country: 'GB', lat: 51.5072, lon: -0.1276 }),
      ],
      revokedUrls: new Set(),
      restrictedIncidentIds: new Set(),
      sourceObservations: makeHealthyObservations(['DE', 'FR']),
      retentionDays: 30,
      unavailableIntervals: [],
      storeUnavailable: false,
    });

    assert.equal(EU27_COUNTRY_CODES.length, 27);
    assert.ok(!EU27_COUNTRY_CODES.includes('CH'));
    assert.ok(!EU27_COUNTRY_CODES.includes('NO'));
    assert.ok(!EU27_COUNTRY_CODES.includes('GB'));

    const euRes = await executeListIncidents(
      { euOnly: true, from: BASE_NOW - DAY_MS, to: BASE_NOW },
      { nowMs: BASE_NOW, accessScope: PRO_SCOPE, dataSource },
    );
    assert.deepEqual(euRes.incidents.map((i) => i.id).sort(), ['inc-de', 'inc-fr']);

    const intersected = await executeListIncidents(
      { euOnly: true, countries: ['DE', 'CH', 'GB'], from: BASE_NOW - DAY_MS, to: BASE_NOW },
      { nowMs: BASE_NOW, accessScope: PRO_SCOPE, dataSource },
    );
    assert.deepEqual(intersected.incidents.map((i) => i.id), ['inc-de']);

    const emptyIntersection = await executeListIncidents(
      { euOnly: true, countries: ['CH', 'NO', 'GB'], from: BASE_NOW - DAY_MS, to: BASE_NOW },
      { nowMs: BASE_NOW, accessScope: PRO_SCOPE, dataSource },
    );
    assert.equal(emptyIntersection.incidents.length, 0);
    assert.equal(emptyIntersection.totalMatched, 0);

    const nonEuExplicit = await executeListIncidents(
      { euOnly: false, countries: ['CH', 'NO', 'GB'], from: BASE_NOW - DAY_MS, to: BASE_NOW },
      { nowMs: BASE_NOW, accessScope: PRO_SCOPE, dataSource },
    );
    assert.deepEqual(nonEuExplicit.incidents.map((i) => i.id).sort(), ['inc-ch', 'inc-gb', 'inc-no']);
  });

  it('validates bbox and radius inclusive boundaries and rejects invalid geometry', async () => {
    const dataSource = makeDataSource({
      records: [
        makeIncident({ id: 'inc-inside', country: 'DE', lat: 52.52, lon: 13.405 }),
        makeIncident({ id: 'inc-edge', country: 'DE', lat: 52.0, lon: 13.0 }),
        makeIncident({ id: 'inc-outside', country: 'DE', lat: 53.55, lon: 9.99 }),
      ],
      revokedUrls: new Set(),
      restrictedIncidentIds: new Set(),
      sourceObservations: makeHealthyObservations(['DE']),
      retentionDays: 30,
      unavailableIntervals: [],
      storeUnavailable: false,
    });

    const bboxRes = await executeListIncidents(
      { bbox: '13.0,52.0,14.0,53.0', from: BASE_NOW - DAY_MS, to: BASE_NOW },
      { nowMs: BASE_NOW, accessScope: PRO_SCOPE, dataSource },
    );
    assert.deepEqual(bboxRes.incidents.map((i) => i.id).sort(), ['inc-edge', 'inc-inside']);

    const radiusRes = await executeListIncidents(
      { lat: 52.52, lon: 13.405, radiusKm: 5, from: BASE_NOW - DAY_MS, to: BASE_NOW },
      { nowMs: BASE_NOW, accessScope: PRO_SCOPE, dataSource },
    );
    assert.deepEqual(radiusRes.incidents.map((i) => i.id), ['inc-inside']);

    assert.throws(() => parseBoundingBox('14.0,52.0,13.0,53.0'), ValidationError);
    assert.throws(() => parseBoundingBox('13.0,53.0,14.0,52.0'), ValidationError);
    assert.throws(() => parseBoundingBox('-181,0,10,10'), ValidationError);
    assert.throws(() => parseBoundingBox('bad-bbox'), ValidationError);

    assert.throws(() => parseRadiusFilter(52.52, 13.405, 0), ValidationError);
    assert.throws(() => parseRadiusFilter(52.52, 13.405, -10), ValidationError);
    assert.throws(() => parseRadiusFilter(52.52, 13.405, 6000), ValidationError);
    assert.throws(() => parseRadiusFilter(52.52, undefined, 10), ValidationError);
    assert.throws(() => parseRadiusFilter(95, 13.405, 10), ValidationError);
  });

  it('enforces UTC time boundaries, bounded windows, and distinct occurred_at vs updated_at', async () => {
    const startUtc = Date.UTC(2026, 5, 14, 0, 0, 0);
    const endUtc = Date.UTC(2026, 5, 14, 23, 59, 59, 999);
    const dataSource = makeDataSource({
      records: [
        makeIncident({ id: 'inc-start-edge', occurredAt: startUtc, updatedAt: endUtc + HOUR_MS }),
        makeIncident({ id: 'inc-end-edge', occurredAt: endUtc, updatedAt: endUtc }),
        makeIncident({ id: 'inc-before', occurredAt: startUtc - 1, updatedAt: startUtc + HOUR_MS }),
      ],
      revokedUrls: new Set(),
      restrictedIncidentIds: new Set(),
      sourceObservations: makeHealthyObservations(['DE']),
      retentionDays: 30,
      unavailableIntervals: [],
      storeUnavailable: false,
    });

    const byOccurred = await executeListIncidents(
      { from: startUtc, to: endUtc, timeField: 'occurred_at' },
      { nowMs: BASE_NOW, accessScope: PRO_SCOPE, dataSource },
    );
    assert.deepEqual(byOccurred.incidents.map((i) => i.id).sort(), ['inc-end-edge', 'inc-start-edge']);

    const byUpdated = await executeListIncidents(
      { from: startUtc, to: endUtc, timeField: 'updated_at' },
      { nowMs: BASE_NOW, accessScope: PRO_SCOPE, dataSource },
    );
    assert.deepEqual(byUpdated.incidents.map((i) => i.id).sort(), ['inc-before', 'inc-end-edge']);

    const startItem = byOccurred.incidents.find((i) => i.id === 'inc-start-edge');
    assert.ok(startItem);
    assert.equal(startItem.timestamps?.occurredAt, startUtc);
    assert.equal(startItem.timestamps?.updatedAt, endUtc + HOUR_MS);
    assert.notEqual(startItem.timestamps?.occurredAt, startItem.timestamps?.updatedAt);

    assert.throws(
      () => parseListIncidentsFilter({ from: BASE_NOW - 35 * DAY_MS, to: BASE_NOW }, BASE_NOW),
      ValidationError,
    );
    assert.throws(
      () => parseListIncidentsFilter({ from: BASE_NOW, to: BASE_NOW - HOUR_MS }, BASE_NOW),
      ValidationError,
    );
  });

  it('controls approximate and unknown-location visibility cleanly', async () => {
    const dataSource = makeDataSource({
      records: [
        makeIncident({ id: 'inc-point', precision: 'point', lat: 52.52, lon: 13.405 }),
        makeIncident({ id: 'inc-region', precision: 'region', lat: 52.5, lon: 13.4 }),
        makeIncident({ id: 'inc-unknown', precision: 'unknown', lat: null, lon: null }),
      ],
      revokedUrls: new Set(),
      restrictedIncidentIds: new Set(),
      sourceObservations: makeHealthyObservations(['DE']),
      retentionDays: 30,
      unavailableIntervals: [],
      storeUnavailable: false,
    });

    const defaultRes = await executeListIncidents(
      { from: BASE_NOW - DAY_MS, to: BASE_NOW },
      { nowMs: BASE_NOW, accessScope: PRO_SCOPE, dataSource },
    );
    assert.deepEqual(defaultRes.incidents.map((i) => i.id).sort(), ['inc-point', 'inc-region']);

    const spatialExactOnly = await executeListIncidents(
      { bbox: '13.0,52.0,14.0,53.0', includeApproximate: false, from: BASE_NOW - DAY_MS, to: BASE_NOW },
      { nowMs: BASE_NOW, accessScope: PRO_SCOPE, dataSource },
    );
    assert.deepEqual(spatialExactOnly.incidents.map((i) => i.id), ['inc-point']);

    const spatialWithApprox = await executeListIncidents(
      { bbox: '13.0,52.0,14.0,53.0', includeApproximate: true, from: BASE_NOW - DAY_MS, to: BASE_NOW },
      { nowMs: BASE_NOW, accessScope: PRO_SCOPE, dataSource },
    );
    assert.deepEqual(spatialWithApprox.incidents.map((i) => i.id).sort(), ['inc-point', 'inc-region']);

    const withUnknown = await executeListIncidents(
      { includeUnknownLocation: true, from: BASE_NOW - DAY_MS, to: BASE_NOW },
      { nowMs: BASE_NOW, accessScope: PRO_SCOPE, dataSource },
    );
    assert.deepEqual(withUnknown.incidents.map((i) => i.id).sort(), ['inc-point', 'inc-region', 'inc-unknown']);

    const withUnknownAndBbox = await executeListIncidents(
      { includeUnknownLocation: true, includeApproximate: true, bbox: '13.0,52.0,14.0,53.0', from: BASE_NOW - DAY_MS, to: BASE_NOW },
      { nowMs: BASE_NOW, accessScope: PRO_SCOPE, dataSource },
    );
    assert.deepEqual(withUnknownAndBbox.incidents.map((i) => i.id).sort(), ['inc-point', 'inc-region']);
  });

  it('deduplicates multi-report incidents via IncidentTracker and never promotes unverified signals to confirmed', async () => {
    const tracker = new IncidentTracker();
    const reportA: RawIncidentReport = {
      reportId: 'rep-1',
      source: 'Deutsche Bahn Official Alerts',
      authority: 'official',
      language: 'en',
      title: 'Major rail disruption at Berlin Hauptbahnhof after signal fire',
      summary: 'All regional and ICE trains suspended at Berlin Hauptbahnhof.',
      url: 'https://bahn.example.de/alert/1',
      publishedAt: BASE_NOW - HOUR_MS,
      occurredAt: BASE_NOW - HOUR_MS,
      ingestedAt: BASE_NOW - HOUR_MS,
      providerGeometry: {
        latitude: 52.525,
        longitude: 13.369,
        precision: 'point',
        countryCode: 'DE',
        label: 'Berlin Hauptbahnhof',
      },
      countryHint: 'DE',
    };
    const reportB: RawIncidentReport = {
      ...reportA,
      reportId: 'rep-2',
      source: 'dpa News Wire',
      authority: 'trusted_media',
      url: 'https://dpa.example.de/story/1',
      publishedAt: BASE_NOW - 55 * 60 * 1000,
      ingestedAt: BASE_NOW - 55 * 60 * 1000,
    };
    const unverifiedSocial: RawIncidentReport = {
      reportId: 'rep-social-1',
      source: 'Unverified Social Stream',
      authority: 'social',
      language: 'en',
      title: 'Unconfirmed rumor of power outage in Munich district',
      summary: 'Single unverified social post claiming lights out in Munich.',
      url: 'https://social.example/post/99',
      publishedAt: BASE_NOW - 30 * 60 * 1000,
      occurredAt: BASE_NOW - 30 * 60 * 1000,
      ingestedAt: BASE_NOW - 30 * 60 * 1000,
      providerGeometry: {
        latitude: 48.1351,
        longitude: 11.582,
        precision: 'point',
        countryCode: 'DE',
        label: 'Munich',
      },
      countryHint: 'DE',
    };

    tracker.ingestReport(reportA);
    tracker.ingestReport(reportB);
    tracker.ingestReport(unverifiedSocial);

    const serialized = tracker.serialize();
    const dataSource = makeDataSource({
      records: serialized.incidents,
      revokedUrls: new Set(),
      restrictedIncidentIds: new Set(),
      sourceObservations: makeHealthyObservations(['DE']),
      retentionDays: 30,
      unavailableIntervals: [],
      storeUnavailable: false,
    });

    const allRes = await executeListIncidents(
      { from: BASE_NOW - DAY_MS, to: BASE_NOW },
      { nowMs: BASE_NOW, accessScope: PRO_SCOPE, dataSource },
    );
    assert.equal(allRes.incidents.length, 2, 'duplicate rail reports collapse into one incident');

    const railIncident = allRes.incidents.find((i) => i.sources.length === 2);
    assert.ok(railIncident, 'corroborated incident cites both independent sources');
    assert.equal(railIncident.confidence, 'confirmed');

    const socialIncident = allRes.incidents.find((i) => i.sources.length === 1);
    assert.ok(socialIncident);
    assert.notEqual(socialIncident.confidence, 'confirmed', 'unverified social signal must never appear as confirmed');

    const confirmedOnly = await executeListIncidents(
      { minConfidence: 'confirmed', from: BASE_NOW - DAY_MS, to: BASE_NOW },
      { nowMs: BASE_NOW, accessScope: PRO_SCOPE, dataSource },
    );
    assert.equal(confirmedOnly.incidents.length, 1);
    assert.equal(confirmedOnly.incidents[0]?.id, railIncident.id);
  });
});

describe('Incidents RPC — pagination, resumable sync, and cursor/checkpoint invariants', () => {
  it('paginates beyond dashboard caps (235 incidents) with equal timestamps and idempotent retries', async () => {
    const sharedTime = BASE_NOW - 2 * HOUR_MS;
    const records: IncidentRecord[] = [];
    for (let i = 0; i < 235; i++) {
      const id = `inc-${String(i).padStart(4, '0')}`;
      records.push(
        makeIncident({
          id,
          occurredAt: i < 40 ? sharedTime : sharedTime - i * 1000,
          updatedAt: i < 40 ? sharedTime + 5000 : sharedTime - i * 1000 + 5000,
        }),
      );
    }

    const dataSource = makeDataSource({
      records,
      revokedUrls: new Set(),
      restrictedIncidentIds: new Set(),
      sourceObservations: makeHealthyObservations(['DE']),
      retentionDays: 30,
      unavailableIntervals: [],
      storeUnavailable: false,
    });

    const collected: Incident[] = [];
    let cursor: string | undefined;
    let pageCount = 0;
    let firstCheckpoint = '';

    do {
      const page = await executeListIncidents(
        { from: BASE_NOW - DAY_MS, to: BASE_NOW, pageSize: 50, cursor },
        { nowMs: BASE_NOW, accessScope: PRO_SCOPE, dataSource },
      );
      if (pageCount === 0) firstCheckpoint = page.syncCheckpoint;

      const retry = await executeListIncidents(
        { from: BASE_NOW - DAY_MS, to: BASE_NOW, pageSize: 50, cursor },
        { nowMs: BASE_NOW, accessScope: PRO_SCOPE, dataSource },
      );
      assert.deepEqual(
        retry.incidents.map((x) => x.id),
        page.incidents.map((x) => x.id),
      );

      collected.push(...page.incidents);
      cursor = page.hasMore ? page.nextCursor : undefined;
      pageCount++;
    } while (cursor);

    assert.equal(pageCount, 5);
    assert.equal(collected.length, 235);
    assert.equal(new Set(collected.map((i) => i.id)).size, 235, 'no duplicates across pages');
    assert.ok(firstCheckpoint.length > 0);
  });

  it('reconstructs the exact same final map after mid-pagination updates, late arrivals, moved pins, withdrawals, and restarts', async () => {
    const t0 = BASE_NOW;
    const initialRecords: IncidentRecord[] = [
      makeIncident({ id: 'inc-stay', revision: 1, lat: 52.52, lon: 13.405, occurredAt: t0 - 3 * HOUR_MS, updatedAt: t0 - 2 * HOUR_MS }),
      makeIncident({ id: 'inc-update', revision: 1, lat: 52.51, lon: 13.4, occurredAt: t0 - 2 * HOUR_MS, updatedAt: t0 - HOUR_MS }),
      makeIncident({ id: 'inc-move-out', revision: 1, lat: 52.5, lon: 13.39, occurredAt: t0 - 2 * HOUR_MS, updatedAt: t0 - HOUR_MS }),
      makeIncident({ id: 'inc-withdraw', revision: 1, lat: 52.53, lon: 13.41, occurredAt: t0 - 2 * HOUR_MS, updatedAt: t0 - HOUR_MS }),
      makeIncident({ id: 'inc-move-in', revision: 1, lat: 48.13, lon: 11.58, occurredAt: t0 - 2 * HOUR_MS, updatedAt: t0 - HOUR_MS }),
    ];

    let currentRecords = initialRecords;
    const dataSource: IncidentDataSource = {
      async loadSnapshot(nowMs: number): Promise<IncidentStoreSnapshot> {
        return {
          records: currentRecords,
          revokedUrls: new Set(),
          restrictedIncidentIds: new Set(),
          sourceObservations: makeHealthyObservations(['DE'], nowMs),
          retentionDays: 30,
          unavailableIntervals: [],
          storeUnavailable: false,
        };
      },
    };

    const bbox = '13.0,52.0,14.0,53.0';
    const baseFilter = { bbox, from: t0 - DAY_MS, to: t0 + DAY_MS };

    // Client takes page 1 (size 2) at t0.
    const page1 = await executeListIncidents(
      { ...baseFilter, pageSize: 2 },
      { nowMs: t0, accessScope: PRO_SCOPE, dataSource },
    );
    const checkpoint = page1.syncCheckpoint;
    assert.equal(page1.incidents.length, 2);
    assert.equal(page1.hasMore, true);

    // Mutate store mid-pagination at t1 = t0 + 60s.
    const t1 = t0 + 60_000;
    currentRecords = [
      initialRecords[0]!,
      makeIncident({ id: 'inc-update', revision: 2, title: 'Updated incident', lat: 52.51, lon: 13.4, occurredAt: t0 - 2 * HOUR_MS, updatedAt: t1 }),
      makeIncident({ id: 'inc-move-out', revision: 2, lat: 48.13, lon: 11.58, occurredAt: t0 - 2 * HOUR_MS, updatedAt: t1 }),
      makeIncident({ id: 'inc-withdraw', revision: 2, lifecycle: 'withdrawn', lat: 52.53, lon: 13.41, occurredAt: t0 - 2 * HOUR_MS, updatedAt: t1 }),
      makeIncident({ id: 'inc-move-in', revision: 2, lat: 52.54, lon: 13.42, occurredAt: t0 - 2 * HOUR_MS, updatedAt: t1 }),
      makeIncident({ id: 'inc-late', revision: 1, lat: 52.55, lon: 13.43, occurredAt: t0 - 4 * HOUR_MS, updatedAt: t1 }),
    ];

    const clientMap = new Map<string, Incident>();
    for (const item of page1.incidents) clientMap.set(item.id, item);

    let nextCursor: string | undefined = page1.nextCursor;
    while (nextCursor) {
      const p = await executeListIncidents(
        { ...baseFilter, pageSize: 2, cursor: nextCursor },
        { nowMs: t1, accessScope: PRO_SCOPE, dataSource },
      );
      for (const item of p.incidents) clientMap.set(item.id, item);
      nextCursor = p.hasMore ? p.nextCursor : undefined;
    }

    // Client restarts and resumes from persisted checkpoint via listIncidentChanges.
    const changesRes = await executeListIncidentChanges(
      { checkpoint, bbox, pageSize: 50 },
      { nowMs: t1, accessScope: PRO_SCOPE, dataSource },
    );

    const changeById = new Map(changesRes.changes.map((c) => [c.incidentId, c]));
    assert.equal(changeById.get('inc-update')?.changeType, 'upsert');
    assert.equal(changeById.get('inc-move-in')?.changeType, 'upsert');
    assert.equal(changeById.get('inc-late')?.changeType, 'upsert');
    assert.equal(changeById.get('inc-withdraw')?.changeType, 'withdrawn');
    assert.equal(changeById.get('inc-move-out')?.changeType, 'removed');

    for (const change of changesRes.changes) {
      if (change.changeType === 'upsert' && change.incident) {
        clientMap.set(change.incidentId, change.incident);
      } else {
        clientMap.delete(change.incidentId);
      }
    }

    const fresh = await executeListIncidents(
      { ...baseFilter, statuses: ['new', 'developing', 'resolved'], pageSize: 100 },
      { nowMs: t1, accessScope: PRO_SCOPE, dataSource },
    );
    const freshIds = fresh.incidents.map((i) => `${i.id}@${i.revision}`).sort();
    const clientIds = Array.from(clientMap.values())
      .filter((i) => i.lifecycle !== 'withdrawn')
      .map((i) => `${i.id}@${i.revision}`)
      .sort();

    assert.deepEqual(clientIds, freshIds, 'incremental sync must converge to the exact fresh snapshot map');
  });

  it('rejects expired, mismatched, and permission-downgraded cursors and checkpoints, and hides restricted/revoked records', async () => {
    const dataSource = makeDataSource({
      records: [
        makeIncident({ id: 'inc-1', country: 'DE', lat: 52.52, lon: 13.405 }),
        makeIncident({ id: 'inc-2', country: 'DE', lat: 52.51, lon: 13.4 }),
        makeIncident({ id: 'inc-restricted', country: 'DE', lat: 52.5, lon: 13.39 }),
        makeIncident({
          id: 'inc-revoked',
          country: 'DE',
          lat: 52.49,
          lon: 13.38,
          sources: [{ url: 'https://revoked.example/bad', source: 'Revoked Source' }],
        }),
      ],
      revokedUrls: new Set(['https://revoked.example/bad']),
      restrictedIncidentIds: new Set(['inc-restricted']),
      sourceObservations: makeHealthyObservations(['DE']),
      retentionDays: 30,
      unavailableIntervals: [],
      storeUnavailable: false,
    });

    const restrictedPage = await executeListIncidents(
      { countries: ['DE'], from: BASE_NOW - DAY_MS, to: BASE_NOW, pageSize: 1 },
      { nowMs: BASE_NOW, accessScope: RESTRICTED_SCOPE, dataSource },
    );
    assert.equal(restrictedPage.totalMatched, 3, 'restricted scope sees inc-1, inc-2, inc-restricted (never revoked)');

    const standardPage = await executeListIncidents(
      { countries: ['DE'], from: BASE_NOW - DAY_MS, to: BASE_NOW, pageSize: 10 },
      { nowMs: BASE_NOW, accessScope: PRO_SCOPE, dataSource },
    );
    assert.equal(standardPage.totalMatched, 2);
    assert.ok(!standardPage.incidents.some((i) => i.id === 'inc-restricted'));
    assert.ok(!standardPage.incidents.some((i) => i.id === 'inc-revoked'));

    // Permission downgrade rejects cursor issued under restricted scope.
    await assert.rejects(
      () =>
        executeListIncidents(
          { countries: ['DE'], from: BASE_NOW - DAY_MS, to: BASE_NOW, pageSize: 1, cursor: restrictedPage.nextCursor },
          { nowMs: BASE_NOW, accessScope: PRO_SCOPE, dataSource },
        ),
      (err: unknown) =>
        err instanceof ValidationError &&
        err.violations.some((v) => v.description.includes('CURSOR_ACCESS_MISMATCH')),
    );

    // Filter mismatch rejects cursor.
    await assert.rejects(
      () =>
        executeListIncidents(
          { countries: ['FR'], from: BASE_NOW - DAY_MS, to: BASE_NOW, pageSize: 1, cursor: restrictedPage.nextCursor },
          { nowMs: BASE_NOW, accessScope: RESTRICTED_SCOPE, dataSource },
        ),
      (err: unknown) =>
        err instanceof ValidationError &&
        err.violations.some((v) => v.description.includes('CURSOR_FILTER_MISMATCH')),
    );

    // Tampered cursor rejected.
    await assert.rejects(
      () =>
        executeListIncidents(
          { countries: ['DE'], from: BASE_NOW - DAY_MS, to: BASE_NOW, cursor: `${restrictedPage.nextCursor}tampered` },
          { nowMs: BASE_NOW, accessScope: RESTRICTED_SCOPE, dataSource },
        ),
      (err: unknown) =>
        err instanceof ValidationError &&
        err.violations.some((v) => v.description.includes('CURSOR_MALFORMED')),
    );

    // Expired cursor rejected.
    const decoded = await decodeOpaqueToken(restrictedPage.nextCursor, 'cursor');
    assert.equal(decoded.kind, 'snapshot');
    const expiredCursor = await encodeOpaqueToken({
      ...decoded,
      expiresAt: BASE_NOW - SNAPSHOT_CURSOR_TTL_MS - 1000,
    });
    await assert.rejects(
      () =>
        executeListIncidents(
          { countries: ['DE'], from: BASE_NOW - DAY_MS, to: BASE_NOW, pageSize: 1, cursor: expiredCursor },
          { nowMs: BASE_NOW, accessScope: RESTRICTED_SCOPE, dataSource },
        ),
      (err: unknown) =>
        err instanceof ValidationError &&
        err.violations.some((v) => v.description.includes('CURSOR_EXPIRED')),
    );

    // Expired checkpoint rejected.
    const decodedCp = await decodeOpaqueToken(restrictedPage.syncCheckpoint, 'checkpoint');
    assert.equal(decodedCp.kind, 'sync');
    const expiredCheckpoint = await encodeOpaqueToken({
      ...decodedCp,
      expiresAt: BASE_NOW - SYNC_CHECKPOINT_TTL_MS - 1000,
    });
    await assert.rejects(
      () =>
        executeListIncidentChanges(
          { countries: ['DE'], checkpoint: expiredCheckpoint },
          { nowMs: BASE_NOW, accessScope: RESTRICTED_SCOPE, dataSource },
        ),
      (err: unknown) =>
        err instanceof ValidationError &&
        err.violations.some((v) => v.description.includes('CURSOR_EXPIRED')),
    );
  });
});

describe('Incidents RPC — country coverage, source freshness, outages, and recovery', () => {
  it('tracks publisher activity separately from eligible incidents across gaps and recovery', () => {
    const spec = EXPECTED_INCIDENT_SOURCES.find(s => s.sourceId === 'Sud Ouest')!;
    const recent = BASE_NOW - 10 * 60_000;
    const old = BASE_NOW - 17 * HOUR_MS;
    const obs = { sourceId: spec.sourceId, lastCheckAt: BASE_NOW, lastSuccessAt: BASE_NOW,
      lastFeedPublishedAt: recent, lastUsableContentAt: old, consecutiveFailures: 0 };
    const health = (changes: Partial<SourceCheckpointObservation>) =>
      evaluateSourceHealth(spec, { ...obs, ...changes }, BASE_NOW);
    const quiet = health({});
    assert.equal(quiet.feedState, 'healthy');
    assert.equal(quiet.lastFeedPublishedAt, recent);
    assert.equal(quiet.feedLagMs, 10 * 60_000);
    assert.equal(quiet.state, 'stale');
    assert.equal(quiet.lagMs, 17 * HOUR_MS);
    const stalled = health({ lastFeedPublishedAt: old, lastUsableContentAt: recent });
    assert.equal(stalled.feedState, 'stale');
    assert.equal(stalled.state, 'healthy');
    for (const lastFeedPublishedAt of [null, BASE_NOW + 1]) {
      const missing = health({ lastFeedPublishedAt });
      assert.equal(missing.feedState, 'stale');
      assert.equal(missing.lastFeedPublishedAt, 0);
      assert.equal(missing.feedLagMs, -1);
    }
    assert.equal(health({ consecutiveFailures: 1 }).feedState, 'failed');
    assert.equal(health({ lastSuccessAt: BASE_NOW - 2 * HOUR_MS }).feedState, 'stale');
    assert.equal(health({ consecutiveFailures: 0 }).feedState, 'healthy');
    assert.equal(evaluateSourceHealth(spec, undefined, BASE_NOW).feedState, 'failed');
  });

  it('includes French regional security sources and distinguishes a successful check from an accepted report', () => {
    const observations = makeHealthyObservations(['FR']);
    observations.set('Ouest-France', { ...observations.get('Ouest-France')!,
      locatedByClass: new Map([['hazard_weather', BASE_NOW - 10_000]]) });
    for (const sourceId of ['BFMTV Police-Justice', 'CERT-FR']) {
      observations.set(sourceId, { ...observations.get(sourceId)!, lastUsableContentAt: null });
    }
    const { countries } = buildCoverageBreakdown(
      ['FR', 'DE'], false, ['security_threat'], observations, EMPTY_FILTERED_OUT, BASE_NOW, false,
    );
    const [fr, de] = countries;
    const regional = EU_PUBLIC_SAFETY_SOURCES.filter(s => s.country === 'FR' && s.sourceClass === 'regional-press');
    assert.deepEqual(fr.sources.filter(s => s.sourceClass === 'regional-press').map(s => s.sourceId).sort(),
      regional.map(s => s.sourceId).sort());
    assert.equal(fr.sources.find(s => s.sourceId === 'Le Progrès')?.state, 'healthy');
    const bfm = fr.sources.find(s => s.sourceId === 'BFMTV Police-Justice')!;
    assert.equal(bfm.lastSuccessAt, BASE_NOW - 5 * 60_000);
    assert.equal(bfm.lastUsableContentAt, 0);
    assert.equal(bfm.state, 'stale');
    assert.equal(bfm.feedState, 'healthy');
    assert.equal(fr.sources.find(s => s.sourceId === 'Ouest-France')?.feedState, 'healthy');
    assert.equal(fr.sources.find(s => s.sourceId === 'CERT-FR')?.state, 'healthy');
    assert.equal(fr.classCoverage[0].expectedSources, regional.length + 3);
    assert.equal(fr.sources.find(s => s.sourceId === 'Ouest-France')?.state, 'stale');
    assert.equal(fr.classCoverage[0].healthySources, regional.length + 1);
    assert.equal(fr.classCoverage[0].state, 'partial');
    assert.equal(de.state, 'unsupported');
  });

  const deSources: ExpectedIncidentSource[] = [
    {
      sourceId: 'de-police',
      sourceClass: 'official_alert',
      country: 'DE',
      classes: ['security_threat', 'civil_unrest'],
      infrequentNoticeSource: false,
      checkBudgetMs: 30 * 60 * 1000,
      contentFreshnessBudgetMs: 6 * HOUR_MS,
    },
    {
      sourceId: 'de-nina-advisory',
      sourceClass: 'official_alert',
      country: 'DE',
      classes: ['official_advisory', 'hazard_weather'],
      infrequentNoticeSource: true,
      checkBudgetMs: 60 * 60 * 1000,
      contentFreshnessBudgetMs: 7 * DAY_MS,
    },
  ];

  it('distinguishes healthy zero results, one provider down, all providers down, stale cached content, unsupported geography, and recovery', () => {
    // 1. Healthy zero results (all expected sources fresh; infrequent notice source allowed older content).
    const healthy = buildCoverageBreakdown(
      ['DE'],
      false,
      [],
      new Map<string, SourceCheckpointObservation>([
        ['de-police', { sourceId: 'de-police', lastCheckAt: BASE_NOW - 5 * 60_000, lastSuccessAt: BASE_NOW - 5 * 60_000, lastUsableContentAt: BASE_NOW - 30 * 60_000, consecutiveFailures: 0 }],
        ['de-nina-advisory', { sourceId: 'de-nina-advisory', lastCheckAt: BASE_NOW - 10 * 60_000, lastSuccessAt: BASE_NOW - 10 * 60_000, lastUsableContentAt: BASE_NOW - 3 * DAY_MS, consecutiveFailures: 0 }],
      ]),
      EMPTY_FILTERED_OUT,
      BASE_NOW,
      false,
      deSources,
    );
    assert.equal(healthy.summary.state, 'healthy');
    assert.equal(healthy.summary.activeOutageCount, 0);

    // 2. Successful fetch of OLD content does NOT imply fresh incidents!
    const staleContent = buildCoverageBreakdown(
      ['DE'],
      false,
      [],
      new Map<string, SourceCheckpointObservation>([
        ['de-police', { sourceId: 'de-police', lastCheckAt: BASE_NOW - 2 * 60_000, lastSuccessAt: BASE_NOW - 2 * 60_000, lastUsableContentAt: BASE_NOW - 12 * HOUR_MS, consecutiveFailures: 0 }],
        ['de-nina-advisory', { sourceId: 'de-nina-advisory', lastCheckAt: BASE_NOW - 10 * 60_000, lastSuccessAt: BASE_NOW - 10 * 60_000, lastUsableContentAt: BASE_NOW - 2 * DAY_MS, consecutiveFailures: 0 }],
      ]),
      EMPTY_FILTERED_OUT,
      BASE_NOW,
      false,
      deSources,
    );
    assert.notEqual(staleContent.summary.state, 'healthy', 'fresh check with stale content must never report healthy');
    assert.equal(staleContent.summary.staleSourceCount, 1);
    const policeHealth = staleContent.countries[0]?.sources.find((s) => s.sourceId === 'de-police');
    assert.equal(policeHealth?.state, 'stale');

    // 3. One provider down -> partial.
    const partialOutage = buildCoverageBreakdown(
      ['DE'],
      false,
      [],
      new Map<string, SourceCheckpointObservation>([
        ['de-police', { sourceId: 'de-police', lastCheckAt: BASE_NOW - 5 * 60_000, lastSuccessAt: BASE_NOW - 3 * HOUR_MS, lastUsableContentAt: BASE_NOW - 3 * HOUR_MS, consecutiveFailures: 4, lastErrorCode: 'HTTP_503' }],
        ['de-nina-advisory', { sourceId: 'de-nina-advisory', lastCheckAt: BASE_NOW - 5 * 60_000, lastSuccessAt: BASE_NOW - 5 * 60_000, lastUsableContentAt: BASE_NOW - DAY_MS, consecutiveFailures: 0 }],
      ]),
      EMPTY_FILTERED_OUT,
      BASE_NOW,
      false,
      deSources,
    );
    assert.equal(partialOutage.summary.state, 'partial');
    assert.equal(partialOutage.summary.activeOutageCount, 1);

    // 4. All providers down -> outage.
    const totalOutage = buildCoverageBreakdown(
      ['DE'],
      false,
      [],
      new Map<string, SourceCheckpointObservation>([
        ['de-police', { sourceId: 'de-police', lastCheckAt: BASE_NOW - 5 * 60_000, lastSuccessAt: BASE_NOW - 5 * HOUR_MS, lastUsableContentAt: BASE_NOW - 5 * HOUR_MS, consecutiveFailures: 5 }],
        ['de-nina-advisory', { sourceId: 'de-nina-advisory', lastCheckAt: BASE_NOW - 5 * 60_000, lastSuccessAt: BASE_NOW - 5 * HOUR_MS, lastUsableContentAt: BASE_NOW - 5 * HOUR_MS, consecutiveFailures: 5 }],
      ]),
      EMPTY_FILTERED_OUT,
      BASE_NOW,
      false,
      deSources,
    );
    assert.equal(totalOutage.summary.state, 'outage');
    assert.equal(totalOutage.summary.activeOutageCount, 2);

    // 5. Unsupported geography -> unsupported (distinct from healthy zero).
    const unsupported = buildCoverageBreakdown(
      ['JP'],
      false,
      [],
      new Map(),
      EMPTY_FILTERED_OUT,
      BASE_NOW,
      false,
      deSources,
    );
    assert.equal(unsupported.summary.state, 'unsupported');
    assert.deepEqual(unsupported.summary.unsupportedCountries, ['JP']);
    assert.equal(unsupported.countries[0]?.state, 'unsupported');

    // 6. Recovery -> returns to healthy once checks + usable content recover.
    const recovered = buildCoverageBreakdown(
      ['DE'],
      false,
      [],
      new Map<string, SourceCheckpointObservation>([
        ['de-police', { sourceId: 'de-police', lastCheckAt: BASE_NOW, lastSuccessAt: BASE_NOW, lastUsableContentAt: BASE_NOW - 60_000, consecutiveFailures: 0 }],
        ['de-nina-advisory', { sourceId: 'de-nina-advisory', lastCheckAt: BASE_NOW, lastSuccessAt: BASE_NOW, lastUsableContentAt: BASE_NOW - DAY_MS, consecutiveFailures: 0 }],
      ]),
      EMPTY_FILTERED_OUT,
      BASE_NOW,
      false,
      deSources,
    );
    assert.equal(recovered.summary.state, 'healthy');
    assert.equal(recovered.summary.activeOutageCount, 0);
  });

  it('reduces multi-source continuous freshness with min() so one fresh feed cannot mask a stale or zero-basis peer', () => {
    const twoContinuous: ExpectedIncidentSource[] = [
      {
        sourceId: 'fr-fresh',
        sourceClass: 'regional-press',
        country: 'FR',
        classes: ['transport_disruption'],
        infrequentNoticeSource: false,
        checkBudgetMs: 90 * 60_000,
        contentFreshnessBudgetMs: 6 * HOUR_MS,
      },
      {
        sourceId: 'fr-stale',
        sourceClass: 'regional-press',
        country: 'FR',
        classes: ['transport_disruption'],
        infrequentNoticeSource: false,
        checkBudgetMs: 90 * 60_000,
        contentFreshnessBudgetMs: 6 * HOUR_MS,
      },
      {
        sourceId: 'fr-advisory',
        sourceClass: 'official-csirt',
        country: 'FR',
        classes: ['official_advisory'],
        infrequentNoticeSource: true,
        checkBudgetMs: 2 * HOUR_MS,
        contentFreshnessBudgetMs: 72 * HOUR_MS,
      },
    ];

    const mixed = buildCoverageBreakdown(
      ['FR'],
      false,
      [],
      new Map<string, SourceCheckpointObservation>([
        ['fr-fresh', { sourceId: 'fr-fresh', lastCheckAt: BASE_NOW - 2 * 60_000, lastSuccessAt: BASE_NOW - 2 * 60_000, lastUsableContentAt: BASE_NOW - 10 * 60_000, consecutiveFailures: 0 }],
        ['fr-stale', { sourceId: 'fr-stale', lastCheckAt: BASE_NOW - 5 * 60_000, lastSuccessAt: BASE_NOW - 5 * 60_000, lastUsableContentAt: BASE_NOW - 12 * HOUR_MS, consecutiveFailures: 0 }],
        ['fr-advisory', { sourceId: 'fr-advisory', lastCheckAt: BASE_NOW - 10 * 60_000, lastSuccessAt: BASE_NOW - 10 * 60_000, lastUsableContentAt: BASE_NOW - 48 * HOUR_MS, consecutiveFailures: 0 }],
      ]),
      EMPTY_FILTERED_OUT,
      BASE_NOW,
      false,
      twoContinuous,
    );
    assert.equal(mixed.summary.state, 'partial');
    assert.equal(mixed.summary.lastSuccessfulCheckAt, BASE_NOW - 5 * 60_000);
    assert.equal(mixed.summary.lastUsableObservationAt, BASE_NOW - 12 * HOUR_MS);
    assert.equal(mixed.summary.measuredLagMs, 12 * HOUR_MS);
    const frCov = mixed.countries[0]!;
    assert.equal(frCov.lastUsableContentAt, BASE_NOW - 12 * HOUR_MS);
    assert.equal(frCov.measuredLagMs, 12 * HOUR_MS);
    const transportCls = frCov.classCoverage.find((c) => c.incidentClass === 'transport_disruption');
    assert.equal(transportCls?.lastUsableContentAt, BASE_NOW - 12 * HOUR_MS);

    // Zero-basis continuous peer must report unmeasured lag (-1), never misleading 0ms lag.
    const zeroBasis = buildCoverageBreakdown(
      ['FR'],
      false,
      [],
      new Map<string, SourceCheckpointObservation>([
        ['fr-fresh', { sourceId: 'fr-fresh', lastCheckAt: BASE_NOW - 2 * 60_000, lastSuccessAt: BASE_NOW - 2 * 60_000, lastUsableContentAt: BASE_NOW - 10 * 60_000, consecutiveFailures: 0 }],
        ['fr-stale', { sourceId: 'fr-stale', lastCheckAt: BASE_NOW - 2 * 60_000, lastSuccessAt: BASE_NOW - 2 * 60_000, lastUsableContentAt: null, consecutiveFailures: 0 }],
        ['fr-advisory', { sourceId: 'fr-advisory', lastCheckAt: BASE_NOW - 10 * 60_000, lastSuccessAt: BASE_NOW - 10 * 60_000, lastUsableContentAt: BASE_NOW - 48 * HOUR_MS, consecutiveFailures: 0 }],
      ]),
      EMPTY_FILTERED_OUT,
      BASE_NOW,
      false,
      twoContinuous,
    );
    assert.equal(zeroBasis.summary.lastUsableObservationAt, 0);
    assert.equal(zeroBasis.summary.measuredLagMs, -1);
    assert.equal(zeroBasis.countries[0]?.measuredLagMs, -1);
  });

  it('returns fail-closed upstreamUnavailable on Redis outage and exposes country breakdown via getIncidentCoverage', async () => {
    const downSource = makeDataSource({
      records: [],
      revokedUrls: new Set(),
      restrictedIncidentIds: new Set(),
      sourceObservations: new Map(),
      retentionDays: 30,
      unavailableIntervals: [],
      storeUnavailable: true,
    });

    const listDown = await executeListIncidents(
      { countries: ['DE'] },
      { nowMs: BASE_NOW, accessScope: PRO_SCOPE, dataSource: downSource },
    );
    assert.equal(listDown.upstreamUnavailable, true);
    assert.equal(listDown.incidents.length, 0);
    assert.equal(listDown.coverage?.state, 'outage');

    const covDown = await executeGetIncidentCoverage(
      { countries: ['DE'] },
      { nowMs: BASE_NOW, dataSource: downSource },
    );
    assert.equal(covDown.upstreamUnavailable, true);
    assert.equal(covDown.summary?.state, 'outage');

    const nowLive = Date.now();
    const upSource = makeDataSource({
      records: [],
      revokedUrls: new Set(),
      restrictedIncidentIds: new Set(),
      sourceObservations: makeHealthyObservations(['DE', 'FR'], nowLive),
      retentionDays: 30,
      unavailableIntervals: [],
      storeUnavailable: false,
    });
    setIncidentDataSource(upSource);

    const covUp = await incidentsHandler.getIncidentCoverage(makeContext(), { countries: ['DE', 'FR'] });
    assert.equal(covUp.upstreamUnavailable, false);
    assert.equal(covUp.summary?.state, 'healthy');
    assert.deepEqual(covUp.countries.map((c) => c.countryCode).sort(), ['DE', 'FR']);
    assert.ok(covUp.countries[0]!.classCoverage.length > 0, 'includes per-incident-class breakdown');
  });
});

describe('Incidents RPC — access control, gateway HTTP integration, cursor secret, and sanitized Business response', () => {
  it('registers all 3 incident RPC routes in premium paths, entitlements, and rate limits', () => {
    const routes = [
      '/api/incidents/v1/list-incidents',
      '/api/incidents/v1/list-incident-changes',
      '/api/incidents/v1/get-incident-coverage',
    ];
    for (const route of routes) {
      assert.ok(PREMIUM_RPC_PATHS.has(route), `${route} must be in PREMIUM_RPC_PATHS`);
    }

    const root = resolve(import.meta.dirname, '..');
    const entitlementSrc = readFileSync(resolve(root, 'server/_shared/entitlement-check.ts'), 'utf8');
    const rateLimitSrc = readFileSync(resolve(root, 'server/_shared/rate-limit.ts'), 'utf8');

    for (const route of routes) {
      assert.ok(entitlementSrc.includes(`'${route}'`), `${route} must be registered in entitlement-check.ts`);
      assert.ok(rateLimitSrc.includes(`'${route}'`), `${route} must be registered in rate-limit.ts`);
    }
  });

  it('fails closed in production when INCIDENTS_CURSOR_SECRET is unset instead of falling back to Redis/Convex tokens', async (t) => {
    const savedEnv = { ...process.env };
    t.after(() => {
      for (const k of Object.keys(process.env)) {
        if (!(k in savedEnv)) delete process.env[k];
      }
      Object.assign(process.env, savedEnv);
    });

    process.env.NODE_ENV = 'production';
    delete process.env.INCIDENTS_CURSOR_SECRET;
    process.env.UPSTASH_REDIS_REST_TOKEN = 'redis-token-must-not-be-used';
    process.env.CONVEX_SERVER_SHARED_SECRET = 'convex-secret-must-not-be-used';
    process.env.WORLDMONITOR_API_SECRET = 'api-secret-must-not-be-used';

    const ds = makeDataSource({
      records: [makeIncident({ id: 'inc-prod-secret-test', country: 'DE' })],
      revokedUrls: new Set(),
      restrictedIncidentIds: new Set(),
      sourceObservations: makeHealthyObservations(['DE']),
      retentionDays: 30,
      unavailableIntervals: [],
      storeUnavailable: false,
    });

    await assert.rejects(
      () => executeListIncidents({ countries: ['DE'], from: BASE_NOW - DAY_MS, to: BASE_NOW }, { nowMs: BASE_NOW, accessScope: PRO_SCOPE, dataSource: ds }),
      /INCIDENTS_CURSOR_SECRET is required/,
    );
  });

  it('enforces real HTTP gateway auth, commercial redistribution tiers, no-store headers, partial-radius 400, and zero-coordinate client serialization', async (t) => {
    const savedEnv = { ...process.env };
    const savedFetch = globalThis.fetch;
    t.after(() => {
      globalThis.fetch = savedFetch;
      for (const k of Object.keys(process.env)) {
        if (!(k in savedEnv)) delete process.env[k];
      }
      Object.assign(process.env, savedEnv);
    });

    const ENTERPRISE_KEY = 'incidents-gw-enterprise-key';
    const PRO_USER_KEY = `wm_${'1'.repeat(40)}`;
    const BUSINESS_USER_KEY = `wm_${'2'.repeat(40)}`;

    process.env.WORLDMONITOR_VALID_KEYS = ENTERPRISE_KEY;
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.incidents-gw.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'fake-redis-token';
    process.env.CONVEX_SITE_URL = 'https://convex.incidents-gw.test';
    process.env.CONVEX_SERVER_SHARED_SECRET = 'fake-convex-secret';

    const { fetchImpl: redisFetch } = createRedisFetch({});
    let activeUserTier = 1;
    let activeUserId = 'user_pro_1';

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://redis.incidents-gw.test')) {
        return redisFetch(input, init);
      }
      if (url.endsWith('/api/internal-validate-api-key')) {
        return Response.json({ id: `key_${activeUserId}`, userId: activeUserId, name: 'Test key', keyKind: 'api' });
      }
      if (url.endsWith('/api/internal-entitlements')) {
        return Response.json({
          planKey: activeUserTier >= 2 ? 'api_business' : 'pro',
          validUntil: Date.now() + 86_400_000,
          features: {
            tier: activeUserTier,
            apiAccess: true,
            apiRateLimit: 600,
            maxDashboards: 10,
            prioritySupport: true,
            exportFormats: ['json'],
            mcpAccess: true,
          },
        });
      }
      return savedFetch(input, init);
    }) as typeof fetch;

    const nowLive = Date.now();
    setIncidentDataSource(
      makeDataSource({
        records: [
          makeIncident({ id: 'inc-meridian', country: 'GB', lat: 51.5, lon: 0, occurredAt: nowLive - HOUR_MS, updatedAt: nowLive - 30 * 60_000 }),
          makeIncident({ id: 'inc-equator', country: 'EC', lat: 0, lon: 13.4, occurredAt: nowLive - HOUR_MS, updatedAt: nowLive - 30 * 60_000 }),
          makeIncident({ id: 'inc-restricted-biz', country: 'DE', lat: 52.52, lon: 13.405, occurredAt: nowLive - HOUR_MS, updatedAt: nowLive - 30 * 60_000 }),
        ],
        revokedUrls: new Set(),
        restrictedIncidentIds: new Set(['inc-restricted-biz']),
        sourceObservations: makeHealthyObservations(['DE', 'FR'], nowLive),
        retentionDays: 7,
        unavailableIntervals: [],
        storeUnavailable: false,
      }),
    );

    const gateway = createDomainGateway(createIncidentsServiceRoutes(incidentsHandler, serverOptions));

    // 1. Unauthenticated request is rejected with 401.
    const unauthRes = await gateway(new Request('https://api.worldmonitor.app/api/incidents/v1/list-incidents?countries=DE'));
    assert.equal(unauthRes.status, 401);

    // 2. Enterprise key succeeds, sees restricted record, and receives Cache-Control: no-store even when healthy.
    const entRes = await gateway(new Request('https://api.worldmonitor.app/api/incidents/v1/list-incidents?countries=DE', {
      headers: { 'X-WorldMonitor-Key': ENTERPRISE_KEY },
    }));
    assert.equal(entRes.status, 200);
    assert.equal(entRes.headers.get('Cache-Control'), 'no-store');
    assert.equal(entRes.headers.get('CDN-Cache-Control'), null);
    const entBody = await entRes.json() as { incidents: Incident[]; syncCheckpoint: string };
    assert.deepEqual(entBody.incidents.map((i) => i.id), ['inc-restricted-biz']);

    // 3. list-incident-changes also returns Cache-Control: no-store.
    const changesRes = await gateway(new Request(
      `https://api.worldmonitor.app/api/incidents/v1/list-incident-changes?countries=DE&checkpoint=${encodeURIComponent(entBody.syncCheckpoint)}`,
      { headers: { 'X-WorldMonitor-Key': ENTERPRISE_KEY } },
    ));
    assert.equal(changesRes.status, 200);
    assert.equal(changesRes.headers.get('Cache-Control'), 'no-store');

    // 4. Pro user key (tier 1) gets 200 with Cache-Control: no-store, but restricted record is hidden.
    activeUserTier = 1;
    activeUserId = 'user_pro_1';
    const proRes = await gateway(new Request('https://api.worldmonitor.app/api/incidents/v1/list-incidents?countries=DE', {
      headers: { 'X-WorldMonitor-Key': PRO_USER_KEY },
    }));
    assert.equal(proRes.status, 200);
    assert.equal(proRes.headers.get('Cache-Control'), 'no-store');
    const proBody = await proRes.json() as { incidents: Incident[] };
    assert.equal(proBody.incidents.length, 0, 'Pro tier 1 must not receive commercially restricted records');

    // 5. API Business user key (tier 2) receives commercial redistribution rights (Finding #46).
    activeUserTier = 2;
    activeUserId = 'user_business_2';
    const bizRes = await gateway(new Request('https://api.worldmonitor.app/api/incidents/v1/list-incidents?countries=DE', {
      headers: { 'X-WorldMonitor-Key': BUSINESS_USER_KEY },
    }));
    assert.equal(bizRes.status, 200);
    const bizBody = await bizRes.json() as { incidents: Incident[] };
    assert.deepEqual(bizBody.incidents.map((i) => i.id), ['inc-restricted-biz']);

    // 6. Partial radius query (missing lon) returns HTTP 400.
    const partialRadiusRes = await gateway(new Request('https://api.worldmonitor.app/api/incidents/v1/list-incidents?lat=51.5&radius_km=10', {
      headers: { 'X-WorldMonitor-Key': ENTERPRISE_KEY },
    }));
    assert.equal(partialRadiusRes.status, 400);

    // 7. IncidentsServiceClient preserves explicit lon=0 (Prime Meridian) and lat=0 (Equator) on radius queries.
    const seenUrls: string[] = [];
    const client = new IncidentsServiceClient('https://api.worldmonitor.app', {
      defaultHeaders: { 'X-WorldMonitor-Key': ENTERPRISE_KEY },
      fetch: async (input, init) => {
        const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        seenUrls.push(reqUrl);
        return gateway(new Request(reqUrl, init));
      },
    });

    const meridianList = await client.listIncidents({
      euOnly: false,
      countries: [],
      bbox: '',
      lat: 51.5,
      lon: 0,
      radiusKm: 10,
      includeApproximate: false,
      includeUnknownLocation: false,
      from: 0,
      to: 0,
      timeField: '',
      categories: [],
      minSeverity: '',
      statuses: [],
      minConfidence: '',
      pageSize: 10,
    });
    assert.deepEqual(meridianList.incidents.map((i) => i.id), ['inc-meridian']);
    assert.equal(new URL(seenUrls[0]!).searchParams.get('lon'), '0');

    const meridianChanges = await client.listIncidentChanges({
      checkpoint: meridianList.syncCheckpoint,
      euOnly: false,
      countries: [],
      bbox: '',
      lat: 51.5,
      lon: 0,
      radiusKm: 10,
      includeApproximate: false,
      includeUnknownLocation: false,
      categories: [],
      minSeverity: '',
      statuses: [],
      minConfidence: '',
      pageSize: 10,
    });
    assert.equal(meridianChanges.caughtUp, true);
    assert.equal(new URL(seenUrls[1]!).searchParams.get('lon'), '0');

    const equatorList = await client.listIncidents({
      euOnly: false,
      countries: [],
      bbox: '',
      lat: 0,
      lon: 13.4,
      radiusKm: 10,
      includeApproximate: false,
      includeUnknownLocation: false,
      from: 0,
      to: 0,
      timeField: '',
      categories: [],
      minSeverity: '',
      statuses: [],
      minConfidence: '',
      pageSize: 10,
    });
    assert.deepEqual(equatorList.incidents.map((i) => i.id), ['inc-equator']);
    assert.equal(new URL(seenUrls[2]!).searchParams.get('lat'), '0');
  });

  it('produces a sanitized API Business response containing every required incident field without secrets or customer IDs', async () => {
    setIncidentDataSource(
      makeDataSource({
        records: [
          makeIncident({
            id: 'inc-eu-sample-001',
            country: 'DE',
            lat: 52.525,
            lon: 13.369,
            incidentClass: 'transport_disruption',
            severity: 'high',
            confidence: 'confirmed',
          }),
        ],
        revokedUrls: new Set(),
        restrictedIncidentIds: new Set(),
        sourceObservations: makeHealthyObservations(['DE']),
        retentionDays: 30,
        unavailableIntervals: [],
        storeUnavailable: false,
      }),
    );

    const ctx = makeContext();
    bindIncidentAccess(ctx.request, PRO_SCOPE);
    const res = await incidentsHandler.listIncidents(ctx, {
      euOnly: true,
      countries: ['DE'],
      from: BASE_NOW - DAY_MS,
      to: BASE_NOW,
    });

    assert.equal(res.incidents.length, 1);
    const item = res.incidents[0]!;
    assert.equal(item.id, 'inc-eu-sample-001');
    assert.equal(item.revision, 1);
    assert.ok(item.title.length > 0);
    assert.ok(item.summary.length > 0);
    assert.equal(item.incidentClass, 'transport_disruption');
    assert.equal(item.severity, 'high');
    assert.equal(item.confidence, 'confirmed');
    assert.ok(item.impact);
    assert.equal(item.lifecycle, 'developing');
    assert.ok(item.timestamps?.occurredAt);
    assert.ok(item.timestamps?.updatedAt);
    assert.equal(item.location?.precision, 'point');
    assert.equal(item.location?.countryCode, 'DE');
    assert.ok(item.sources.length >= 1);
    assert.ok(res.coverage);
    assert.ok(res.syncCheckpoint.length > 0);

    const serialized = JSON.stringify(res);
    assert.ok(!serialized.includes('key-pro-a'), 'response must never leak caller API key hash');
  });

  it('handles sebuf zero-defaulted radius params, default time-window pagination, bounded 235-ID checkpoints, and revoked citation stripping', async () => {
    const recs = Array.from({ length: 235 }, (_, idx) =>
      makeIncident({
        id: `inc_20261214_${String(idx).padStart(4, '0')}_abcdef0123`,
        country: 'DE',
        lat: 52.52,
        lon: 13.405,
        occurredAt: BASE_NOW - (idx + 1) * 60_000,
        firstSeenAt: BASE_NOW - (idx + 1) * 60_000,
        updatedAt: BASE_NOW - (idx + 1) * 60_000,
      }),
    );

    // Corroborated incident with one revoked source and one unrevoked source.
    const corroborated = makeIncident({
      id: 'inc_corroborated_revoked_01',
      country: 'DE',
      lat: 52.52,
      lon: 13.405,
      occurredAt: BASE_NOW - 10_000,
      firstSeenAt: BASE_NOW - 10_000,
      updatedAt: BASE_NOW - 10_000,
    });
    const corroboratedWithRevoked: IncidentRecord = {
      ...corroborated,
      sources: [
        ...corroborated.sources,
        {
          ...corroborated.sources[0]!,
          reportId: 'rep-revoked-01',
          originalTitle: 'Revoked Source Title Must Not Leak',
          originalUrl: 'https://revoked.example.eu/story-1',
        },
      ],
    };

    const ds = makeDataSource({
      records: [corroboratedWithRevoked, ...recs],
      revokedUrls: new Set(['https://revoked.example.eu/story-1']),
      restrictedIncidentIds: new Set(),
      sourceObservations: makeHealthyObservations(['DE']),
      retentionDays: 30,
      unavailableIntervals: [],
      storeUnavailable: false,
    });

    // 1. Sebuf passes lat:0, lon:0, radiusKm:0 when radius params are omitted on GET.
    // 2. Omitted from/to default time window must stay valid when clock advances on page 2.
    const page1 = await executeListIncidents(
      { euOnly: true, countries: ['DE'], lat: 0, lon: 0, radiusKm: 0, pageSize: 100 },
      { nowMs: BASE_NOW, accessScope: PRO_SCOPE, dataSource: ds },
    );
    assert.equal(page1.incidents.length, 100);
    assert.equal(page1.hasMore, true);
    assert.ok(
      page1.syncCheckpoint.length < 8192,
      `235-ID syncCheckpoint must stay under 8192 chars, got ${page1.syncCheckpoint.length}`,
    );

    const corItem = page1.incidents.find((i) => i.id === 'inc_corroborated_revoked_01');
    assert.equal(corItem, undefined, 'withhold merged output until source revocation is reconciled');
    assert.equal(page1.coverage?.filteredOut?.revoked, 1);

    // Advance clock by 5 seconds and follow cursor with omitted from/to.
    const page2 = await executeListIncidents(
      { euOnly: true, countries: ['DE'], lat: 0, lon: 0, radiusKm: 0, pageSize: 100, cursor: page1.nextCursor },
      { nowMs: BASE_NOW + 5_000, accessScope: PRO_SCOPE, dataSource: ds },
    );
    assert.equal(page2.incidents.length, 100);

    // Syncing from page 2's checkpoint when `to` was omitted must still deliver brand-new incidents!
    const liveArrival = makeIncident({
      id: 'inc_live_after_page2',
      country: 'DE',
      lat: 52.52,
      lon: 13.405,
      occurredAt: BASE_NOW + 30_000,
      firstSeenAt: BASE_NOW + 30_000,
      updatedAt: BASE_NOW + 30_000,
    });
    const dsAfterArrival = makeDataSource({
      records: [liveArrival, corroboratedWithRevoked, ...recs],
      revokedUrls: new Set(['https://revoked.example.eu/story-1']),
      restrictedIncidentIds: new Set(),
      sourceObservations: makeHealthyObservations(['DE']),
      retentionDays: 30,
      unavailableIntervals: [],
      storeUnavailable: false,
    });
    const liveSync = await executeListIncidentChanges(
      { checkpoint: page2.syncCheckpoint, euOnly: true, countries: ['DE'], lat: 0, lon: 0, radiusKm: 0 },
      { nowMs: BASE_NOW + 40_000, accessScope: PRO_SCOPE, dataSource: dsAfterArrival },
    );
    assert.ok(
      liveSync.changes.some((c) => c.incidentId === 'inc_live_after_page2' && c.changeType === 'upsert'),
      'open-ended paginated sync must receive new incidents arriving after snapshotAt',
    );

    // 3. Date-filtered snapshot must preserve explicit time bounds during list-incident-changes.
    const boundedSnap = await executeListIncidents(
      {
        euOnly: true,
        countries: ['DE'],
        from: BASE_NOW - 20 * 60_000,
        to: BASE_NOW - 10 * 60_000,
        pageSize: 50,
      },
      { nowMs: BASE_NOW, accessScope: PRO_SCOPE, dataSource: ds },
    );
    const boundedSync = await executeListIncidentChanges(
      {
        checkpoint: boundedSnap.syncCheckpoint,
        euOnly: true,
        countries: ['DE'],
        lat: 0,
        lon: 0,
        radiusKm: 0,
      },
      { nowMs: BASE_NOW + 10_000, accessScope: PRO_SCOPE, dataSource: ds },
    );
    assert.equal(
      boundedSync.changes.length,
      0,
      'sync on unchanged date-filtered snapshot must not pull in incidents outside [from, to]',
    );

    // 4. Coverage mixing supported and unsupported classes must surface unsupported class and not report healthy.
    const partialClassDs = makeDataSource({
      records: [],
      revokedUrls: new Set(),
      restrictedIncidentIds: new Set(),
      sourceObservations: new Map([
        [
          'de-civil-only',
          {
            sourceId: 'de-civil-only',
            lastCheckAt: BASE_NOW - 60_000,
            lastSuccessAt: BASE_NOW - 60_000,
            lastUsableContentAt: BASE_NOW - 5 * 60_000,
            consecutiveFailures: 0,
          },
        ],
      ]),
      retentionDays: 30,
      unavailableIntervals: [],
      storeUnavailable: false,
      expectedSources: [
        {
          sourceId: 'de-civil-only',
          sourceClass: 'official_alert',
          country: 'DE',
          classes: ['civil_unrest'],
          infrequentNoticeSource: false,
          checkBudgetMs: 30 * 60 * 1000,
          contentFreshnessBudgetMs: 6 * HOUR_MS,
        },
      ],
    });
    const covRes = await executeGetIncidentCoverage(
      { euOnly: true, countries: ['DE'], categories: ['civil_unrest', 'public_health'] },
      { nowMs: BASE_NOW, dataSource: partialClassDs },
    );
    const deCov = covRes.countries.find((c) => c.countryCode === 'DE');
    assert.ok(deCov);
    const phClass = deCov.classCoverage.find((c) => c.incidentClass === 'public_health');
    assert.ok(phClass, 'unsupported requested class must be present in classCoverage');
    assert.equal(phClass.state, 'unsupported');
    assert.notEqual(deCov.state, 'healthy');
    assert.notEqual(covRes.summary?.state, 'healthy');

    // 5. Large (>500 IDs) checkpoints never emit removed deltas for out-of-filter revoked records.
    const bulkRecs = Array.from({ length: 505 }, (_, i) =>
      makeIncident({
        id: `inc_20261214_bulk_${String(i).padStart(4, '0')}`,
        country: 'DE',
        lat: 52.52,
        lon: 13.405,
        occurredAt: BASE_NOW - (i + 1) * 1_000,
        firstSeenAt: BASE_NOW - 1_000,
        updatedAt: BASE_NOW - 1_000,
      }),
    );
    const outOfFilterRevoked = makeIncident({
      id: 'inc_fr_revoked_outside_de_filter',
      country: 'FR',
      lat: 48.8566,
      lon: 2.3522,
      occurredAt: BASE_NOW - 10_000,
      firstSeenAt: BASE_NOW - 10_000,
      updatedAt: BASE_NOW + 10_000,
      revision: 2,
      sources: [
        {
          source: 'gdelt-news',
          authority: 'local_media',
          url: 'https://revoked-fr.example.eu/hidden',
        },
      ],
    });
    const revokedOutside = new Set(['https://revoked-fr.example.eu/hidden']);
    assert.ok(isRecordRevoked(outOfFilterRevoked, revokedOutside));
    const bulkDs = makeDataSource({
      records: [...bulkRecs, outOfFilterRevoked],
      revokedUrls: revokedOutside,
      restrictedIncidentIds: new Set(),
      sourceObservations: makeHealthyObservations(['DE']),
      retentionDays: 30,
      unavailableIntervals: [],
      storeUnavailable: false,
    });
    const bulkSnap = await executeListIncidents(
      { countries: ['DE'], pageSize: 50 },
      { nowMs: BASE_NOW, accessScope: PRO_SCOPE, dataSource: bulkDs },
    );
    const bulkSync = await executeListIncidentChanges(
      { checkpoint: bulkSnap.syncCheckpoint, countries: ['DE'] },
      { nowMs: BASE_NOW + 20_000, accessScope: PRO_SCOPE, dataSource: bulkDs },
    );
    assert.ok(
      !bulkSync.changes.some((c) => c.incidentId === 'inc_fr_revoked_outside_de_filter'),
      'truncated checkpoint must not emit removed deltas for out-of-filter revoked records',
    );

    // 6. First-class traffic_accident and fire categories filter cleanly in ListIncidents and GetIncidentCoverage.
    const trafficAndFireDs = makeDataSource({
      records: [
        makeIncident({
          id: 'inc_fr_crash_01',
          country: 'FR',
          lat: 48.8566,
          lon: 2.3522,
          incidentClass: 'traffic_accident',
          occurredAt: BASE_NOW - 10_000,
          firstSeenAt: BASE_NOW - 10_000,
          updatedAt: BASE_NOW - 10_000,
        }),
        makeIncident({
          id: 'inc_us_fire_01',
          country: 'US',
          lat: 41.8781,
          lon: -87.6298,
          incidentClass: 'fire',
          occurredAt: BASE_NOW - 20_000,
          firstSeenAt: BASE_NOW - 20_000,
          updatedAt: BASE_NOW - 20_000,
        }),
        makeIncident({
          id: 'inc_fr_weather_01',
          country: 'FR',
          lat: 45.764,
          lon: 4.8357,
          incidentClass: 'hazard_weather',
          occurredAt: BASE_NOW - 30_000,
          firstSeenAt: BASE_NOW - 30_000,
          updatedAt: BASE_NOW - 30_000,
        }),
      ],
      revokedUrls: new Set(),
      restrictedIncidentIds: new Set(),
      sourceObservations: makeHealthyObservations(['FR']),
      retentionDays: 30,
      unavailableIntervals: [],
      storeUnavailable: false,
    });
    const tfList = await executeListIncidents(
      { countries: ['FR', 'US'], categories: ['traffic_accident', 'fire'], pageSize: 20 },
      { nowMs: BASE_NOW, accessScope: PRO_SCOPE, dataSource: trafficAndFireDs },
    );
    assert.deepEqual(tfList.incidents.map((i) => [i.id, i.incidentClass]), [
      ['inc_fr_crash_01', 'traffic_accident'],
      ['inc_us_fire_01', 'fire'],
    ]);
    const frTfCov = await executeGetIncidentCoverage(
      { countries: ['FR'], categories: ['traffic_accident', 'fire'] },
      { nowMs: BASE_NOW, dataSource: trafficAndFireDs },
    );
    const frEntry = frTfCov.countries.find((c) => c.countryCode === 'FR');
    assert.ok(frEntry);
    assert.equal(frEntry.classCoverage.find((c) => c.incidentClass === 'traffic_accident')?.state, 'healthy');
    assert.equal(frEntry.classCoverage.find((c) => c.incidentClass === 'fire')?.state, 'healthy');
  });
});

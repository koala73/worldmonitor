import { readRevokedUrlSet } from '../../../_shared/digest-revocations';
import { hashString } from '../../../_shared/hash';
import { getCachedJson } from '../../../_shared/redis';
import type {
  Incident,
  IncidentAdminCodes,
  IncidentArea,
  IncidentLocation as ProtoIncidentLocation,
  IncidentRetentionMeta,
  IncidentTimeInterval,
} from '../../../../src/generated/server/worldmonitor/incidents/v1/service_server';
import {
  PRECISION_RENDER_POLICY,
  type AdminCodes,
  type IncidentRecord,
  type SerializedIncidentStore,
} from '../schema';
import {
  EXPECTED_INCIDENT_SOURCES,
  type ExpectedIncidentSource,
  type SourceCheckpointObservation,
} from './coverage';
import {
  MAX_RETENTION_DAYS,
  incidentEffectiveOccurrenceMs,
  normalizeConfidenceForRead,
} from './filters';

export const INCIDENTS_STORE_REDIS_KEY = 'incidents:public-safety:v1:store';
export const INCIDENTS_SEED_META_KEY = 'seed-meta:incidents:public-safety';
export const REPORT_RETENTION_KEY_PREFIX = 'news:report-retention:v1';
export const EU_PUBLIC_SAFETY_SEED_META_KEY = 'seed-meta:news:eu-public-safety-reports';

export interface IncidentStoreSnapshot {
  readonly records: readonly IncidentRecord[];
  readonly revokedUrls: ReadonlySet<string>;
  readonly restrictedIncidentIds: ReadonlySet<string>;
  readonly sourceObservations: ReadonlyMap<string, SourceCheckpointObservation>;
  readonly retentionDays: number;
  readonly unavailableIntervals: readonly IncidentTimeInterval[];
  readonly storeUnavailable: boolean;
  readonly expectedSources?: readonly ExpectedIncidentSource[];
}

export interface IncidentDataSource {
  loadSnapshot(nowMs: number): Promise<IncidentStoreSnapshot>;
}

interface RetainedCheckpointRecord {
  sourceId?: string;
  lastRunAt?: number;
  lastSuccessAt?: number | null;
  lastPublishedAt?: number | null;
  consecutiveFailures?: number;
  lastErrorCode?: string | null;
}

interface SeedMetaRecord {
  fetchedAt?: number;
  recordCount?: number;
  sourceVersion?: string;
}

function reportCheckpointKey(sourceId: string): string {
  return `${REPORT_RETENTION_KEY_PREFIX}:checkpoint:${hashString(sourceId)}`;
}

function toProtoAdminCodes(codes: AdminCodes | undefined): IncidentAdminCodes | undefined {
  if (!codes) return undefined;
  return {
    countryCode: codes.countryCode,
    nuts1: codes.nuts1 ?? '',
    nuts2: codes.nuts2 ?? '',
    nuts3: codes.nuts3 ?? '',
    inseeCode: codes.inseeCode ?? '',
    admin1: codes.admin1 ?? '',
    admin2: codes.admin2 ?? '',
  };
}

export function toProtoLocation(record: IncidentRecord): ProtoIncidentLocation {
  const loc = record.location;
  const renderRule = PRECISION_RENDER_POLICY[loc.precision];

  if (loc.precision === 'point' || loc.precision === 'locality') {
    return {
      precision: loc.precision,
      renderMode: renderRule.renderMode,
      label: loc.label,
      countryCode: loc.countryCode,
      countryCodes: [loc.countryCode],
      latitude: loc.coordinates.latitude,
      longitude: loc.coordinates.longitude,
      hasCoordinates: true,
      uncertaintyRadiusKm: loc.uncertaintyRadiusKm,
      approximate: loc.approximate,
      eligibleForPreciseMapQuery: loc.eligibleForPreciseMapQuery,
      provenance: loc.provenance,
      redactedPersonalAddress: loc.redactedPersonalAddress,
      conflictNote: loc.conflictNote ?? '',
      adminCodes: toProtoAdminCodes(loc.adminCodes),
      areas: [],
    };
  }

  if (loc.precision === 'region') {
    return {
      precision: 'region',
      renderMode: renderRule.renderMode,
      label: loc.label,
      countryCode: loc.countryCode,
      countryCodes: [loc.countryCode],
      latitude: loc.coordinates?.latitude ?? 0,
      longitude: loc.coordinates?.longitude ?? 0,
      hasCoordinates: Boolean(loc.coordinates),
      uncertaintyRadiusKm: loc.uncertaintyRadiusKm,
      approximate: true,
      eligibleForPreciseMapQuery: false,
      provenance: loc.provenance,
      redactedPersonalAddress: loc.redactedPersonalAddress,
      conflictNote: loc.conflictNote ?? '',
      adminCodes: toProtoAdminCodes(loc.adminCodes),
      areas: [],
    };
  }

  if (loc.precision === 'multi_area') {
    const areas: IncidentArea[] = loc.areas.map((area) => ({
      name: area.name,
      countryCode: area.countryCode,
      precision: area.precision,
      latitude: area.coordinates?.latitude ?? 0,
      longitude: area.coordinates?.longitude ?? 0,
      hasCoordinates: Boolean(area.coordinates),
      uncertaintyRadiusKm: area.uncertaintyRadiusKm ?? 0,
      adminCodes: toProtoAdminCodes(area.adminCodes),
    }));
    return {
      precision: 'multi_area',
      renderMode: renderRule.renderMode,
      label: loc.label,
      countryCode: loc.countryCodes[0] ?? '',
      countryCodes: [...loc.countryCodes],
      latitude: 0,
      longitude: 0,
      hasCoordinates: false,
      uncertaintyRadiusKm: 0,
      approximate: true,
      eligibleForPreciseMapQuery: false,
      provenance: loc.provenance,
      redactedPersonalAddress: loc.redactedPersonalAddress,
      conflictNote: loc.conflictNote ?? '',
      areas,
    };
  }

  return {
    precision: 'unknown',
    renderMode: renderRule.renderMode,
    label: loc.label,
    countryCode: loc.countryCode ?? '',
    countryCodes: loc.countryCode ? [loc.countryCode] : [],
    latitude: 0,
    longitude: 0,
    hasCoordinates: false,
    uncertaintyRadiusKm: 0,
    approximate: true,
    eligibleForPreciseMapQuery: false,
    provenance: loc.provenance,
    redactedPersonalAddress: loc.redactedPersonalAddress,
    conflictNote: loc.conflictNote ?? '',
    areas: [],
  };
}

export function toProtoIncident(
  record: IncidentRecord,
  revokedUrls?: ReadonlySet<string>,
): Incident {
  const confidence = normalizeConfidenceForRead(record);
  const visibleSources = revokedUrls && revokedUrls.size > 0
    ? record.sources.filter((src) => !(src.originalUrl && revokedUrls.has(src.originalUrl)))
    : record.sources;
  const sourcesStripped = visibleSources.length !== record.sources.length;
  const visibleFamilies = sourcesStripped
    ? [...new Set(visibleSources.map((src) => src.publisherFamily))]
    : [...record.corroboration.families];
  const corroboration = sourcesStripped
    ? {
        independentFamilyCount: visibleFamilies.length,
        totalReportCount: visibleSources.length,
        families: visibleFamilies,
        hasOfficialConfirmation: visibleSources.some((src) => src.authority === 'official'),
        hasLowConfidenceOnly: visibleSources.length > 0 && visibleSources.every((src) => src.isLowConfidenceSignal),
      }
    : {
        independentFamilyCount: record.corroboration.independentFamilyCount,
        totalReportCount: record.corroboration.totalReportCount,
        families: visibleFamilies,
        hasOfficialConfirmation: record.corroboration.hasOfficialConfirmation,
        hasLowConfidenceOnly: record.corroboration.hasLowConfidenceOnly,
      };
  return {
    id: record.id,
    revision: record.revision,
    title: record.title,
    summary: record.summary,
    originalLanguage: record.originalLanguage,
    incidentClass: record.incidentClass,
    severity: record.severity,
    confidence,
    corroboration,
    impact: {
      evacuation: record.impact.evacuation,
      disruptedServices: [...record.impact.disruptedServices],
      closureArea: record.impact.closureArea,
      durationMinutes: record.impact.durationMinutes === 'unknown' ? -1 : record.impact.durationMinutes,
      affectedPopulation: record.impact.affectedPopulation === 'unknown' ? -1 : record.impact.affectedPopulation,
      fatalities: record.impact.casualties.fatalities === 'unknown' ? -1 : record.impact.casualties.fatalities,
      injuries: record.impact.casualties.injuries === 'unknown' ? -1 : record.impact.casualties.injuries,
    },
    lifecycle: record.lifecycle,
    timestamps: {
      occurredAt: record.timestamps.occurredAt ?? 0,
      firstSeenAt: record.timestamps.firstSeenAt,
      updatedAt: record.timestamps.updatedAt,
      resolvedAt: record.timestamps.resolvedAt ?? 0,
      withdrawnAt: record.timestamps.withdrawnAt ?? 0,
      expiresAt: record.timestamps.expiresAt ?? 0,
    },
    location: toProtoLocation(record),
    sources: visibleSources.map((src) => ({
      reportId: src.reportId,
      source: src.source,
      publisherFamily: src.publisherFamily,
      authority: src.authority,
      language: src.language,
      originalTitle: src.originalTitle,
      originalUrl: src.originalUrl ?? '',
      publishedAt: src.publishedAt,
      ingestedAt: src.ingestedAt,
      reportKind: src.reportKind,
      isLowConfidenceSignal: src.isLowConfidenceSignal,
    })),
    ...(record.tombstone
      ? {
          tombstone: {
            reason: record.tombstone.reason,
            at: record.tombstone.at,
            replacementIds: [...record.tombstone.replacementIds],
            note: record.tombstone.note,
          },
        }
      : {}),
  };
}

export function computeRetentionMeta(
  records: readonly IncidentRecord[],
  retentionDays: number,
  unavailableIntervals: readonly IncidentTimeInterval[],
  nowMs: number,
): IncidentRetentionMeta {
  let oldest = Number.POSITIVE_INFINITY;
  let newest = 0;
  for (const record of records) {
    const occurred = incidentEffectiveOccurrenceMs(record);
    if (occurred > 0 && occurred < oldest) oldest = occurred;
    if (record.timestamps.updatedAt > newest) newest = record.timestamps.updatedAt;
  }
  const oldestRetrievableAt = Number.isFinite(oldest) ? oldest : 0;
  const newestAvailableAt = newest;
  const measuredLagMs = newestAvailableAt > 0 ? Math.max(0, nowMs - newestAvailableAt) : 0;

  return {
    retentionDays: Math.max(1, Math.min(retentionDays, MAX_RETENTION_DAYS)),
    oldestRetrievableAt,
    newestAvailableAt,
    measuredLagMs,
    unavailableIntervals: [...unavailableIntervals],
  };
}

/**
 * Default Redis-backed IncidentDataSource aligned with:
 * - PR #12552 (`SerializedIncidentStore` at `incidents:public-safety:v1:store`)
 * - PR #12554 (`news:report-retention:v1:checkpoint:<hash>` and `seed-meta:news:eu-public-safety-reports`)
 * - Fail-closed operator URL revocations (`readRevokedUrlSet`)
 */
export class RedisIncidentDataSource implements IncidentDataSource {
  async loadSnapshot(_nowMs: number): Promise<IncidentStoreSnapshot> {
    const revoked = await readRevokedUrlSet();
    if (!revoked.readable) {
      return {
        records: [],
        revokedUrls: new Set(),
        restrictedIncidentIds: new Set(),
        sourceObservations: new Map(),
        retentionDays: 7,
        unavailableIntervals: [],
        storeUnavailable: true,
      };
    }

    const [rawStore, incidentSeedMeta, retentionSeedMeta, ...checkpoints] = await Promise.all([
      getCachedJson(INCIDENTS_STORE_REDIS_KEY, true).catch(() => null),
      getCachedJson(INCIDENTS_SEED_META_KEY, true).catch(() => null),
      getCachedJson(EU_PUBLIC_SAFETY_SEED_META_KEY, true).catch(() => null),
      ...EXPECTED_INCIDENT_SOURCES.map((src) =>
        getCachedJson(reportCheckpointKey(src.sourceId), true).catch(() => null),
      ),
    ]);

    const store = rawStore as SerializedIncidentStore | null;
    const records: readonly IncidentRecord[] = Array.isArray(store?.incidents) ? store.incidents : [];

    const sourceObservations = new Map<string, SourceCheckpointObservation>();
    const metaFallbackAt =
      (incidentSeedMeta as SeedMetaRecord | null)?.fetchedAt
      ?? (retentionSeedMeta as SeedMetaRecord | null)?.fetchedAt
      ?? null;

    for (let i = 0; i < EXPECTED_INCIDENT_SOURCES.length; i++) {
      const spec = EXPECTED_INCIDENT_SOURCES[i]!;
      const cp = checkpoints[i] as RetainedCheckpointRecord | null;
      if (cp && typeof cp === 'object') {
        sourceObservations.set(spec.sourceId, {
          sourceId: spec.sourceId,
          lastCheckAt: typeof cp.lastRunAt === 'number' ? cp.lastRunAt : null,
          lastSuccessAt: typeof cp.lastSuccessAt === 'number' ? cp.lastSuccessAt : null,
          lastUsableContentAt: typeof cp.lastPublishedAt === 'number' ? cp.lastPublishedAt : null,
          consecutiveFailures: typeof cp.consecutiveFailures === 'number' ? cp.consecutiveFailures : 0,
          lastErrorCode: cp.lastErrorCode ?? null,
        });
      } else if (metaFallbackAt !== null) {
        const latestSourceContent = records
          .flatMap((r) => r.sources)
          .filter((s) => s.source === spec.sourceId)
          .reduce((max, s) => Math.max(max, s.publishedAt), 0);
        sourceObservations.set(spec.sourceId, {
          sourceId: spec.sourceId,
          lastCheckAt: metaFallbackAt,
          lastSuccessAt: metaFallbackAt,
          lastUsableContentAt: latestSourceContent > 0 ? latestSourceContent : null,
          consecutiveFailures: 0,
        });
      }
    }

    const storeUnavailable = store === null || !Array.isArray(store.incidents);

    return {
      records,
      revokedUrls: revoked.urls,
      restrictedIncidentIds: new Set(),
      sourceObservations,
      retentionDays: 7,
      unavailableIntervals: [],
      storeUnavailable,
    };
  }
}

let activeDataSource: IncidentDataSource = new RedisIncidentDataSource();

export function getIncidentDataSource(): IncidentDataSource {
  return activeDataSource;
}

/** Test hook to inject an in-memory or fixture IncidentDataSource cleanly. */
export function setIncidentDataSource(source: IncidentDataSource): void {
  activeDataSource = source;
}

export function resetIncidentDataSource(): void {
  activeDataSource = new RedisIncidentDataSource();
}

import { publicIncidentSourceUrl } from '../tracker';
import { canonicalIncidentUrl } from '../../../../shared/incident-url';
import { redactPersonalAddress } from '../geolocate';
import { readRevokedUrlSet } from '../../../_shared/digest-revocations';
import { hashString } from '../../../_shared/hash';
import { runRedisPipeline } from '../../../_shared/redis';
import { unwrapEnvelope } from '../../../_shared/seed-envelope';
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

export interface LoadIncidentSnapshotOptions {
  readonly includeRecords?: boolean;
}

export interface IncidentDataSource {
  loadSnapshot(nowMs: number, options?: LoadIncidentSnapshotOptions): Promise<IncidentStoreSnapshot>;
}

interface RetainedCheckpointRecord {
  sourceId?: string;
  lastRunAt?: number;
  lastSuccessAt?: number | null;
  lastPublishedAt?: number | null;
  consecutiveFailures?: number;
  lastErrorCode?: string | null;
}

export function reportCheckpointKey(sourceId: string): string {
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
    title: redactPersonalAddress(record.title).sanitized,
    summary: redactPersonalAddress(record.summary).sanitized,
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
      originalTitle: redactPersonalAddress(src.originalTitle).sanitized,
      originalUrl: publicIncidentSourceUrl(src.originalUrl) ?? '',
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
            note: redactPersonalAddress(record.tombstone.note).sanitized,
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

const INCIDENTS_STORE_MAX_STALE_MS = 90 * 60_000;
const SNAPSHOT_MEMO_TTL_MS = 10_000;

interface MemoizedSnapshot {
  readonly snapshot: IncidentStoreSnapshot;
  readonly cachedAtWallMs: number;
  readonly snapshotNowMs: number;
}

let fullSnapshotMemo: MemoizedSnapshot | null = null;
let coverageSnapshotMemo: MemoizedSnapshot | null = null;

export function resetIncidentSnapshotMemoForTests(): void {
  fullSnapshotMemo = null;
  coverageSnapshotMemo = null;
}

function isMemoFresh(memo: MemoizedSnapshot | null, nowMs: number, wallNowMs: number): boolean {
  return memo !== null
    && wallNowMs - memo.cachedAtWallMs < SNAPSHOT_MEMO_TTL_MS
    && Math.abs(nowMs - memo.snapshotNowMs) < SNAPSHOT_MEMO_TTL_MS;
}

function parseCheckpointBatch(rawValues: unknown): Map<string, SourceCheckpointObservation> | null {
  if (!Array.isArray(rawValues) || rawValues.length !== EXPECTED_INCIDENT_SOURCES.length) {
    return null;
  }
  const sourceObservations = new Map<string, SourceCheckpointObservation>();
  for (let i = 0; i < EXPECTED_INCIDENT_SOURCES.length; i++) {
    const spec = EXPECTED_INCIDENT_SOURCES[i]!;
    const rawEntry = rawValues[i];
    if (typeof rawEntry !== 'string' || !rawEntry) continue;
    try {
      const cp = unwrapEnvelope(JSON.parse(rawEntry)).data as RetainedCheckpointRecord | null;
      if (cp && typeof cp === 'object') {
        sourceObservations.set(spec.sourceId, {
          sourceId: spec.sourceId,
          lastCheckAt: typeof cp.lastRunAt === 'number' ? cp.lastRunAt : null,
          lastSuccessAt: typeof cp.lastSuccessAt === 'number' ? cp.lastSuccessAt : null,
          lastUsableContentAt: typeof cp.lastPublishedAt === 'number' ? cp.lastPublishedAt : null,
          consecutiveFailures: typeof cp.consecutiveFailures === 'number' ? cp.consecutiveFailures : 0,
          lastErrorCode: cp.lastErrorCode ?? null,
        });
      }
    } catch {
      // Skip malformed individual checkpoint entry; source evaluates as failed.
    }
  }
  return sourceObservations;
}

function parseStorePayload(
  rawStore: unknown,
  nowMs: number,
): { readonly records: readonly IncidentRecord[]; readonly storeUnavailable: boolean } {
  if (typeof rawStore !== 'string' || !rawStore) {
    return { records: [], storeUnavailable: true };
  }
  try {
    const { _seed, data } = unwrapEnvelope(JSON.parse(rawStore));
    if (_seed && typeof _seed.fetchedAt === 'number' && nowMs - _seed.fetchedAt > INCIDENTS_STORE_MAX_STALE_MS) {
      return { records: [], storeUnavailable: true };
    }
    const store = data as Pick<SerializedIncidentStore, 'version' | 'incidents'> | null;
    if (!store || typeof store !== 'object' || !Array.isArray(store.incidents)) {
      return { records: [], storeUnavailable: true };
    }
    return { records: store.incidents, storeUnavailable: false };
  } catch {
    return { records: [], storeUnavailable: true };
  }
}

function isSeedMetaUnavailable(rawMeta: unknown, rawExists: unknown, nowMs: number): boolean {
  if (rawExists !== 1 || typeof rawMeta !== 'string' || !rawMeta) return true;
  try {
    const meta = unwrapEnvelope(JSON.parse(rawMeta)).data as { fetchedAt?: unknown } | null;
    if (!meta || typeof meta !== 'object' || typeof meta.fetchedAt !== 'number' || !Number.isFinite(meta.fetchedAt)) {
      return true;
    }
    return nowMs - meta.fetchedAt > INCIDENTS_STORE_MAX_STALE_MS;
  } catch {
    return true;
  }
}

/**
 * Default Redis-backed IncidentDataSource aligned with:
 * - PR #12552 (`SerializedIncidentStore` at `incidents:public-safety:v1:store`)
 * - PR #12554 (`news:report-retention:v1:checkpoint:<hash>` and `seed-meta:news:eu-public-safety-reports`)
 * - Fail-closed operator URL revocations (`readRevokedUrlSet`)
 */
export class RedisIncidentDataSource implements IncidentDataSource {
  async loadSnapshot(nowMs: number, options?: LoadIncidentSnapshotOptions): Promise<IncidentStoreSnapshot> {
    const includeRecords = options?.includeRecords ?? true;
    const wallNowMs = Date.now();
    if (includeRecords) {
      if (isMemoFresh(fullSnapshotMemo, nowMs, wallNowMs)) {
        return fullSnapshotMemo!.snapshot;
      }
    } else {
      if (isMemoFresh(fullSnapshotMemo, nowMs, wallNowMs)) {
        return fullSnapshotMemo!.snapshot;
      }
      if (isMemoFresh(coverageSnapshotMemo, nowMs, wallNowMs)) {
        return coverageSnapshotMemo!.snapshot;
      }
    }

    const revoked = await readRevokedUrlSet({ raw: true });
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

    // The incident store and ingest worker use raw Redis keys and strip
    // tracking parameters. Apply revocations before the next scheduled rebuild.
    const revokedUrls = new Set(revoked.urls);
    for (const url of revoked.urls) {
      try {
        revokedUrls.add(canonicalIncidentUrl(url));
      } catch {
        // Keep the original exact entry for non-HTTP or malformed operator input.
        continue;
      }
    }

    const checkpointKeys = EXPECTED_INCIDENT_SOURCES.map((src) => reportCheckpointKey(src.sourceId));

    if (!includeRecords) {
      const pipeline = await runRedisPipeline(
        [
          ['GET', INCIDENTS_SEED_META_KEY],
          ['EXISTS', INCIDENTS_STORE_REDIS_KEY],
          ['MGET', ...checkpointKeys],
        ],
        true,
      );
      const metaEntry = pipeline[0];
      const existsEntry = pipeline[1];
      const cpEntry = pipeline[2];
      const observations = pipeline.length === 3 && !cpEntry?.error
        ? parseCheckpointBatch(cpEntry?.result)
        : null;
      const storeUnavailable = pipeline.length !== 3
        || Boolean(metaEntry?.error)
        || Boolean(existsEntry?.error)
        || observations === null
        || isSeedMetaUnavailable(metaEntry?.result, existsEntry?.result, nowMs);

      const snapshot: IncidentStoreSnapshot = {
        records: [],
        revokedUrls,
        restrictedIncidentIds: new Set(),
        sourceObservations: observations ?? new Map(),
        retentionDays: 7,
        unavailableIntervals: [],
        storeUnavailable,
      };
      if (!storeUnavailable) {
        coverageSnapshotMemo = { snapshot, cachedAtWallMs: Date.now(), snapshotNowMs: nowMs };
      }
      return snapshot;
    }

    // Read the store via the 5s pipeline budget (preserving the {_seed, data} envelope
    // for staleness verification) and batch all checkpoint reads into one MGET.
    const [storePipeline, cpPipeline] = await Promise.all([
      runRedisPipeline([['GET', INCIDENTS_STORE_REDIS_KEY]], true),
      runRedisPipeline([['MGET', ...checkpointKeys]], true),
    ]);

    const storeEntry = storePipeline[0];
    const parsedStore = storePipeline.length === 1 && !storeEntry?.error
      ? parseStorePayload(storeEntry?.result, nowMs)
      : { records: [], storeUnavailable: true };

    const cpEntry = cpPipeline[0];
    const observations = cpPipeline.length === 1 && !cpEntry?.error
      ? parseCheckpointBatch(cpEntry?.result)
      : null;

    const storeUnavailable = parsedStore.storeUnavailable || observations === null;
    const snapshot: IncidentStoreSnapshot = {
      records: storeUnavailable ? [] : parsedStore.records,
      revokedUrls,
      restrictedIncidentIds: new Set(),
      sourceObservations: observations ?? new Map(),
      retentionDays: 7,
      unavailableIntervals: [],
      storeUnavailable,
    };
    if (!storeUnavailable) {
      fullSnapshotMemo = { snapshot, cachedAtWallMs: Date.now(), snapshotNowMs: nowMs };
    }
    return snapshot;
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
  resetIncidentSnapshotMemoForTests();
}

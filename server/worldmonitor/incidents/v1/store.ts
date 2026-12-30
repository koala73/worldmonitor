import { publicIncidentSourceUrl } from '../tracker';
import { canonicalIncidentUrl } from '../../../../shared/incident-url';
import { getEuPublicSafetySource, US_INCIDENT_SOURCES } from '../../../../shared/eu-public-safety-sources';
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
  type IncidentClass,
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
  extractIncidentCountryCodes,
  isRecordRevoked,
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
  lastPublishedAt?: number | null;
  lastSuccessAt?: number | null;
  gaps?: { from: number; to: number }[];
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

export function resetIncidentSnapshotMemoForTests(): void {
  fullSnapshotMemo = null;
}

function isMemoFresh(memo: MemoizedSnapshot | null, nowMs: number, wallNowMs: number): boolean {
  return memo !== null
    && wallNowMs - memo.cachedAtWallMs < SNAPSHOT_MEMO_TTL_MS
    && Math.abs(nowMs - memo.snapshotNowMs) < SNAPSHOT_MEMO_TTL_MS;
}

function hasRedistributionGrant(sourceId: string): boolean {
  return getEuPublicSafetySource(sourceId)?.rights?.commercialRedistribution === true
    || US_INCIDENT_SOURCES.some(s => s.sourceId === sourceId && s.rights.commercialRedistribution);
}

type SourceContent = Record<string, { publishedAt: number; url: string }>;
function parseCheckpointBatch(rawValues: unknown, content: SourceContent, revoked: ReadonlySet<string>,
  records: readonly IncidentRecord[], gaps: IncidentTimeInterval[], now: number): Map<string, SourceCheckpointObservation> | null {
  if (!Array.isArray(rawValues) || rawValues.length !== EXPECTED_INCIDENT_SOURCES.length) {
    return null;
  }
  // A recent weather article cannot establish local security coverage. Derive
  // per-class freshness from the same rights-filtered snapshot the caller sees.
  const located = new Map<string, Map<IncidentClass, number>>();
  for (const record of records) {
    if (record.tombstone || record.location.precision === 'unknown' || isRecordRevoked(record, revoked)) continue;
    for (const country of extractIncidentCountryCodes(record.location)) {
      for (const src of record.sources) {
        if (src.isLowConfidenceSignal || !(src.publishedAt > now - MAX_RETENTION_DAYS * 86_400_000 && src.publishedAt <= now)) continue;
        const key = country + ':' + src.source;
        const stamps = located.get(key) ?? new Map<IncidentClass, number>();
        stamps.set(record.incidentClass, Math.max(stamps.get(record.incidentClass) ?? 0, src.publishedAt));
        located.set(key, stamps);
      }
    }
  }
  const sourceObservations = new Map<string, SourceCheckpointObservation>();
  for (let i = 0; i < EXPECTED_INCIDENT_SOURCES.length; i++) {
    const spec = EXPECTED_INCIDENT_SOURCES[i]!;
    const rawEntry = rawValues[i];
    if (typeof rawEntry !== 'string' || !rawEntry) continue;
    try {
      const cp = unwrapEnvelope(JSON.parse(rawEntry)).data as RetainedCheckpointRecord | null;
      if (cp && typeof cp === 'object') {
        const latest = content[spec.sourceId];
        const gapStart = gaps.length;
        const cutoff = now - 7 * 86_400_000;
        for (const gap of Array.isArray(cp.gaps) ? cp.gaps : []) {
          if (!Number.isFinite(gap?.from) || !Number.isFinite(gap?.to)) continue;
          const from = Math.max(cutoff, gap.from);
          const to = Math.min(now, gap.to);
          if (to > from) gaps.push({ from, to, reason: `source_unavailable:${spec.sourceId}` });
        }
        // A successful check alone can mark an infrequent feed healthy.
        // Preserve historical gaps, but withhold coverage without a current grant.
        if (!hasRedistributionGrant(spec.sourceId)) continue;
        sourceObservations.set(spec.sourceId, {
          sourceId: spec.sourceId,
          ...(!spec.infrequentNoticeSource ? { locatedByClass: located.get(spec.country + ':' + spec.sourceId) ?? new Map() } : {}),
          ...(gaps.length > gapStart ? { missingIntervals: gaps.slice(gapStart) } : {}),
          lastCheckAt: typeof cp.lastRunAt === 'number' ? cp.lastRunAt : null,
          lastSuccessAt: typeof cp.lastSuccessAt === 'number' ? cp.lastSuccessAt : null,
          lastFeedPublishedAt: cp.lastPublishedAt ?? null,
          lastUsableContentAt: latest && typeof latest.url === 'string' && !revoked.has(latest.url)
            && Number.isFinite(latest.publishedAt) && latest.publishedAt <= now && latest.publishedAt > cutoff
            ? latest.publishedAt : null,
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

const GZIP_PAYLOAD_PREFIX = 'gz64:';
const MAX_DECODED_STORE_BYTES = 64 * 1024 * 1024;

async function decodeStoredJson(raw: string): Promise<unknown> {
  if (!raw.startsWith(GZIP_PAYLOAD_PREFIX)) return JSON.parse(raw);
  const binary = atob(raw.slice(GZIP_PAYLOAD_PREFIX.length));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const stream = new Response(bytes).body!.pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_DECODED_STORE_BYTES) {
        await reader.cancel();
        throw new Error('Decoded incident store exceeds limit');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(merged));
}

async function parseStorePayload(
  rawStore: unknown,
  nowMs: number,
): Promise<{ readonly records: readonly IncidentRecord[]; readonly storeUnavailable: boolean; content?: SourceContent }> {
  if (typeof rawStore !== 'string' || !rawStore) {
    return { records: [], storeUnavailable: true };
  }
  try {
    const { _seed, data } = unwrapEnvelope(await decodeStoredJson(rawStore));
    if (_seed && typeof _seed.fetchedAt === 'number' && nowMs - _seed.fetchedAt > INCIDENTS_STORE_MAX_STALE_MS) {
      return { records: [], storeUnavailable: true };
    }
    const store = data as (Pick<SerializedIncidentStore, 'version' | 'incidents'> & { contentBySource?: SourceContent }) | null;
    if (!store || typeof store !== 'object' || !Array.isArray(store.incidents)) {
      return { records: [], storeUnavailable: true };
    }
    // Retained reports can outlive their redistribution grant. A title or
    // summary can combine sources, so dropping only the attribution is unsafe.
    const records = store.incidents.filter((record: IncidentRecord) =>
      record.sources.length > 0 && record.sources.every(src => hasRedistributionGrant(src.source)));
    return { records, storeUnavailable: false, content: store.contentBySource };
  } catch {
    return { records: [], storeUnavailable: true };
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
    if (isMemoFresh(fullSnapshotMemo, nowMs, wallNowMs)) {
      const cached = fullSnapshotMemo!.snapshot;
      return includeRecords ? cached : { ...cached, records: [] };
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

    // Read the store via the 5s pipeline budget (preserving the {_seed, data} envelope
    // for staleness verification) and batch all checkpoint reads into one MGET.
    const [storePipeline, cpPipeline] = await Promise.all([
      runRedisPipeline([['GET', INCIDENTS_STORE_REDIS_KEY]], true),
      runRedisPipeline([['MGET', ...checkpointKeys]], true),
    ]);

    const storeEntry = storePipeline[0];
    const parsedStore = storePipeline.length === 1 && !storeEntry?.error
      ? await parseStorePayload(storeEntry?.result, nowMs)
      : { records: [], storeUnavailable: true };

    const unavailableIntervals: IncidentTimeInterval[] = [];
    const cpEntry = cpPipeline[0];
    const observations = cpPipeline.length === 1 && !cpEntry?.error
      ? parseCheckpointBatch(cpEntry?.result, parsedStore.content ?? {}, revokedUrls, parsedStore.records, unavailableIntervals, nowMs)
      : null;

    const storeUnavailable = parsedStore.storeUnavailable || observations === null;
    const snapshot: IncidentStoreSnapshot = {
      records: storeUnavailable ? [] : parsedStore.records,
      revokedUrls,
      restrictedIncidentIds: new Set(),
      sourceObservations: observations ?? new Map(),
      retentionDays: 7,
      unavailableIntervals,
      storeUnavailable,
    };
    if (!storeUnavailable) {
      fullSnapshotMemo = { snapshot, cachedAtWallMs: Date.now(), snapshotNowMs: nowMs };
    }
    return includeRecords ? snapshot : { ...snapshot, records: [] };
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

import { hashString } from '../../../_shared/hash';
import { ValidationError } from '../../../../src/generated/server/worldmonitor/incidents/v1/service_server';
import type { Incident, IncidentChange } from '../../../../src/generated/server/worldmonitor/incidents/v1/service_server';
import type { IncidentRecord } from '../schema';
import {
  computeAccessScopeHash,
  computeFilterHash,
  computeSyncFilterHash,
  incidentEffectiveOccurrenceMs,
  incidentSortTimeMs,
  matchIncident,
  type AccessScope,
  type NormalizedChangeFilter,
  type NormalizedIncidentFilter,
  type TimeField,
} from './filters';

export const SNAPSHOT_CURSOR_TTL_MS = 60 * 60 * 1000; // 1 hour
export const SYNC_CHECKPOINT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const TOKEN_INTEGRITY_SALT = 'wm-incidents-cursor-v1';

export interface SnapshotCursorPayload {
  readonly v: 1;
  readonly kind: 'snapshot';
  readonly filterHash: string;
  readonly accessHash: string;
  readonly snapshotAt: number;
  readonly timeField: TimeField;
  readonly lastTime: number;
  readonly lastUpdatedAt: number;
  readonly lastId: string;
  readonly expiresAt: number;
}

export interface SyncCheckpointPayload {
  readonly v: 1;
  readonly kind: 'sync';
  readonly filterHash: string;
  readonly accessHash: string;
  readonly watermarkUpdatedAt: number;
  readonly watermarkRevision: number;
  readonly watermarkId: string;
  readonly matchedIds: readonly string[];
  readonly issuedAt: number;
  readonly expiresAt: number;
}

type TokenPayload = SnapshotCursorPayload | SyncCheckpointPayload;

function toBase64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(encoded: string): string {
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (encoded.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

function tokenTag(bodyB64: string): string {
  return hashString(`${TOKEN_INTEGRITY_SALT}:${bodyB64}`);
}

export function encodeOpaqueToken(payload: TokenPayload): string {
  const bodyB64 = toBase64Url(JSON.stringify(payload));
  return `${bodyB64}.${tokenTag(bodyB64)}`;
}

export function decodeOpaqueToken(raw: string, field: 'cursor' | 'checkpoint'): TokenPayload {
  const trimmed = raw.trim();
  const dotIdx = trimmed.indexOf('.');
  if (dotIdx <= 0 || dotIdx === trimmed.length - 1 || trimmed.indexOf('.', dotIdx + 1) !== -1) {
    throw new ValidationError([{
      field,
      description: 'CURSOR_MALFORMED: opaque token is invalid; restart from list-incidents without a cursor',
    }]);
  }
  const bodyB64 = trimmed.slice(0, dotIdx);
  const sig = trimmed.slice(dotIdx + 1);
  if (tokenTag(bodyB64) !== sig) {
    throw new ValidationError([{
      field,
      description: 'CURSOR_MALFORMED: token integrity check failed; restart from list-incidents',
    }]);
  }
  try {
    const parsed = JSON.parse(fromBase64Url(bodyB64)) as TokenPayload;
    if (!parsed || parsed.v !== 1 || (parsed.kind !== 'snapshot' && parsed.kind !== 'sync')) {
      throw new Error('bad-version');
    }
    return parsed;
  } catch {
    throw new ValidationError([{
      field,
      description: 'CURSOR_MALFORMED: unable to decode token payload; restart from list-incidents',
    }]);
  }
}

export function verifySnapshotCursor(
  raw: string,
  filter: NormalizedIncidentFilter,
  accessScope: AccessScope,
  nowMs: number,
): SnapshotCursorPayload {
  const decoded = decodeOpaqueToken(raw, 'cursor');
  if (decoded.kind !== 'snapshot') {
    throw new ValidationError([{
      field: 'cursor',
      description: 'CURSOR_MALFORMED: expected a list-incidents snapshot cursor',
    }]);
  }
  if (nowMs > decoded.expiresAt) {
    throw new ValidationError([{
      field: 'cursor',
      description: 'CURSOR_EXPIRED: snapshot cursor expired; re-run list-incidents from page 1',
    }]);
  }
  const expectedFilterHash = computeFilterHash(filter);
  if (decoded.filterHash !== expectedFilterHash) {
    throw new ValidationError([{
      field: 'cursor',
      description: 'CURSOR_FILTER_MISMATCH: query filters differ from the cursor; keep filters identical or restart from page 1',
    }]);
  }
  const expectedAccessHash = computeAccessScopeHash(accessScope);
  if (decoded.accessHash !== expectedAccessHash) {
    throw new ValidationError([{
      field: 'cursor',
      description: 'CURSOR_ACCESS_MISMATCH: caller permissions changed since cursor was issued; restart from page 1',
    }]);
  }
  return decoded;
}

export function verifySyncCheckpoint(
  raw: string,
  filter: NormalizedChangeFilter,
  accessScope: AccessScope,
  nowMs: number,
): SyncCheckpointPayload {
  const decoded = decodeOpaqueToken(raw, 'checkpoint');
  if (decoded.kind !== 'sync') {
    throw new ValidationError([{
      field: 'checkpoint',
      description: 'CURSOR_MALFORMED: expected a sync_checkpoint token',
    }]);
  }
  if (nowMs > decoded.expiresAt) {
    throw new ValidationError([{
      field: 'checkpoint',
      description: 'CURSOR_EXPIRED: sync checkpoint expired; re-bootstrap via list-incidents',
    }]);
  }
  const expectedFilterHash = computeSyncFilterHash(filter);
  if (decoded.filterHash !== expectedFilterHash) {
    throw new ValidationError([{
      field: 'checkpoint',
      description: 'CURSOR_FILTER_MISMATCH: filters do not match sync checkpoint; re-bootstrap via list-incidents',
    }]);
  }
  const expectedAccessHash = computeAccessScopeHash(accessScope);
  if (decoded.accessHash !== expectedAccessHash) {
    throw new ValidationError([{
      field: 'checkpoint',
      description: 'CURSOR_ACCESS_MISMATCH: caller permissions changed since checkpoint was issued; re-bootstrap via list-incidents',
    }]);
  }
  return decoded;
}

/**
 * Deterministic descending order for snapshot pagination:
 * (primaryTime DESC, updatedAt DESC, id ASC).
 */
export function compareSnapshotOrder(a: IncidentRecord, b: IncidentRecord, timeField: TimeField): number {
  const ta = incidentSortTimeMs(a, timeField);
  const tb = incidentSortTimeMs(b, timeField);
  if (tb !== ta) return tb - ta;
  if (b.timestamps.updatedAt !== a.timestamps.updatedAt) {
    return b.timestamps.updatedAt - a.timestamps.updatedAt;
  }
  return a.id.localeCompare(b.id);
}

function isAfterSnapshotCursor(record: IncidentRecord, cursor: SnapshotCursorPayload): boolean {
  const t = incidentSortTimeMs(record, cursor.timeField);
  if (t < cursor.lastTime) return true;
  if (t > cursor.lastTime) return false;
  if (record.timestamps.updatedAt < cursor.lastUpdatedAt) return true;
  if (record.timestamps.updatedAt > cursor.lastUpdatedAt) return false;
  return record.id.localeCompare(cursor.lastId) > 0;
}

export interface SnapshotPaginationResult {
  readonly pageRecords: readonly IncidentRecord[];
  readonly totalMatched: number;
  readonly hasMore: boolean;
  readonly nextCursor: string;
  readonly syncCheckpoint: string;
  readonly snapshotAt: number;
}

/**
 * Paginates matched incidents deterministically using keyset continuation bound
 * to the snapshot watermark, filter hash, and caller access scope.
 *
 * Freezing `snapshotAt` ensures late arrivals after the snapshot starts do not
 * perturb pages in progress; they are delivered cleanly when the caller resumes
 * via `syncCheckpoint` on `list-incident-changes`.
 */
export function paginateIncidentsSnapshot(
  matchedRecords: readonly IncidentRecord[],
  filter: NormalizedIncidentFilter,
  accessScope: AccessScope,
  nowMs: number,
  activeCursor: SnapshotCursorPayload | null,
): SnapshotPaginationResult {
  const snapshotAt = activeCursor ? activeCursor.snapshotAt : nowMs;
  const frozen = matchedRecords
    .filter((record) => record.timestamps.firstSeenAt <= snapshotAt)
    .sort((a, b) => compareSnapshotOrder(a, b, filter.timeField));

  const remaining = activeCursor
    ? frozen.filter((record) => isAfterSnapshotCursor(record, activeCursor))
    : frozen;

  const pageRecords = remaining.slice(0, filter.pageSize);
  const hasMore = remaining.length > filter.pageSize;

  const filterHash = computeFilterHash(filter);
  const accessHash = computeAccessScopeHash(accessScope);

  let nextCursor = '';
  if (hasMore && pageRecords.length > 0) {
    const last = pageRecords[pageRecords.length - 1]!;
    nextCursor = encodeOpaqueToken({
      v: 1,
      kind: 'snapshot',
      filterHash,
      accessHash,
      snapshotAt,
      timeField: filter.timeField,
      lastTime: incidentSortTimeMs(last, filter.timeField),
      lastUpdatedAt: last.timestamps.updatedAt,
      lastId: last.id,
      expiresAt: nowMs + SNAPSHOT_CURSOR_TTL_MS,
    });
  }

  let watermarkUpdatedAt = 0;
  let watermarkRevision = 0;
  let watermarkId = '';
  for (const record of frozen) {
    const u = record.timestamps.updatedAt;
    if (
      u > watermarkUpdatedAt
      || (u === watermarkUpdatedAt && record.revision > watermarkRevision)
      || (u === watermarkUpdatedAt && record.revision === watermarkRevision && record.id.localeCompare(watermarkId) > 0)
    ) {
      watermarkUpdatedAt = u;
      watermarkRevision = record.revision;
      watermarkId = record.id;
    }
  }
  if (watermarkUpdatedAt === 0) {
    watermarkUpdatedAt = snapshotAt;
  }

  const syncCheckpoint = encodeOpaqueToken({
    v: 1,
    kind: 'sync',
    filterHash: computeSyncFilterHash(filter),
    accessHash,
    watermarkUpdatedAt,
    watermarkRevision,
    watermarkId,
    matchedIds: frozen.map((r) => r.id).sort(),
    issuedAt: snapshotAt,
    expiresAt: nowMs + SYNC_CHECKPOINT_TTL_MS,
  });

  return {
    pageRecords,
    totalMatched: frozen.length,
    hasMore,
    nextCursor,
    syncCheckpoint,
    snapshotAt,
  };
}

interface InternalChange {
  readonly changeType: 'upsert' | 'withdrawn' | 'removed';
  readonly incidentId: string;
  readonly revision: number;
  readonly changeKind: string;
  readonly occurredAt: number;
  readonly updatedAt: number;
  readonly reason: string;
  readonly replacementIds: string[];
  readonly record: IncidentRecord | null;
}

function isAfterSyncWatermark(
  updatedAt: number,
  revision: number,
  id: string,
  cp: SyncCheckpointPayload,
): boolean {
  if (updatedAt > cp.watermarkUpdatedAt) return true;
  if (updatedAt < cp.watermarkUpdatedAt) return false;
  if (revision > cp.watermarkRevision) return true;
  if (revision < cp.watermarkRevision) return false;
  return id.localeCompare(cp.watermarkId) > 0;
}

function latestChangeKind(record: IncidentRecord): string {
  const last = record.history[record.history.length - 1];
  return last?.changeKind ?? 'updated';
}

export interface IncrementalChangesResult {
  readonly changes: IncidentChange[];
  readonly nextCheckpoint: string;
  readonly hasMore: boolean;
  readonly caughtUp: boolean;
  readonly snapshotAt: number;
}

/**
 * Computes ordered incremental deltas from a verified `SyncCheckpointPayload`.
 *
 * Ordering: `(updatedAt ASC, revision ASC, incidentId ASC)` so applying changes
 * sequentially converges to the exact same final state as a fresh `list-incidents`
 * snapshot, including across equal timestamps, late arrivals, moved pins,
 * withdrawals, revocations, repeated pages, and client restarts.
 */
export function computeIncidentChanges(
  allRecords: readonly IncidentRecord[],
  checkpoint: SyncCheckpointPayload,
  filter: NormalizedChangeFilter,
  accessScope: AccessScope,
  revokedUrls: ReadonlySet<string>,
  restrictedIncidentIds: ReadonlySet<string> | undefined,
  toProto: (record: IncidentRecord) => Incident,
  nowMs: number,
): IncrementalChangesResult {
  const knownIds = new Set(checkpoint.matchedIds);
  const byId = new Map<string, IncidentRecord>();
  for (const rec of allRecords) {
    byId.set(rec.id, rec);
  }

  const deltas: InternalChange[] = [];

  for (const record of allRecords) {
    const wasMatched = knownIds.has(record.id);
    const match = matchIncident(record, filter, accessScope, revokedUrls, restrictedIncidentIds);

    if (match.matched) {
      const isNewToFilter = !wasMatched;
      const isUpdatedAfterWatermark = isAfterSyncWatermark(
        record.timestamps.updatedAt,
        record.revision,
        record.id,
        checkpoint,
      );
      if (isNewToFilter || isUpdatedAfterWatermark) {
        deltas.push({
          changeType: record.lifecycle === 'withdrawn' ? 'withdrawn' : 'upsert',
          incidentId: record.id,
          revision: record.revision,
          changeKind: isNewToFilter && record.revision === 1 ? 'created' : latestChangeKind(record),
          occurredAt: incidentEffectiveOccurrenceMs(record),
          updatedAt: record.timestamps.updatedAt,
          reason: isNewToFilter ? 'entered_filter' : latestChangeKind(record),
          replacementIds: record.tombstone ? [...record.tombstone.replacementIds] : [],
          record,
        });
      }
      continue;
    }

    if (wasMatched) {
      const isProhibited = match.reason === 'revoked' || match.reason === 'restricted_rights';
      if (!isProhibited && (record.lifecycle === 'withdrawn' || record.tombstone)) {
        deltas.push({
          changeType: 'withdrawn',
          incidentId: record.id,
          revision: record.revision,
          changeKind: record.tombstone?.reason === 'merged'
            ? 'merged'
            : record.tombstone?.reason === 'split'
              ? 'split'
              : 'withdrawn',
          occurredAt: incidentEffectiveOccurrenceMs(record),
          updatedAt: record.timestamps.updatedAt,
          reason: record.tombstone?.note ?? 'withdrawn',
          replacementIds: record.tombstone ? [...record.tombstone.replacementIds] : [],
          record,
        });
      } else {
        deltas.push({
          changeType: 'removed',
          incidentId: record.id,
          revision: record.revision,
          changeKind: 'filter_exit',
          occurredAt: incidentEffectiveOccurrenceMs(record),
          updatedAt: Math.max(record.timestamps.updatedAt, checkpoint.watermarkUpdatedAt),
          reason: isProhibited ? match.reason : `left_filter:${match.reason}`,
          replacementIds: record.tombstone ? [...record.tombstone.replacementIds] : [],
          // Never attach restricted/revoked or filter-exit payloads on removal.
          record: null,
        });
      }
    }
  }

  // Handle records that disappeared completely from the backing store (e.g., retention prune).
  for (const prevId of checkpoint.matchedIds) {
    if (!byId.has(prevId)) {
      deltas.push({
        changeType: 'removed',
        incidentId: prevId,
        revision: 0,
        changeKind: 'tombstoned',
        occurredAt: 0,
        updatedAt: Math.max(nowMs, checkpoint.watermarkUpdatedAt),
        reason: 'expired_or_purged',
        replacementIds: [],
        record: null,
      });
    }
  }

  deltas.sort(
    (a, b) =>
      a.updatedAt - b.updatedAt
      || a.revision - b.revision
      || a.incidentId.localeCompare(b.incidentId),
  );

  const page = deltas.slice(0, filter.pageSize);
  const hasMore = deltas.length > filter.pageSize;

  // Advance matchedIds and watermark strictly for the delivered page so replay/restart is lossless.
  const nextMatchedSet = new Set(checkpoint.matchedIds);
  let nextWatermarkUpdatedAt = checkpoint.watermarkUpdatedAt;
  let nextWatermarkRevision = checkpoint.watermarkRevision;
  let nextWatermarkId = checkpoint.watermarkId;

  for (const delta of page) {
    if (delta.changeType === 'upsert') {
      nextMatchedSet.add(delta.incidentId);
    } else if (delta.changeType === 'removed') {
      nextMatchedSet.delete(delta.incidentId);
    } else if (delta.changeType === 'withdrawn') {
      if (filter.statuses.includes('withdrawn')) {
        nextMatchedSet.add(delta.incidentId);
      } else {
        nextMatchedSet.delete(delta.incidentId);
      }
    }
    if (
      delta.updatedAt > nextWatermarkUpdatedAt
      || (delta.updatedAt === nextWatermarkUpdatedAt && delta.revision > nextWatermarkRevision)
      || (
        delta.updatedAt === nextWatermarkUpdatedAt
        && delta.revision === nextWatermarkRevision
        && delta.incidentId.localeCompare(nextWatermarkId) > 0
      )
    ) {
      nextWatermarkUpdatedAt = delta.updatedAt;
      nextWatermarkRevision = delta.revision;
      nextWatermarkId = delta.incidentId;
    }
  }

  const nextCheckpoint = encodeOpaqueToken({
    v: 1,
    kind: 'sync',
    filterHash: checkpoint.filterHash,
    accessHash: checkpoint.accessHash,
    watermarkUpdatedAt: nextWatermarkUpdatedAt,
    watermarkRevision: nextWatermarkRevision,
    watermarkId: nextWatermarkId,
    matchedIds: [...nextMatchedSet].sort(),
    issuedAt: nowMs,
    expiresAt: nowMs + SYNC_CHECKPOINT_TTL_MS,
  });

  const protoChanges: IncidentChange[] = page.map((delta) => ({
    changeType: delta.changeType,
    incidentId: delta.incidentId,
    revision: delta.revision,
    changeKind: delta.changeKind,
    occurredAt: delta.occurredAt,
    updatedAt: delta.updatedAt,
    reason: delta.reason,
    replacementIds: delta.replacementIds,
    ...(delta.record ? { incident: toProto(delta.record) } : {}),
  }));

  return {
    changes: protoChanges,
    nextCheckpoint,
    hasMore,
    caughtUp: !hasMore,
    snapshotAt: nowMs,
  };
}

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
export const MAX_CHECKPOINT_TOKEN_LENGTH = 8192;
const EXACT_MATCHED_IDS_LIMIT = 80;
const HASHED_MATCHED_IDS_LIMIT = 500;
const TOKEN_SIGNING_DOMAIN = 'wm-incidents-cursor-v1';

export interface SnapshotCursorPayload {
  readonly v: 1;
  readonly kind: 'snapshot';
  readonly filterHash: string;
  readonly accessHash: string;
  readonly snapshotAt: number;
  readonly fromMs: number;
  readonly toMs: number;
  readonly hasExplicitFrom: boolean;
  readonly hasExplicitTo: boolean;
  readonly timeField: TimeField;
  readonly lastTime: number;
  readonly lastUpdatedAt: number;
  readonly lastId: string;
  readonly snapshotWatermarkUpdatedAt: number;
  readonly snapshotWatermarkRevision: number;
  readonly snapshotWatermarkId: string;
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
  readonly timeField?: TimeField;
  readonly fromMs?: number;
  readonly toMs?: number;
  readonly matchedIds?: readonly string[];
  readonly matchedHashes?: string;
  readonly membershipTruncated?: boolean;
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

function bytesToBase64Url(bytes: Uint8Array): string {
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

function resolveTokenSigningSecret(): string {
  const env = typeof process !== 'undefined' && process.env ? process.env : undefined;
  return (
    env?.INCIDENTS_CURSOR_SECRET
    || env?.WORLDMONITOR_API_SECRET
    || env?.CONVEX_SERVER_SHARED_SECRET
    || env?.UPSTASH_REDIS_REST_TOKEN
    || 'wm-incidents-dev-cursor-secret-v1'
  );
}

let cachedKeySecret = '';
let cachedHmacKey: Promise<CryptoKey> | null = null;

function getHmacKey(): Promise<CryptoKey> {
  const secret = resolveTokenSigningSecret();
  if (cachedHmacKey && cachedKeySecret === secret) {
    return cachedHmacKey;
  }
  cachedKeySecret = secret;
  cachedHmacKey = crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(`${TOKEN_SIGNING_DOMAIN}:${secret}`),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return cachedHmacKey;
}

async function signTokenBody(bodyB64: string): Promise<string> {
  const key = await getHmacKey();
  const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(bodyB64));
  return bytesToBase64Url(new Uint8Array(sigBuf));
}

function timingSafeEqualStrings(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function encodeMembership(ids: readonly string[]): {
  matchedIds?: readonly string[];
  matchedHashes?: string;
  membershipTruncated?: boolean;
} {
  const sorted = [...new Set(ids)].sort();
  if (sorted.length <= EXACT_MATCHED_IDS_LIMIT) {
    return { matchedIds: sorted };
  }
  if (sorted.length <= HASHED_MATCHED_IDS_LIMIT) {
    return { matchedHashes: sorted.map((id) => hashString(id)).join(',') };
  }
  return { membershipTruncated: true };
}

export async function encodeOpaqueToken(payload: TokenPayload): Promise<string> {
  const bodyB64 = toBase64Url(JSON.stringify(payload));
  const sig = await signTokenBody(bodyB64);
  return `${bodyB64}.${sig}`;
}

export async function decodeOpaqueToken(raw: string, field: 'cursor' | 'checkpoint'): Promise<TokenPayload> {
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
  const expectedSig = await signTokenBody(bodyB64);
  if (!timingSafeEqualStrings(expectedSig, sig)) {
    throw new ValidationError([{
      field,
      description: 'CURSOR_MALFORMED: token signature verification failed; restart from list-incidents',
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

export async function decodeSnapshotCursor(raw: string): Promise<SnapshotCursorPayload> {
  const decoded = await decodeOpaqueToken(raw, 'cursor');
  if (decoded.kind !== 'snapshot') {
    throw new ValidationError([{
      field: 'cursor',
      description: 'CURSOR_MALFORMED: expected a list-incidents snapshot cursor',
    }]);
  }
  return decoded;
}

export async function verifySnapshotCursor(
  rawOrDecoded: string | SnapshotCursorPayload,
  filter: NormalizedIncidentFilter,
  accessScope: AccessScope,
  nowMs: number,
): Promise<SnapshotCursorPayload> {
  const decoded = typeof rawOrDecoded === 'string'
    ? await decodeSnapshotCursor(rawOrDecoded)
    : rawOrDecoded;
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

export async function verifySyncCheckpoint(
  raw: string,
  filter: NormalizedChangeFilter,
  accessScope: AccessScope,
  nowMs: number,
): Promise<SyncCheckpointPayload> {
  const decoded = await decodeOpaqueToken(raw, 'checkpoint');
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
 * Freezing `snapshotAt` and the initial `snapshotWatermark` ensures late arrivals
 * and mid-pagination updates never get silently skipped or advance the sync baseline
 * past revisions the client has not received; they are delivered cleanly when the
 * caller resumes via `syncCheckpoint` on `list-incident-changes`.
 */
export async function paginateIncidentsSnapshot(
  matchedRecords: readonly IncidentRecord[],
  filter: NormalizedIncidentFilter,
  accessScope: AccessScope,
  nowMs: number,
  activeCursor: SnapshotCursorPayload | null,
): Promise<SnapshotPaginationResult> {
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

  let watermarkUpdatedAt: number;
  let watermarkRevision: number;
  let watermarkId: string;
  if (activeCursor) {
    watermarkUpdatedAt = activeCursor.snapshotWatermarkUpdatedAt;
    watermarkRevision = activeCursor.snapshotWatermarkRevision;
    watermarkId = activeCursor.snapshotWatermarkId;
  } else {
    watermarkUpdatedAt = 0;
    watermarkRevision = 0;
    watermarkId = '';
    for (const record of frozen) {
      const u = record.timestamps.updatedAt;
      if (u > snapshotAt) continue;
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
  }

  let nextCursor = '';
  if (hasMore && pageRecords.length > 0) {
    const last = pageRecords[pageRecords.length - 1]!;
    nextCursor = await encodeOpaqueToken({
      v: 1,
      kind: 'snapshot',
      filterHash,
      accessHash,
      snapshotAt,
      fromMs: filter.from,
      toMs: filter.to,
      hasExplicitFrom: filter.hasExplicitFrom,
      hasExplicitTo: filter.hasExplicitTo,
      timeField: filter.timeField,
      lastTime: incidentSortTimeMs(last, filter.timeField),
      lastUpdatedAt: last.timestamps.updatedAt,
      lastId: last.id,
      snapshotWatermarkUpdatedAt: watermarkUpdatedAt,
      snapshotWatermarkRevision: watermarkRevision,
      snapshotWatermarkId: watermarkId,
      expiresAt: nowMs + SNAPSHOT_CURSOR_TTL_MS,
    });
  }

  const membership = encodeMembership(frozen.map((r) => r.id));

  const syncCheckpoint = await encodeOpaqueToken({
    v: 1,
    kind: 'sync',
    filterHash: computeSyncFilterHash(filter),
    accessHash,
    watermarkUpdatedAt,
    watermarkRevision,
    watermarkId,
    timeField: filter.timeField,
    ...(filter.hasExplicitFrom ? { fromMs: filter.from } : {}),
    ...(filter.hasExplicitTo ? { toMs: filter.to } : {}),
    ...membership,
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
export async function computeIncidentChanges(
  allRecords: readonly IncidentRecord[],
  checkpoint: SyncCheckpointPayload,
  filter: NormalizedChangeFilter,
  accessScope: AccessScope,
  revokedUrls: ReadonlySet<string>,
  restrictedIncidentIds: ReadonlySet<string> | undefined,
  toProto: (record: IncidentRecord) => Incident,
  nowMs: number,
): Promise<IncrementalChangesResult> {
  const exactKnownIds = checkpoint.matchedIds ? new Set(checkpoint.matchedIds) : null;
  const knownHashes = checkpoint.matchedHashes
    ? new Set(checkpoint.matchedHashes.split(',').filter(Boolean))
    : null;

  const wasPreviouslyMatched = (record: IncidentRecord): boolean => {
    if (exactKnownIds !== null) return exactKnownIds.has(record.id);
    if (knownHashes !== null) return knownHashes.has(hashString(record.id));
    // Truncated fallback (>500 IDs): treat pre-watermark records as potentially previously matched.
    return record.timestamps.firstSeenAt <= checkpoint.watermarkUpdatedAt;
  };

  const effectiveFilter = {
    ...filter,
    ...(checkpoint.timeField ? { timeField: checkpoint.timeField } : {}),
    ...(checkpoint.fromMs !== undefined ? { from: checkpoint.fromMs } : {}),
    ...(checkpoint.toMs !== undefined ? { to: checkpoint.toMs } : {}),
  };

  const byId = new Map<string, IncidentRecord>();
  const currentMatchedIds: string[] = [];
  for (const rec of allRecords) {
    byId.set(rec.id, rec);
  }

  const deltas: InternalChange[] = [];

  for (const record of allRecords) {
    const wasMatched = wasPreviouslyMatched(record);
    const match = matchIncident(record, effectiveFilter, accessScope, revokedUrls, restrictedIncidentIds);

    if (match.matched) {
      currentMatchedIds.push(record.id);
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

    const isProhibited = match.reason === 'revoked' || match.reason === 'restricted_rights';
    // Truncated (>500 IDs) checkpoints have unknown membership; never guess previous
    // delivery or emit per-record removal deltas that could disclose out-of-filter IDs.
    const shouldEmitExit = (exactKnownIds !== null || knownHashes !== null) && wasMatched;

    if (shouldEmitExit) {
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
  if (checkpoint.matchedIds) {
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
  }

  deltas.sort(
    (a, b) =>
      a.updatedAt - b.updatedAt
      || a.revision - b.revision
      || a.incidentId.localeCompare(b.incidentId),
  );

  const page = deltas.slice(0, filter.pageSize);
  const hasMore = deltas.length > filter.pageSize;

  let nextWatermarkUpdatedAt = checkpoint.watermarkUpdatedAt;
  let nextWatermarkRevision = checkpoint.watermarkRevision;
  let nextWatermarkId = checkpoint.watermarkId;

  const nextMatchedIdSet = exactKnownIds ? new Set(exactKnownIds) : null;
  const nextMatchedHashSet = knownHashes ? new Set(knownHashes) : null;

  for (const delta of page) {
    if (delta.changeType === 'upsert') {
      nextMatchedIdSet?.add(delta.incidentId);
      nextMatchedHashSet?.add(hashString(delta.incidentId));
    } else if (delta.changeType === 'removed') {
      nextMatchedIdSet?.delete(delta.incidentId);
      nextMatchedHashSet?.delete(hashString(delta.incidentId));
    } else if (delta.changeType === 'withdrawn') {
      if (filter.statuses.includes('withdrawn')) {
        nextMatchedIdSet?.add(delta.incidentId);
        nextMatchedHashSet?.add(hashString(delta.incidentId));
      } else {
        nextMatchedIdSet?.delete(delta.incidentId);
        nextMatchedHashSet?.delete(hashString(delta.incidentId));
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

  let nextMembership: {
    matchedIds?: readonly string[];
    matchedHashes?: string;
    membershipTruncated?: boolean;
  };
  if (!hasMore) {
    nextMembership = encodeMembership(currentMatchedIds);
  } else if (nextMatchedIdSet !== null) {
    nextMembership = encodeMembership([...nextMatchedIdSet]);
  } else if (nextMatchedHashSet !== null) {
    nextMembership = nextMatchedHashSet.size <= HASHED_MATCHED_IDS_LIMIT
      ? { matchedHashes: [...nextMatchedHashSet].sort().join(',') }
      : { membershipTruncated: true };
  } else {
    nextMembership = { membershipTruncated: true };
  }

  const nextCheckpoint = await encodeOpaqueToken({
    v: 1,
    kind: 'sync',
    filterHash: checkpoint.filterHash,
    accessHash: checkpoint.accessHash,
    watermarkUpdatedAt: nextWatermarkUpdatedAt,
    watermarkRevision: nextWatermarkRevision,
    watermarkId: nextWatermarkId,
    ...(checkpoint.timeField ? { timeField: checkpoint.timeField } : {}),
    ...(checkpoint.fromMs !== undefined ? { fromMs: checkpoint.fromMs } : {}),
    ...(checkpoint.toMs !== undefined ? { toMs: checkpoint.toMs } : {}),
    ...nextMembership,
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

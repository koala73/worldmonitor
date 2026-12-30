import { readCachedJson, runRedisPipeline } from '../../../_shared/redis';
import { ValidationError } from '../../../../src/generated/server/worldmonitor/incidents/v1/service_server';
import type { Incident, IncidentChange } from '../../../../src/generated/server/worldmonitor/incidents/v1/service_server';
import type { IncidentRecord } from '../schema';
import {
  DEFAULT_WINDOW_DAYS,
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
const MAX_SNAPSHOT_TOKEN_LENGTH = 4096;
const MEMBERSHIP_PREFIX = 'incidents:membership:v1:';
type Member = readonly [id: string, revision: number, updatedAt?: number, hiddenSources?: string];
type Membership = { members: readonly Member[] } | { compressed: string } | { key: string };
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
  readonly offset: number;
  readonly membership: Membership;
  readonly snapshotWatermarkUpdatedAt: number;
  readonly snapshotWatermarkRevision: number;
  readonly snapshotWatermarkId: string;
  readonly expiresAt: number;
}

export interface SyncCheckpointPayload {
  // Only webhook subscriptions need to distinguish repeat membership transitions.
  readonly webhookSequence?: number;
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
  readonly membership?: Membership;
  readonly deliveredThrough?: number;
  // Legacy webhook bootstrap payloads have no timeField or per-record revisions.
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

const ephemeralSecret = crypto.randomUUID();

function isTestEnvironment(env: NodeJS.ProcessEnv | undefined): boolean {
  if (env?.NODE_ENV === 'production') return false;
  if (env?.NODE_ENV === 'test' || Boolean(env?.NODE_TEST_CONTEXT)) return true;
  if (env?.NODE_ENV && env.NODE_ENV !== 'test') return false;
  return typeof process !== 'undefined'
    && Array.isArray(process.execArgv)
    && process.execArgv.some((arg) => arg === '--test');
}

function resolveTokenSigningSecret(): string {
  const env = typeof process !== 'undefined' && process.env ? process.env : undefined;
  const configured = env?.INCIDENTS_CURSOR_SECRET?.trim();
  if (configured) return configured;
  if (isTestEnvironment(env)) return ephemeralSecret;
  throw new Error('INCIDENTS_CURSOR_SECRET is required');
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

function member(record: IncidentRecord, revokedUrls: ReadonlySet<string>): Member {
  // Include updatedAt (highly compressible across a window) plus hidden source positions so
  // rebuilt records with a reset revision and partial revocations always emit upserts.
  const hidden = revokedUrls.size
    ? record.sources.flatMap((source, index) => source.originalUrl && revokedUrls.has(source.originalUrl) ? [index] : []).join(',')
    : '';
  return hidden
    ? [record.id, record.revision, record.timestamps.updatedAt, hidden]
    : [record.id, record.revision, record.timestamps.updatedAt];
}

// Webhook subscriptions share this exact baseline but have no snapshot time bounds.
export function encodeIncidentMembership(records: readonly IncidentRecord[], revokedUrls: ReadonlySet<string>, accessScope: AccessScope): Promise<Membership> {
  return encodeMembership(records.map(record => member(record, revokedUrls)), accessScope);
}

async function membershipKey(json: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(json));
  return MEMBERSHIP_PREFIX + bytesToBase64Url(new Uint8Array(digest));
}

const MAX_MEMBERSHIP_BYTES = 256 * 1024;

async function encodeMembership(members: readonly Member[], accessScope: AccessScope): Promise<Membership> {
  const json = JSON.stringify(members);
  // Reserve room for both cursor envelopes, including base64 expansion and HMAC.
  const size = new TextEncoder().encode(json).length;
  if (size > MAX_MEMBERSHIP_BYTES) {
    throw new ValidationError([{ field: 'filter', description: 'Incident selection too large. Narrow the area or time range.' }]);
  }
  if (size <= 1800) return { members };
  const stream = new Response(json).body!.pipeThrough(new CompressionStream('gzip'));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  if (bytes.length <= 1350) return { compressed: btoa(String.fromCharCode(...bytes)) };

  const key = await membershipKey(json);
  // One extra hour permits reuse without extending the lifetime of old keys indefinitely.
  const ttl = SYNC_CHECKPOINT_TTL_MS / 1000;
  const [existing] = await runRedisPipeline([['TTL', key]]);
  if (typeof existing?.result !== 'number') throw new Error('Unable to persist incident checkpoint membership');
  if (existing.result > ttl) return { key };

  // Charge new or renewed state before writing. Concurrent misses can overcharge,
  // but cannot exceed the 4 MiB hourly allocation for this authenticated principal.
  const budget = await membershipKey(JSON.stringify(['budget', accessScope.principalScope, Math.floor(Date.now() / 3600000)]));
  const [used, expiry] = await runRedisPipeline([['INCRBY', budget, size], ['EXPIRE', budget, 7200]]);
  if (typeof used?.result !== 'number' || expiry?.result !== 1) throw new Error('Unable to persist incident checkpoint membership');
  if (used.result > 4 * 1024 * 1024) {
    throw new ValidationError([{ field: 'filter', description: 'Hourly incident checkpoint storage limit reached. Narrow the selection or retry next hour.' }]);
  }
  const [write] = await runRedisPipeline([['SET', key, json, 'EX', String(ttl + 3600)]]);
  if (write?.result !== 'OK' || write.error) {
    throw new Error('Unable to persist incident checkpoint membership');
  }
  return { key };
}

function restart(field: 'cursor' | 'checkpoint'): never {
  throw new ValidationError([{
    field,
    description: 'CURSOR_EXPIRED: exact membership unavailable; re-bootstrap via list-incidents',
  }]);
}

async function readMembership(state: Membership, field: 'cursor' | 'checkpoint'): Promise<readonly Member[]> {
  if (!state) return restart(field);
  if ('members' in state) return state.members;
  if ('compressed' in state) {
    const bytes = Uint8Array.from(atob(state.compressed), c => c.charCodeAt(0));
    const stream = new Response(bytes).body!.pipeThrough(new DecompressionStream('gzip'));
    return await new Response(stream).json() as Member[];
  }
  const result = await readCachedJson(state.key);
  if (result.status === 'error') throw result.error;
  if (result.status !== 'hit' || !Array.isArray(result.value)
    || await membershipKey(JSON.stringify(result.value)) !== state.key) return restart(field);
  return result.value as Member[];
}

export async function encodeOpaqueToken(payload: TokenPayload): Promise<string> {
  const bodyB64 = toBase64Url(JSON.stringify(payload));
  const sig = await signTokenBody(bodyB64);
  const token = `${bodyB64}.${sig}`;
  if (token.length > (payload.kind === 'snapshot' ? MAX_SNAPSHOT_TOKEN_LENGTH : MAX_CHECKPOINT_TOKEN_LENGTH)) {
    throw new Error('Incident token exceeds RPC length limit');
  }
  return token;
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

export interface SnapshotPaginationResult {
  readonly pageRecords: readonly IncidentRecord[];
  readonly totalMatched: number;
  readonly hasMore: boolean;
  readonly nextCursor: string;
  readonly syncCheckpoint: string;
  readonly snapshotAt: number;
}

// Freeze order and revisions once. Recheck visibility against the live, filtered
// records on each page so a revoked payload can never be replayed from storage.
export async function paginateIncidentsSnapshot(
  matchedRecords: readonly IncidentRecord[],
  filter: NormalizedIncidentFilter,
  accessScope: AccessScope,
  nowMs: number,
  activeCursor: SnapshotCursorPayload | null,
  revokedUrls: ReadonlySet<string> = new Set(),
): Promise<SnapshotPaginationResult> {
  const snapshotAt = activeCursor?.snapshotAt ?? nowMs;
  const frozen = activeCursor
    ? await readMembership(activeCursor.membership, 'cursor')
    : matchedRecords.filter(record => record.timestamps.firstSeenAt <= snapshotAt)
      .sort((a, b) => compareSnapshotOrder(a, b, filter.timeField))
      .map(record => member(record, revokedUrls));
  // Keep each frozen position. The consumed prefix records what was actually
  // delivered, with an empty ID for a skipped row. Reuse unchanged Redis state.
  const positions = [...frozen];
  let modified = false;
  const current = new Map<string, IncidentRecord>(matchedRecords.map(record => [record.id, record]));
  const pageRecords: IncidentRecord[] = [];
  let offset = activeCursor?.offset ?? 0;
  while (offset < frozen.length && pageRecords.length < filter.pageSize) {
    const original = frozen[offset]!;
    const record = current.get(original[0]);
    const delivered: Member = record ? member(record, revokedUrls) : ['', 0];
    if (delivered[0] !== original[0] || delivered[1] !== original[1]
      || delivered[2] !== original[2] || delivered[3] !== original[3]) {
      positions[offset] = delivered;
      modified = true;
    }
    offset++;
    if (record) pageRecords.push(record);
  }
  const hasMore = offset < frozen.length;
  const membership = activeCursor && !modified ? activeCursor.membership : await encodeMembership(positions, accessScope);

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
    for (const record of matchedRecords) {
      if (record.timestamps.firstSeenAt > snapshotAt) continue;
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
      offset,
      membership,
      snapshotWatermarkUpdatedAt: watermarkUpdatedAt,
      snapshotWatermarkRevision: watermarkRevision,
      snapshotWatermarkId: watermarkId,
      expiresAt: snapshotAt + SNAPSHOT_CURSOR_TTL_MS,
    });
  }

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
    membership,
    deliveredThrough: offset,
    issuedAt: snapshotAt,
    expiresAt: snapshotAt + SYNC_CHECKPOINT_TTL_MS,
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

export interface PreparedIncidentChangeBatch {
  readonly changes: readonly IncidentChange[];
  readonly hasMore: boolean;
  readonly applyDelivered: (index: number) => void;
  readonly encodeCheckpoint: () => Promise<string>;
}

/**
 * Prepares ordered incremental deltas from a verified `SyncCheckpointPayload`
 * without encoding the next checkpoint up front, so callers such as webhook
 * batch dispatch can advance membership per acknowledged event and encode
 * the updated checkpoint once at the end of the batch.
 */
export async function prepareIncidentChangeBatch(
  allRecords: readonly IncidentRecord[],
  checkpoint: SyncCheckpointPayload,
  filter: NormalizedChangeFilter,
  accessScope: AccessScope,
  revokedUrls: ReadonlySet<string>,
  restrictedIncidentIds: ReadonlySet<string> | undefined,
  toProto: (record: IncidentRecord) => Incident,
  nowMs: number,
  pendingWebhookIds: readonly string[] = [],
): Promise<PreparedIncidentChangeBatch> {
  // The receiver may have applied these POSTs even if the response was lost.
  // Re-evaluate access without treating an attempted revision as acknowledged.
  const pending = new Map(pendingWebhookIds.map((id, index) => [id, index]));
  const previous = new Map<string, Member>();
  if (checkpoint.membership) {
    const entries = await readMembership(checkpoint.membership, 'checkpoint');
    // A client may keep page one's checkpoint while appending later pages.
    // Keep unseen IDs for removals, but never acknowledge a revision until
    // delivered. The internal -1 survives delta pagination (0 is legacy).
    const delivered = checkpoint.deliveredThrough ?? entries.length;
    for (const [index, entry] of entries.entries()) {
      if (entry[0]) previous.set(entry[0], index < delivered ? entry : [entry[0], -1]);
    }
  } else if (!checkpoint.timeField && checkpoint.matchedIds) {
    // #12561 bootstraps webhooks with exact IDs only. Upgrade unchanged rows
    // on the first poll. Never guess membership from hashes or truncated state.
    for (const id of checkpoint.matchedIds) previous.set(id, [id, 0]);
  } else {
    return restart('checkpoint');
  }

  const to = checkpoint.toMs ?? nowMs;
  const effectiveFilter = checkpoint.timeField ? {
    ...filter,
    timeField: checkpoint.timeField,
    from: checkpoint.fromMs ?? Math.max(0, to - DEFAULT_WINDOW_DAYS * 86_400_000),
    to,
  } : filter;
  const current = new Map<string, Member>();
  const seen = new Set<string>();
  const deltas: InternalChange[] = [];

  for (const record of allRecords) {
    seen.add(record.id);
    const prior = previous.get(record.id);
    const match = matchIncident(record, effectiveFilter, accessScope, revokedUrls, restrictedIncidentIds, nowMs);

    if (match.matched) {
      const entry = member(record, revokedUrls);
      current.set(record.id, entry);
      const isNewToFilter = !prior;
      const changed = prior?.[1] === 0
        ? isAfterSyncWatermark(record.timestamps.updatedAt, record.revision, record.id, checkpoint)
        : prior?.[1] !== entry[1] || prior[2] !== entry[2] || prior[3] !== entry[3];
      if (!changed && prior?.[1] === 0) previous.set(record.id, entry);
      if (isNewToFilter || changed || pending.has(record.id)) {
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
    if (prior || pending.has(record.id)) {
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
          replacementIds: [],
          // Never attach restricted/revoked or filter-exit payloads on removal.
          record: null,
        });
      }
    }
  }

  // Handle records that disappeared completely from the backing store (e.g., retention prune).
  const knownIds = pending.size ? new Set([...previous.keys(), ...pending.keys()]) : previous.keys();
  for (const prevId of knownIds) {
    if (!seen.has(prevId)) {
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

  // Preserve attempted positions across retries, even when a late arrival
  // would otherwise sort first or push a pending incident off this page.
  deltas.sort(
    (a, b) =>
      (pending.get(a.incidentId) ?? pending.size) - (pending.get(b.incidentId) ?? pending.size)
      || a.updatedAt - b.updatedAt
      || a.revision - b.revision
      || a.incidentId.localeCompare(b.incidentId),
  );

  // A purge can sort after additions. Keep its ID until delivery, but
  // discard obsolete revisions. A returning record must be upserted.
  for (const id of previous.keys()) {
    if (!current.has(id)) previous.set(id, [id, -1]);
  }
  const encoder = new TextEncoder();
  const entryBytes = (entry: Member) => encoder.encode(JSON.stringify(entry)).length + 1;
  // Count one separator per entry and one byte for the remaining bracket.
  let bytes = previous.size ? encoder.encode(JSON.stringify([...previous.values()])).length : 1;
  const page = deltas.slice(0, filter.pageSize);

  // Each incident has one delta. Size the ordered prefix before delivery
  // so a consumer can safely acknowledge any prefix of this page.
  for (const [index, delta] of page.entries()) {
    const entry = current.get(delta.incidentId);
    const old = previous.get(delta.incidentId);
    bytes += (entry ? entryBytes(entry) : 0) - (old ? entryBytes(old) : 0);
    if (bytes > MAX_MEMBERSHIP_BYTES) {
      if (index === 0) return restart('checkpoint');
      page.length = index;
      break;
    }
  }
  const hasMore = deltas.length > page.length;

  let nextWatermarkUpdatedAt = checkpoint.watermarkUpdatedAt;
  let nextWatermarkRevision = checkpoint.watermarkRevision;
  let nextWatermarkId = checkpoint.watermarkId;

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

  let webhookSequence = checkpoint.webhookSequence;
  function applyDelivered(index: number): void {
    const delta = page[index];
    if (!delta) return;
    if (webhookSequence !== undefined) webhookSequence++;
    const entry = current.get(delta.incidentId);
    if (entry) previous.set(delta.incidentId, entry);
    else previous.delete(delta.incidentId);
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

  async function encodeCheckpoint(): Promise<string> {
    return encodeOpaqueToken({
      v: 1,
      kind: 'sync',
      ...(webhookSequence !== undefined ? { webhookSequence } : {}),
      filterHash: checkpoint.filterHash,
      accessHash: checkpoint.accessHash,
      watermarkUpdatedAt: nextWatermarkUpdatedAt,
      watermarkRevision: nextWatermarkRevision,
      watermarkId: nextWatermarkId,
      ...(checkpoint.timeField ? { timeField: checkpoint.timeField } : {}),
      ...(checkpoint.fromMs !== undefined ? { fromMs: checkpoint.fromMs } : {}),
      ...(checkpoint.toMs !== undefined ? { toMs: checkpoint.toMs } : {}),
      membership: await encodeMembership([...previous.values()], accessScope),
      issuedAt: nowMs,
      expiresAt: nowMs + SYNC_CHECKPOINT_TTL_MS,
    });
  }

  return {
    changes: protoChanges,
    hasMore,
    applyDelivered,
    encodeCheckpoint,
  };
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
  pendingWebhookIds: readonly string[] = [],
): Promise<IncrementalChangesResult> {
  const batch = await prepareIncidentChangeBatch(
    allRecords,
    checkpoint,
    filter,
    accessScope,
    revokedUrls,
    restrictedIncidentIds,
    toProto,
    nowMs,
    pendingWebhookIds,
  );
  // Advance all delivered rows on this page. A later page can contain older timestamps.
  for (let i = 0; i < batch.changes.length; i++) {
    batch.applyDelivered(i);
  }
  const nextCheckpoint = await batch.encodeCheckpoint();
  return {
    changes: [...batch.changes],
    nextCheckpoint,
    hasMore: batch.hasMore,
    caughtUp: !batch.hasMore,
    snapshotAt: nowMs,
  };
}

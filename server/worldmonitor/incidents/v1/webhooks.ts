import { hashString } from '../../../_shared/hash';
import { ValidationError, type Incident, type IncidentChange } from '../../../../src/generated/server/worldmonitor/incidents/v1/service_server';
import type { IncidentRecord } from '../schema';
import {
  SYNC_CHECKPOINT_TTL_MS,
  computeIncidentChanges,
  decodeOpaqueToken,
  encodeOpaqueToken,
  encodeIncidentMembership,
  prepareIncidentChangeBatch,
  verifySyncCheckpoint,
  type SyncCheckpointPayload,
} from './cursors';
import {
  DEFAULT_WINDOW_DAYS,
  computeAccessScopeHash,
  computeSyncFilterHash,
  isAccessScopeEntitledForIncidents,
  matchIncident,
  parseChangeFilter,
  type AccessScope,
  type NormalizedChangeFilter,
} from './filters';
import { toProtoIncident, type IncidentStoreSnapshot } from './store';

export const INCIDENT_UPDATE_EVENT_TYPE = 'incident_update';
export const INCIDENT_WEBHOOK_ENVELOPE_VERSION = '1';
export const INCIDENT_WEBHOOK_RECOVERY_ENDPOINT = '/api/incidents/v1/list-incident-changes';
export const INCIDENT_WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS = 300;

export type IncidentWebhookChangeKind = 'upsert' | 'withdrawn' | 'removed';

export interface IncidentWebhookRetryPolicy {
  readonly maxAttempts: number;
  readonly initialBackoffMs: number;
  readonly maxBackoffMs: number;
  readonly backoffMultiplier: number;
  readonly timeoutMs: number;
  readonly disableOnStatusCodes: readonly number[];
  readonly maxConsecutiveFailures: number;
  readonly failureWindowMs: number;
}

export const DEFAULT_INCIDENT_WEBHOOK_RETRY_POLICY: IncidentWebhookRetryPolicy = Object.freeze({
  maxAttempts: 5,
  initialBackoffMs: 1_000,
  maxBackoffMs: 30_000,
  backoffMultiplier: 2,
  timeoutMs: 10_000,
  disableOnStatusCodes: Object.freeze([401, 403, 404, 410]),
  maxConsecutiveFailures: 10,
  failureWindowMs: 24 * 60 * 60 * 1000,
});

export interface IncidentWebhookSubscriptionState {
  enabled: boolean;
  revoked: boolean;
  disabledReason?: string | null;
  consecutiveFailures: number;
  firstFailureAtMs: number | null;
}

export interface IncidentWebhookSubscription {
  readonly subscriptionId: string;
  readonly userId: string;
  readonly webhookUrl: string;
  readonly signingSecret: string;
  readonly accessScope: AccessScope;
  readonly filter: NormalizedChangeFilter;
  readonly checkpoint: string;
  readonly variant?: string | null;
  readonly state: IncidentWebhookSubscriptionState;
}

export interface IncidentWebhookRecoveryFilter {
  readonly euOnly: boolean;
  readonly countries: readonly string[];
  readonly categories: readonly string[];
  readonly minSeverity: NormalizedChangeFilter['minSeverity'];
  readonly statuses: readonly string[];
  readonly minConfidence: NormalizedChangeFilter['minConfidence'];
  readonly includeApproximate: boolean;
  readonly includeUnknownLocation: boolean;
  readonly bbox: NormalizedChangeFilter['bbox'];
  readonly radius: NormalizedChangeFilter['radius'];
}

export interface IncidentWebhookRecoveryRef {
  readonly endpoint: string;
  readonly checkpoint: string;
  readonly filter: IncidentWebhookRecoveryFilter;
}

export interface IncidentWebhookPayload {
  readonly eventId: string;
  readonly subscriptionId: string;
  readonly incidentId: string;
  readonly revision: number;
  readonly changeKind: IncidentWebhookChangeKind;
  readonly detailKind: string;
  readonly reason: string;
  readonly timestamp: number;
  readonly occurredAt: number;
  readonly updatedAt: number;
  readonly replacementIds: readonly string[];
  readonly recovery: IncidentWebhookRecoveryRef;
  readonly incident: Incident | null;
}

export interface IncidentWebhookEnvelope {
  readonly version: '1';
  readonly eventType: typeof INCIDENT_UPDATE_EVENT_TYPE;
  readonly severity: string;
  readonly timestamp: number;
  readonly payload: IncidentWebhookPayload;
  readonly variant: string | null;
}

export interface BuildIncidentWebhookEventsResult {
  readonly events: readonly IncidentWebhookEnvelope[];
  readonly nextCheckpoint: string;
  readonly hasMore: boolean;
  readonly entitlementChanged: boolean;
  readonly skippedReason: 'disabled' | 'revoked' | 'entitlement_downgraded' | 'store_unavailable' | null;
}

export interface IncidentWebhookDeliveryMetrics {
  readonly eventId: string;
  readonly incidentId: string;
  readonly attempts: number;
  readonly retries: number;
  readonly delivered: boolean;
  readonly disabledSubscription: boolean;
  readonly lastStatus: number | null;
  readonly lastError: string | null;
  readonly deliveryLagMs: number | null;
  readonly deliveryIds: readonly string[];
}

export interface IncidentWebhookDeliverDeps {
  readonly fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly randomId?: () => string;
  readonly stopAt?: number;
  readonly reserveDelivery?: () => Promise<boolean>;
  readonly saveProgress?: (sub: IncidentWebhookSubscription) => Promise<void>;
  readonly retryPolicy?: Partial<IncidentWebhookRetryPolicy>;
}

const HEX_BYTES = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += HEX_BYTES[bytes[i]!]!;
  }
  return out;
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function signIncidentWebhookBody(
  secret: string,
  timestampSeconds: string,
  deliveryId: string,
  rawBody: string,
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await globalThis.crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(`${timestampSeconds}.${deliveryId}.${rawBody}`),
  );
  return bytesToHex(new Uint8Array(sig));
}

export async function buildIncidentWebhookHeaders(opts: {
  readonly body: string;
  readonly secret: string | null | undefined;
  readonly nowMs?: number;
  readonly deliveryId?: string;
}): Promise<Record<string, string>> {
  const deliveryId = opts.deliveryId ?? globalThis.crypto.randomUUID();
  const timestamp = String(Math.floor((opts.nowMs ?? Date.now()) / 1000));
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'worldmonitor-relay/1.0',
    'X-WM-Delivery-Id': deliveryId,
    'X-WM-Event': INCIDENT_UPDATE_EVENT_TYPE,
    'X-WM-Timestamp': timestamp,
  };
  if (typeof opts.secret === 'string' && opts.secret.length > 0) {
    const hex = await signIncidentWebhookBody(opts.secret, timestamp, deliveryId, opts.body);
    headers['X-WM-Signature'] = `sha256=${hex}`;
  }
  return headers;
}

function readHeaderCaseInsensitive(headers: Record<string, string | string[] | undefined>, name: string): string {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      if (Array.isArray(v)) return v[0] ?? '';
      return typeof v === 'string' ? v : '';
    }
  }
  return '';
}

export async function verifyIncidentWebhookSignature(
  rawBody: string,
  headers: Record<string, string | string[] | undefined>,
  signingSecret: string,
  nowMs: number = Date.now(),
  toleranceSeconds: number = INCIDENT_WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS,
): Promise<{ readonly ok: true; readonly deliveryId: string; readonly timestampSeconds: number } | { readonly ok: false; readonly reason: string }> {
  if (!signingSecret) return { ok: false, reason: 'missing_secret' };
  const tsRaw = readHeaderCaseInsensitive(headers, 'x-wm-timestamp').trim();
  const deliveryId = readHeaderCaseInsensitive(headers, 'x-wm-delivery-id').trim();
  const sig = readHeaderCaseInsensitive(headers, 'x-wm-signature').trim();
  if (!tsRaw || !deliveryId) return { ok: false, reason: 'missing_headers' };
  const tsNum = Number(tsRaw);
  if (!Number.isFinite(tsNum) || Math.abs(nowMs / 1000 - tsNum) > toleranceSeconds) {
    return { ok: false, reason: 'timestamp_out_of_window' };
  }
  const match = /^sha256=([0-9a-f]{64})$/.exec(sig);
  if (!match) return { ok: false, reason: 'malformed_signature' };
  const expectedHex = await signIncidentWebhookBody(signingSecret, tsRaw, deliveryId, rawBody);
  if (!timingSafeEqualHex(match[1]!, expectedHex)) {
    return { ok: false, reason: 'signature_mismatch' };
  }
  return { ok: true, deliveryId, timestampSeconds: tsNum };
}

export function buildIncidentWebhookEventId(
  subscriptionId: string,
  change: Pick<IncidentChange, 'incidentId' | 'revision' | 'changeType' | 'changeKind' | 'reason'>,
  sequence = 0,
): string {
  const material = `${subscriptionId}:${change.incidentId}:${change.revision}:${change.changeType}:${change.changeKind}:${change.reason}:${sequence}`;
  return `inc_evt_${hashString(material)}`;
}

function normalizeChangeKind(raw: string): IncidentWebhookChangeKind {
  if (raw === 'withdrawn') return 'withdrawn';
  if (raw === 'removed') return 'removed';
  return 'upsert';
}

function buildRecoveryFilter(filter: NormalizedChangeFilter): IncidentWebhookRecoveryFilter {
  return {
    euOnly: filter.euOnly,
    countries: [...filter.countries],
    categories: [...filter.categories],
    minSeverity: filter.minSeverity,
    statuses: [...filter.statuses],
    minConfidence: filter.minConfidence,
    includeApproximate: filter.includeApproximate,
    includeUnknownLocation: filter.includeUnknownLocation,
    bbox: filter.bbox ? { ...filter.bbox } : null,
    radius: filter.radius ? { ...filter.radius } : null,
  };
}

function deduplicateSnapshotRecords(records: readonly IncidentRecord[]): IncidentRecord[] {
  const deduped = new Map<string, IncidentRecord>();
  for (const record of records) {
    const existing = deduped.get(record.id);
    if (!existing || record.revision > existing.revision || record.timestamps.updatedAt > existing.timestamps.updatedAt) {
      deduped.set(record.id, record);
    }
  }
  return [...deduped.values()];
}

function createInitialSubscriptionCheckpointFromRecords(
  allRecords: readonly IncidentRecord[],
  snapshot: IncidentStoreSnapshot,
  filter: NormalizedChangeFilter,
  accessScope: AccessScope,
  nowMs: number,
): Promise<string> {
  const matchedRecords: IncidentRecord[] = [];
  const windowed = {
    ...filter,
    timeField: 'occurred_at' as const,
    from: Math.max(0, nowMs - DEFAULT_WINDOW_DAYS * 86_400_000),
    to: nowMs,
  };
  let watermarkUpdatedAt = 0;
  let watermarkRevision = 0;
  let watermarkId = '';

  for (const record of allRecords) {
    const result = matchIncident(record, windowed, accessScope, snapshot.revokedUrls, snapshot.restrictedIncidentIds);
    if (result.matched) {
      matchedRecords.push(record);
      if (
        record.timestamps.updatedAt > watermarkUpdatedAt
        || (record.timestamps.updatedAt === watermarkUpdatedAt && record.revision > watermarkRevision)
        || (record.timestamps.updatedAt === watermarkUpdatedAt && record.revision === watermarkRevision && record.id.localeCompare(watermarkId) > 0)
      ) {
        watermarkUpdatedAt = record.timestamps.updatedAt;
        watermarkRevision = record.revision;
        watermarkId = record.id;
      }
    }
  }

  return encodeIncidentMembership(matchedRecords, snapshot.revokedUrls, accessScope).then((membership) =>
    encodeOpaqueToken({
      v: 1,
      kind: 'sync',
      filterHash: computeSyncFilterHash(filter),
      accessHash: computeAccessScopeHash(accessScope),
      watermarkUpdatedAt,
      watermarkRevision,
      watermarkId,
      timeField: windowed.timeField,
      membership,
      issuedAt: nowMs,
      expiresAt: nowMs + SYNC_CHECKPOINT_TTL_MS,
    }),
  );
}

export async function createInitialSubscriptionCheckpoint(
  snapshot: IncidentStoreSnapshot,
  filter: NormalizedChangeFilter,
  accessScope: AccessScope,
  nowMs: number = Date.now(),
): Promise<string> {
  return createInitialSubscriptionCheckpointFromRecords(
    deduplicateSnapshotRecords(snapshot.records),
    snapshot,
    filter,
    accessScope,
    nowMs,
  );
}

async function resolveSubscriptionCheckpoint(
  subscription: IncidentWebhookSubscription,
  nowMs: number,
): Promise<{ readonly payload: SyncCheckpointPayload; readonly entitlementChanged: boolean }> {
  try {
    const payload = await verifySyncCheckpoint(
      subscription.checkpoint,
      subscription.filter,
      subscription.accessScope,
      nowMs,
    );
    return { payload: { webhookSequence: 0, ...payload }, entitlementChanged: false };
  } catch (err) {
    if (!(err instanceof ValidationError)
      || !err.violations.some((v) => v.description.startsWith('CURSOR_ACCESS_MISMATCH'))) {
      throw err;
    }
    const decoded = await decodeOpaqueToken(subscription.checkpoint, 'checkpoint');
    if (decoded.kind !== 'sync') throw err;
    const expectedFilterHash = computeSyncFilterHash(subscription.filter);
    if (decoded.filterHash !== expectedFilterHash || nowMs > decoded.expiresAt) {
      throw err;
    }
    // Entitlement changed (e.g. commercial rights revoked while tier >= 1):
    // re-evaluate against the new access scope so newly restricted incidents
    // emit `removed` with `incident: null` and never leak payloads.
    return {
      entitlementChanged: true,
      payload: {
        webhookSequence: 0,
        ...decoded,
        accessHash: computeAccessScopeHash(subscription.accessScope),
      },
    };
  }
}

function buildEnvelopesFromChanges(
  subscription: IncidentWebhookSubscription,
  changes: readonly IncidentChange[],
  sequence: number,
  nowMs: number,
): IncidentWebhookEnvelope[] {
  const recoveryFilter = buildRecoveryFilter(subscription.filter);
  return changes.map((change, index) => {
    const changeKind = normalizeChangeKind(change.changeType);
    const eventId = buildIncidentWebhookEventId(subscription.subscriptionId, change, sequence + index);
    const incident = changeKind === 'upsert' ? (change.incident ?? null) : null;
    const severity = incident?.severity && incident.severity !== 'unknown' ? incident.severity : 'medium';
    const eventTimestamp = change.updatedAt > 0 ? change.updatedAt : nowMs;
    return {
      version: INCIDENT_WEBHOOK_ENVELOPE_VERSION,
      eventType: INCIDENT_UPDATE_EVENT_TYPE,
      severity,
      timestamp: eventTimestamp,
      variant: subscription.variant ?? 'full',
      payload: {
        eventId,
        subscriptionId: subscription.subscriptionId,
        incidentId: change.incidentId,
        revision: change.revision,
        changeKind,
        detailKind: change.changeKind,
        reason: change.reason,
        timestamp: eventTimestamp,
        occurredAt: change.occurredAt,
        updatedAt: change.updatedAt,
        replacementIds: [...change.replacementIds],
        recovery: {
          endpoint: INCIDENT_WEBHOOK_RECOVERY_ENDPOINT,
          checkpoint: subscription.checkpoint,
          filter: recoveryFilter,
        },
        incident,
      },
    };
  });
}

/**
 * Evaluates incident changes for a webhook subscription using the exact same
 * filter, rights, revocation, and delta rules as `GET /api/incidents/v1/list-incident-changes`.
 */
export async function buildIncidentWebhookEvents(
  subscription: IncidentWebhookSubscription,
  snapshot: IncidentStoreSnapshot,
  nowMs: number = Date.now(),
): Promise<BuildIncidentWebhookEventsResult> {
  if (subscription.state.revoked) {
    return {
      events: [],
      nextCheckpoint: subscription.checkpoint,
      hasMore: false,
      entitlementChanged: false,
      skippedReason: 'revoked',
    };
  }
  if (!subscription.state.enabled) {
    return {
      events: [],
      nextCheckpoint: subscription.checkpoint,
      hasMore: false,
      entitlementChanged: false,
      skippedReason: 'disabled',
    };
  }
  if (!isAccessScopeEntitledForIncidents(subscription.accessScope)) {
    return {
      events: [],
      nextCheckpoint: subscription.checkpoint,
      hasMore: false,
      entitlementChanged: true,
      skippedReason: 'entitlement_downgraded',
    };
  }
  if (snapshot.storeUnavailable) {
    return {
      events: [],
      nextCheckpoint: subscription.checkpoint,
      hasMore: false,
      entitlementChanged: false,
      skippedReason: 'store_unavailable',
    };
  }

  const allRecords = deduplicateSnapshotRecords(snapshot.records);
  const { payload: checkpointPayload, entitlementChanged } = await resolveSubscriptionCheckpoint(subscription, nowMs);

  const result = await computeIncidentChanges(
    allRecords,
    checkpointPayload,
    subscription.filter,
    subscription.accessScope,
    snapshot.revokedUrls,
    snapshot.restrictedIncidentIds,
    (rec) => toProtoIncident(rec, snapshot.revokedUrls),
    nowMs,
  );

  const events = buildEnvelopesFromChanges(subscription, result.changes, checkpointPayload.webhookSequence ?? 0, nowMs);

  return {
    events,
    nextCheckpoint: result.nextCheckpoint,
    hasMore: result.hasMore,
    entitlementChanged,
    skippedReason: null,
  };
}

const DEFAULT_BLOCKED_METADATA_HOSTS = new Set([
  'localhost',
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.internal',
  'instance-data',
  'metadata',
  'computemetadata',
  'link-local.s3.amazonaws.com',
]);

function makeSsrfBlockedError(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.name = 'NotificationWebhookSsrfError';
  err.code = 'ERR_SSRF_BLOCKED';
  return err;
}

function parseIpv4Octets(value: string): [number, number, number, number] | null {
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : Number.NaN));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums as [number, number, number, number];
}

function isBlockedIpv4(octets: [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 88 && c === 99) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

function parseIpv6Hextets(value: string): number[] | null {
  if (!value.includes(':')) return null;
  if ((value.match(/::/g) ?? []).length > 1) return null;
  const parseSide = (side: string): number[] | null => {
    if (side === '') return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const octets = parseIpv4Octets(tok);
        if (!octets) return null;
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };
  const idx = value.indexOf('::');
  if (idx === -1) {
    const groups = parseSide(value);
    return groups && groups.length === 8 ? groups : null;
  }
  const head = parseSide(value.slice(0, idx));
  const tail = parseSide(value.slice(idx + 2));
  if (!head || !tail) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

function isBlockedIpLiteral(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const ipv4 = parseIpv4Octets(normalized);
  if (ipv4) return isBlockedIpv4(ipv4);
  const hextets = parseIpv6Hextets(normalized);
  if (!hextets) return false;
  const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets as [number, number, number, number, number, number, number, number];
  const fromPair = (hi: number, lo: number): [number, number, number, number] => [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
  // Embedded IPv4: ::ffff:0:0/96, ::ffff:0:0:0/96, 64:ff9b::/96, 2002::/16, ::/96
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) return isBlockedIpv4(fromPair(h6, h7));
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) return isBlockedIpv4(fromPair(h6, h7));
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return isBlockedIpv4(fromPair(h6, h7));
  if (h0 === 0x2002) return isBlockedIpv4(fromPair(h1, h2));
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    if (h6 === 0 && (h7 === 0 || h7 === 1)) return true;
    return isBlockedIpv4(fromPair(h6, h7));
  }
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0x0001) return true;
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
  if (h0 === 0x2001 && h1 < 0x0200) return true;
  if (h0 === 0x2001 && h1 === 0x0db8) return true;
  if ((h0 & 0xfe00) === 0xfc00) return true;
  if ((h0 & 0xffc0) === 0xfe80) return true;
  if ((h0 & 0xffc0) === 0xfec0) return true;
  if ((h0 & 0xff00) === 0xff00) return true;
  return false;
}

function assertSafeDefaultWebhookUrl(rawUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw makeSsrfBlockedError('Webhook URL is not a valid URL');
  }
  if (parsed.protocol !== 'https:') {
    throw makeSsrfBlockedError('Webhook URL must use HTTPS');
  }
  const hostname = parsed.hostname.toLowerCase();
  if (DEFAULT_BLOCKED_METADATA_HOSTS.has(hostname) || hostname.endsWith('.localhost')) {
    throw makeSsrfBlockedError('Webhook URL must not point to a local or metadata endpoint');
  }
  if (isBlockedIpLiteral(hostname)) {
    throw makeSsrfBlockedError('Webhook URL must not point to a private/local address');
  }
}

function isSsrfBlockedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { code?: unknown; name?: unknown };
  return candidate.code === 'ERR_SSRF_BLOCKED' || candidate.name === 'NotificationWebhookSsrfError';
}

function isRetryableStatus(status: number, policy: IncidentWebhookRetryPolicy): boolean {
  if (policy.disableOnStatusCodes.includes(status)) return false;
  return status === 408 || status === 429 || status >= 500;
}

function recordFailureOnState(
  state: IncidentWebhookSubscriptionState,
  nowMs: number,
  reason: string,
  policy: IncidentWebhookRetryPolicy,
  immediateDisable: boolean,
): boolean {
  state.consecutiveFailures += 1;
  if (state.firstFailureAtMs === null) {
    state.firstFailureAtMs = nowMs;
  }
  const spannedMs = nowMs - state.firstFailureAtMs;
  if (
    immediateDisable
    || (state.consecutiveFailures >= policy.maxConsecutiveFailures && spannedMs >= policy.failureWindowMs)
  ) {
    state.enabled = false;
    state.disabledReason = reason;
    return true;
  }
  return false;
}

function resetFailureOnState(state: IncidentWebhookSubscriptionState): void {
  state.consecutiveFailures = 0;
  state.firstFailureAtMs = null;
}

/**
 * Delivers one signed `incident_update` webhook envelope with bounded exponential
 * backoff, per-attempt fresh `X-WM-Delivery-Id`, timeout enforcement, immediate
 * disable on 401/403/404/410, and observed lag/retry metrics.
 */
export async function deliverIncidentWebhookEvent(
  envelope: IncidentWebhookEnvelope,
  subscription: IncidentWebhookSubscription,
  deps: IncidentWebhookDeliverDeps = {},
): Promise<IncidentWebhookDeliveryMetrics> {
  const policy: IncidentWebhookRetryPolicy = {
    ...DEFAULT_INCIDENT_WEBHOOK_RETRY_POLICY,
    ...(deps.retryPolicy ?? {}),
  };
  const fetchImpl = deps.fetchImpl ?? (async (input: string, init?: RequestInit) => {
    assertSafeDefaultWebhookUrl(input);
    return globalThis.fetch(input, init);
  });
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const randomId = deps.randomId ?? (() => globalThis.crypto.randomUUID());

  const body = JSON.stringify(envelope);
  const deliveryIds: string[] = [];
  let lastStatus: number | null = null;
  let lastError: string | null = null;
  let disabledSubscription = false;

  for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
    const blocked = !subscription.state.enabled || subscription.state.revoked;
    if (deps.stopAt !== undefined && now() >= deps.stopAt) {
      lastError = 'deadline_exceeded';
      break;
    }
    if (blocked || (deps.reserveDelivery && !await deps.reserveDelivery())) {
      return {
        eventId: envelope.payload.eventId,
        incidentId: envelope.payload.incidentId,
        attempts: attempt - 1,
        retries: Math.max(0, attempt - 2),
        delivered: false,
        disabledSubscription: !subscription.state.enabled,
        lastStatus,
        lastError: !blocked ? 'quota_unavailable' : subscription.state.revoked ? 'subscription_revoked' : 'subscription_disabled',
        deliveryLagMs: null,
        deliveryIds,
      };
    }

    const attemptStartMs = now();
    if (deps.stopAt !== undefined && attemptStartMs >= deps.stopAt) {
      lastError = 'deadline_exceeded';
      break;
    }
    const deliveryId = randomId();
    const headers = await buildIncidentWebhookHeaders({
      body,
      secret: subscription.signingSecret,
      nowMs: attemptStartMs,
      deliveryId,
    });

    const remaining = Math.min(policy.timeoutMs, (deps.stopAt ?? Infinity) - now());
    if (remaining <= 0) {
      lastError = 'deadline_exceeded';
      break;
    }
    deliveryIds.push(deliveryId);
    try {
      const response = await fetchImpl(subscription.webhookUrl, {
        method: 'POST',
        headers,
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(remaining),
      });
      lastStatus = response.status;
      if (response.ok) {
        resetFailureOnState(subscription.state);
        const deliveredAtMs = now();
        return {
          eventId: envelope.payload.eventId,
          incidentId: envelope.payload.incidentId,
          attempts: attempt,
          retries: attempt - 1,
          delivered: true,
          disabledSubscription: false,
          lastStatus: response.status,
          lastError: null,
          deliveryLagMs: Math.max(0, deliveredAtMs - envelope.timestamp),
          deliveryIds,
        };
      }

      lastError = `HTTP ${response.status}`;
      const immediateDisable = policy.disableOnStatusCodes.includes(response.status);
      disabledSubscription = recordFailureOnState(
        subscription.state,
        now(),
        lastError,
        policy,
        immediateDisable,
      );
      if (disabledSubscription || !isRetryableStatus(response.status, policy)) {
        return {
          eventId: envelope.payload.eventId,
          incidentId: envelope.payload.incidentId,
          attempts: attempt,
          retries: attempt - 1,
          delivered: false,
          disabledSubscription,
          lastStatus,
          lastError,
          deliveryLagMs: null,
          deliveryIds,
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      lastError = /timeout|timed out|abort/i.test(msg) ? 'Request timed out' : msg;
      lastStatus = null;
      disabledSubscription = recordFailureOnState(
        subscription.state,
        now(),
        lastError,
        policy,
        false,
      );
      if (disabledSubscription || isSsrfBlockedError(err)) {
        return {
          eventId: envelope.payload.eventId,
          incidentId: envelope.payload.incidentId,
          attempts: attempt,
          retries: attempt - 1,
          delivered: false,
          disabledSubscription,
          lastStatus: null,
          lastError,
          deliveryLagMs: null,
          deliveryIds,
        };
      }
    }

    if (attempt < policy.maxAttempts) {
      const backoffMs = Math.min(
        policy.maxBackoffMs,
        policy.initialBackoffMs * Math.pow(policy.backoffMultiplier, attempt - 1),
      );
      if (deps.stopAt !== undefined && now() + backoffMs >= deps.stopAt) break;
      await sleep(backoffMs);
    }
  }

  return {
    eventId: envelope.payload.eventId,
    incidentId: envelope.payload.incidentId,
    attempts: deliveryIds.length,
    retries: Math.max(0, deliveryIds.length - 1),
    delivered: false,
    disabledSubscription,
    lastStatus,
    lastError,
    deliveryLagMs: null,
    deliveryIds,
  };
}

export interface IncidentWebhookDispatchSummary {
  readonly subscriptionId: string;
  readonly deliveredCount: number;
  readonly failedCount: number;
  readonly checkpointAdvanced: boolean;
  readonly nextCheckpoint: string;
  readonly skippedReason: BuildIncidentWebhookEventsResult['skippedReason'] | 'resync_required' | 'checkpoint_error';
  readonly metrics: readonly IncidentWebhookDeliveryMetrics[];
}

export async function dispatchIncidentWebhookCycle(
  subscriptions: readonly IncidentWebhookSubscription[],
  snapshot: IncidentStoreSnapshot,
  deps: IncidentWebhookDeliverDeps = {},
): Promise<{
  readonly summaries: readonly IncidentWebhookDispatchSummary[];
  readonly updatedSubscriptions: readonly IncidentWebhookSubscription[];
}> {
  const now = deps.now ?? (() => Date.now());
  const summaries: IncidentWebhookDispatchSummary[] = [];
  const updatedSubscriptions: IncidentWebhookSubscription[] = [];
  const allRecords = snapshot.storeUnavailable ? [] : deduplicateSnapshotRecords(snapshot.records);

  for (const sub of subscriptions) {
    const evaluatedAt = now();
    let active = sub;
    let skippedReason: IncidentWebhookDispatchSummary['skippedReason'] = null;
    const metrics: IncidentWebhookDeliveryMetrics[] = [];
    let deliveredCount = 0;
    let failedCount = 0;
    let checkpointAdvanced = false;

    const pushSummary = () => {
      summaries.push({
        subscriptionId: sub.subscriptionId,
        deliveredCount,
        failedCount,
        checkpointAdvanced,
        nextCheckpoint: active.checkpoint,
        skippedReason,
        metrics,
      });
      updatedSubscriptions.push(active);
    };

    if (deps.stopAt !== undefined && now() >= deps.stopAt) {
      pushSummary();
      continue;
    }

    if (active.state.revoked) {
      skippedReason = 'revoked';
      pushSummary();
      continue;
    }
    if (!active.state.enabled) {
      skippedReason = 'disabled';
      pushSummary();
      continue;
    }
    if (!isAccessScopeEntitledForIncidents(active.accessScope)) {
      skippedReason = 'entitlement_downgraded';
      pushSummary();
      continue;
    }
    if (snapshot.storeUnavailable) {
      skippedReason = 'store_unavailable';
      pushSummary();
      continue;
    }

    // Bootstrap an initial checkpoint once without delivering historical rows.
    if (!active.checkpoint) {
      let initialCheckpoint: string;
      try {
        initialCheckpoint = await createInitialSubscriptionCheckpointFromRecords(
          allRecords,
          snapshot,
          active.filter,
          active.accessScope,
          evaluatedAt,
        );
      } catch {
        failedCount++;
        skippedReason = 'checkpoint_error';
        pushSummary();
        continue;
      }
      active = { ...active, checkpoint: initialCheckpoint };
      checkpointAdvanced = true;
      await deps.saveProgress?.(active);
      pushSummary();
      continue;
    }

    let batch;
    let sequence: number;
    try {
      const { payload: checkpointPayload } = await resolveSubscriptionCheckpoint(active, evaluatedAt);
      sequence = checkpointPayload.webhookSequence ?? 0;
      batch = await prepareIncidentChangeBatch(
        allRecords,
        checkpointPayload,
        active.filter,
        active.accessScope,
        snapshot.revokedUrls,
        snapshot.restrictedIncidentIds,
        (rec) => toProtoIncident(rec, snapshot.revokedUrls),
        evaluatedAt,
      );
    } catch (error) {
      failedCount++;
      skippedReason = 'checkpoint_error';
      if (error instanceof ValidationError && error.violations.some((v) => v.description.startsWith('CURSOR_EXPIRED'))) {
        skippedReason = 'resync_required';
        active.state.enabled = false;
        active.state.disabledReason = skippedReason;
        await deps.saveProgress?.(active);
      }
      pushSummary();
      continue;
    }

    const events = buildEnvelopesFromChanges(active, batch.changes, sequence, evaluatedAt);
    if (events.length === 0) {
      const refreshedCheckpoint = await batch.encodeCheckpoint();
      checkpointAdvanced = true;
      active = { ...active, checkpoint: refreshedCheckpoint };
      await deps.saveProgress?.(active);
      pushSummary();
      continue;
    }

    // Deliver in order, advancing membership in memory per acknowledged event,
    // and encode/persist the updated checkpoint once at the end of the batch.
    for (let i = 0; i < events.length; i++) {
      if (deps.stopAt !== undefined && now() >= deps.stopAt) break;
      const result = await deliverIncidentWebhookEvent(events[i]!, active, deps);
      metrics.push(result);
      if (!result.delivered) {
        failedCount++;
        break;
      }
      deliveredCount++;
      batch.applyDelivered(i);
    }

    if (deliveredCount > 0) {
      // Persist a terminal response even if storing the acknowledged prefix fails.
      if (!active.state.enabled) await deps.saveProgress?.(active);
      const nextCheckpoint = await batch.encodeCheckpoint();
      checkpointAdvanced = true;
      active = { ...active, checkpoint: nextCheckpoint };
      await deps.saveProgress?.(active);
    } else if (failedCount > 0) {
      await deps.saveProgress?.(active);
    }

    pushSummary();
  }

  return { summaries, updatedSubscriptions };
}

export { parseChangeFilter };

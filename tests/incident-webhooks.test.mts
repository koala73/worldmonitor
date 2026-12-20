import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';

import {
  asIncidentId,
  asPublisherFamilyId,
  asReportId,
  type IncidentClass,
  type IncidentConfidence,
  type IncidentLocation,
  type IncidentRecord,
  type IncidentSeverity,
  type LifecycleState,
} from '../server/worldmonitor/incidents/index.ts';
import {
  parseChangeFilter,
  type AccessScope,
} from '../server/worldmonitor/incidents/v1/filters.ts';
import {
  INCIDENT_UPDATE_EVENT_TYPE,
  buildIncidentWebhookEvents,
  buildIncidentWebhookHeaders,
  createInitialSubscriptionCheckpoint,
  deliverIncidentWebhookEvent,
  dispatchIncidentWebhookCycle,
  verifyIncidentWebhookSignature,
  type IncidentWebhookEnvelope,
  type IncidentWebhookSubscription,
} from '../server/worldmonitor/incidents/v1/webhooks.ts';
import { runIncidentWebhookDispatch } from '../scripts/dispatch-incident-webhooks.mjs';
import {
  resetIncidentSnapshotMemoForTests,
  type IncidentDataSource,
  type IncidentStoreSnapshot,
} from '../server/worldmonitor/incidents/v1/store.ts';
import { executeListIncidents } from '../server/worldmonitor/incidents/v1/list-incidents.ts';
import { executeListIncidentChanges } from '../server/worldmonitor/incidents/v1/list-incident-changes.ts';
import { isInternalNotifyEventType } from '../api/notify.ts';
import type { Incident } from '../src/generated/server/worldmonitor/incidents/v1/service_server.ts';

const require = createRequire(import.meta.url);

const relayEnv = {
  CONVEX_URL: 'https://fixture.convex.cloud', CONVEX_SITE_URL: 'https://fixture.convex.site',
  CONVEX_NOTIFICATION_RELAY_SECRET: 'fixture-relay', UPSTASH_REDIS_REST_URL: 'https://redis.example',
  UPSTASH_REDIS_REST_TOKEN: 'fixture-token', ENCRYPTION_KEY_V1: Buffer.alloc(32, 5).toString('base64'),
  VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_SHA: '12345678',
};

function stubRelayMailer(t: import('node:test').TestContext) {
  const Module = require('node:module');
  const load = Module._load;
  t.mock.method(Module, '_load', function (this: unknown, name: string, ...args: unknown[]) {
    if (name === 'resend') return { Resend: class {} };
    return load.call(this, name, ...args);
  });
}

const { buildWebhookDeliveryHeaders } = require('../scripts/lib/notification-webhook-signing.cjs');

const BASE_NOW = Date.UTC(2026, 5, 15, 12, 0, 0);
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

const COMMERCIAL_SCOPE: AccessScope = {
  tier: 2,
  commercialRedistributionAllowed: true,
  principalScope: 'key-api-biz-1',
};

const PRO_NON_COMMERCIAL_SCOPE: AccessScope = {
  tier: 1,
  commercialRedistributionAllowed: false,
  principalScope: 'key-pro-1',
};

const FREE_SCOPE: AccessScope = {
  tier: 0,
  commercialRedistributionAllowed: false,
  principalScope: 'user-free-1',
};

function makeLocation(overrides: Partial<Extract<IncidentLocation, { precision: 'point' }>> = {}): IncidentLocation {
  return {
    precision: 'point',
    label: 'Gare du Nord, Paris',
    countryCode: 'FR',
    coordinates: { latitude: 48.8809, longitude: 2.3553 },
    uncertaintyRadiusKm: 0.5,
    approximate: false,
    eligibleForPreciseMapQuery: true,
    provenance: 'official_notice',
    redactedPersonalAddress: false,
    adminCodes: { countryCode: 'FR', nuts1: 'FR1', nuts2: 'FR10', nuts3: 'FR101', inseeCode: '75056' },
    ...overrides,
  };
}

function makeIncident(overrides: {
  id: string;
  revision?: number;
  title?: string;
  incidentClass?: IncidentClass;
  severity?: IncidentSeverity;
  confidence?: IncidentConfidence;
  lifecycle?: LifecycleState;
  occurredAt?: number;
  updatedAt?: number;
  location?: IncidentLocation;
  sourceUrl?: string;
  changeKind?: 'created' | 'updated' | 'location_corrected' | 'resolved' | 'withdrawn';
  tombstone?: IncidentRecord['tombstone'];
}): IncidentRecord {
  const occurredAt = overrides.occurredAt ?? BASE_NOW - 30 * MINUTE_MS;
  const updatedAt = overrides.updatedAt ?? BASE_NOW - 10 * MINUTE_MS;
  const revision = overrides.revision ?? 1;
  const sourceUrl = overrides.sourceUrl ?? `https://prefecture.example.fr/notices/${overrides.id}`;
  return {
    id: asIncidentId(overrides.id),
    revision,
    title: overrides.title ?? `Incident ${overrides.id}`,
    summary: `Summary for ${overrides.id}`,
    originalLanguage: 'fr',
    incidentClass: overrides.incidentClass ?? 'transport_disruption',
    severity: overrides.severity ?? 'high',
    confidence: overrides.confidence ?? 'confirmed',
    corroboration: {
      independentFamilyCount: 2,
      totalReportCount: 2,
      families: [asPublisherFamilyId('prefecture-fr'), asPublisherFamilyId('afp')],
      hasOfficialConfirmation: true,
      hasLowConfidenceOnly: false,
    },
    impact: {
      evacuation: 'none',
      disruptedServices: ['rail'],
      closureArea: 'site',
      durationMinutes: 60,
      affectedPopulation: 'unknown',
      casualties: { fatalities: 0, injuries: 0 },
    },
    lifecycle: overrides.lifecycle ?? 'new',
    timestamps: {
      occurredAt,
      firstSeenAt: occurredAt + 2 * MINUTE_MS,
      updatedAt,
      resolvedAt: overrides.lifecycle === 'resolved' ? updatedAt : null,
      withdrawnAt: overrides.lifecycle === 'withdrawn' ? updatedAt : null,
      expiresAt: null,
    },
    location: overrides.location ?? makeLocation(),
    sources: [
      {
        reportId: asReportId(`rep-${overrides.id}-1`),
        source: 'CERT-FR',
        publisherFamily: asPublisherFamilyId('CERT-FR'),
        authority: 'official',
        language: 'fr',
        originalTitle: overrides.title ?? `Incident ${overrides.id}`,
        originalUrl: sourceUrl,
        publishedAt: occurredAt,
        ingestedAt: occurredAt + 2 * MINUTE_MS,
        reportKind: 'current_incident',
        isLowConfidenceSignal: false,
      },
    ],
    tombstone: overrides.tombstone ?? null,
    history: [
      {
        revision,
        at: updatedAt,
        changeKind: overrides.changeKind ?? (revision === 1 ? 'created' : 'updated'),
        note: 'fixture update',
        addedReportIds: [],
      },
    ],
  };
}

function makeSnapshot(
  records: IncidentRecord[],
  opts: {
    revokedUrls?: string[];
    restrictedIncidentIds?: string[];
    storeUnavailable?: boolean;
  } = {},
): IncidentStoreSnapshot {
  return {
    records,
    revokedUrls: new Set(opts.revokedUrls ?? []),
    restrictedIncidentIds: new Set(opts.restrictedIncidentIds ?? []),
    sourceObservations: new Map(),
    retentionDays: 30,
    unavailableIntervals: [],
    storeUnavailable: opts.storeUnavailable ?? false,
  };
}

interface ControlledReceiver {
  url: string;
  close: () => Promise<void>;
  setMode: (mode: 'ok' | 'fail_503' | 'timeout' | 'status_410' | 'status_401' | 'fail_twice_then_ok') => void;
  setNowMs: (ms: number) => void;
  accepted: Array<{ deliveryId: string; envelope: IncidentWebhookEnvelope }>;
  rejected: Array<{ reason: string; status: number }>;
  mapPins: Map<string, Incident>;
  seenDeliveryIds: Set<string>;
  seenEventIds: Set<string>;
  lastCheckpoint: string | null;
  requestCount: () => number;
}

async function startControlledReceiver(signingSecret: string, initialNowMs: number): Promise<ControlledReceiver> {
  let mode: 'ok' | 'fail_503' | 'timeout' | 'status_410' | 'status_401' | 'fail_twice_then_ok' = 'ok';
  let currentNowMs = initialNowMs;
  let attempts = 0;
  const accepted: ControlledReceiver['accepted'] = [];
  const rejected: ControlledReceiver['rejected'] = [];
  const mapPins = new Map<string, Incident>();
  const seenDeliveryIds = new Set<string>();
  const seenEventIds = new Set<string>();
  let lastCheckpoint: string | null = null;

  function applyEnvelopeToPins(envelope: IncidentWebhookEnvelope): void {
    const p = envelope.payload;
    lastCheckpoint = p.recovery.checkpoint;
    const existing = mapPins.get(p.incidentId);
    if (existing && p.revision > 0 && p.revision < existing.revision) {
      return;
    }
    if (p.changeKind === 'upsert' && p.incident) {
      mapPins.set(p.incidentId, p.incident);
    } else {
      mapPins.delete(p.incidentId);
    }
  }

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    attempts += 1;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', async () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      if (mode === 'timeout') {
        await new Promise((resolve) => setTimeout(resolve, 250));
        if (!res.writableEnded) {
          res.writeHead(504);
          res.end('gateway timeout');
        }
        return;
      }
      if (mode === 'fail_503') {
        res.writeHead(503);
        res.end('service unavailable');
        return;
      }
      if (mode === 'fail_twice_then_ok' && attempts <= 2) {
        res.writeHead(503);
        res.end('transient outage');
        return;
      }
      if (mode === 'status_410') {
        res.writeHead(410);
        res.end('gone');
        return;
      }
      if (mode === 'status_401') {
        res.writeHead(401);
        res.end('unauthorized');
        return;
      }

      const verified = await verifyIncidentWebhookSignature(rawBody, req.headers, signingSecret, currentNowMs);
      if (!verified.ok) {
        rejected.push({ reason: verified.reason, status: 401 });
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: verified.reason }));
        return;
      }

      const envelope = JSON.parse(rawBody) as IncidentWebhookEnvelope;
      if (seenDeliveryIds.has(verified.deliveryId) || seenEventIds.has(envelope.payload.eventId)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, duplicate: true }));
        return;
      }

      seenDeliveryIds.add(verified.deliveryId);
      seenEventIds.add(envelope.payload.eventId);
      accepted.push({ deliveryId: verified.deliveryId, envelope });
      applyEnvelopeToPins(envelope);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');

  return {
    url: `http://127.0.0.1:${addr.port}/webhooks/incidents`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
    setMode: (next) => { mode = next; },
    setNowMs: (ms) => { currentNowMs = ms; },
    accepted,
    rejected,
    mapPins,
    seenDeliveryIds,
    seenEventIds,
    get lastCheckpoint() { return lastCheckpoint; },
    requestCount: () => attempts,
  };
}

describe('incident webhooks: signing, relay contract, and controlled test receiver (#12540)', () => {
  const receiversToClose: ControlledReceiver[] = [];

  afterEach(async () => {
    while (receiversToClose.length > 0) {
      const r = receiversToClose.pop()!;
      await r.close();
    }
  });

  it('rejects incident_update on /api/notify and matches shared HMAC-SHA256 signing headers byte-for-byte', async () => {
    assert.equal(isInternalNotifyEventType(INCIDENT_UPDATE_EVENT_TYPE), true);

    const secret = 'whsec_test_incident_parity_secret';
    const body = JSON.stringify({ version: '1', eventType: INCIDENT_UPDATE_EVENT_TYPE, payload: { incidentId: 'inc-1' } });
    const sharedHeaders = buildWebhookDeliveryHeaders({
      body,
      eventType: INCIDENT_UPDATE_EVENT_TYPE,
      secret,
      nowMs: BASE_NOW,
      deliveryId: 'dlv-parity-1',
    });
    const incidentHeaders = await buildIncidentWebhookHeaders({
      body,
      secret,
      nowMs: BASE_NOW,
      deliveryId: 'dlv-parity-1',
    });

    assert.equal(incidentHeaders['X-WM-Signature'], sharedHeaders['X-WM-Signature']);
    assert.equal(incidentHeaders['X-WM-Timestamp'], sharedHeaders['X-WM-Timestamp']);
    assert.equal(incidentHeaders['X-WM-Delivery-Id'], sharedHeaders['X-WM-Delivery-Id']);
    assert.equal(incidentHeaders['X-WM-Event'], INCIDENT_UPDATE_EVENT_TYPE);
  });

  it('verifies valid signatures and rejects altered body, timestamp, deliveryId, secret, or stale deliveries', async () => {
    const secret = 'whsec_receiver_sig_test';
    const receiver = await startControlledReceiver(secret, BASE_NOW);
    receiversToClose.push(receiver);

    const filter = parseChangeFilter({ countries: ['FR'], minSeverity: 'medium' });
    const initialSnap = makeSnapshot([]);
    const cp = await createInitialSubscriptionCheckpoint(initialSnap, filter, COMMERCIAL_SCOPE, BASE_NOW);

    const nextSnap = makeSnapshot([makeIncident({ id: 'inc-fr-1', updatedAt: BASE_NOW + 1000 })]);
    const sub: IncidentWebhookSubscription = {
      subscriptionId: 'sub-fr-1',
      userId: 'user-1',
      webhookUrl: receiver.url,
      signingSecret: secret,
      accessScope: COMMERCIAL_SCOPE,
      filter,
      checkpoint: cp,
      state: { enabled: true, revoked: false, consecutiveFailures: 0, firstFailureAtMs: null },
    };

    const built = await buildIncidentWebhookEvents(sub, nextSnap, BASE_NOW + 1500);
    assert.equal(built.events.length, 1);

    const metrics = await deliverIncidentWebhookEvent(built.events[0]!, sub, {
      now: () => BASE_NOW + 1600,
      fetchImpl: globalThis.fetch,
    });
    assert.equal(metrics.delivered, true);
    assert.equal(metrics.attempts, 1);
    assert.equal(metrics.retries, 0);
    assert.equal(metrics.deliveryLagMs, 600);
    assert.equal(receiver.accepted.length, 1);
    assert.equal(receiver.mapPins.has('inc-fr-1'), true);

    const rawBody = JSON.stringify(built.events[0]);
    const validHeaders = await buildIncidentWebhookHeaders({
      body: rawBody,
      secret,
      nowMs: BASE_NOW,
      deliveryId: 'dlv-tamper-1',
    });

    // Altered body
    const alteredResp = await fetch(receiver.url, {
      method: 'POST',
      headers: validHeaders,
      body: rawBody.replace('inc-fr-1', 'inc-fr-999'),
    });
    assert.equal(alteredResp.status, 401);

    // Altered timestamp
    const badTsResp = await fetch(receiver.url, {
      method: 'POST',
      headers: { ...validHeaders, 'X-WM-Timestamp': String(Number(validHeaders['X-WM-Timestamp']) - 5) },
      body: rawBody,
    });
    assert.equal(badTsResp.status, 401);

    // Altered delivery ID
    const badIdResp = await fetch(receiver.url, {
      method: 'POST',
      headers: { ...validHeaders, 'X-WM-Delivery-Id': 'dlv-forged' },
      body: rawBody,
    });
    assert.equal(badIdResp.status, 401);

    // Stale delivery (> 300s old)
    const staleHeaders = await buildIncidentWebhookHeaders({
      body: rawBody,
      secret,
      nowMs: BASE_NOW - 10 * MINUTE_MS,
      deliveryId: 'dlv-stale-1',
    });
    const staleResp = await fetch(receiver.url, {
      method: 'POST',
      headers: staleHeaders,
      body: rawBody,
    });
    assert.equal(staleResp.status, 401);

    // Wrong secret
    const wrongSecretHeaders = await buildIncidentWebhookHeaders({
      body: rawBody,
      secret: 'whsec_wrong_secret',
      nowMs: BASE_NOW,
      deliveryId: 'dlv-wrong-secret',
    });
    const wrongResp = await fetch(receiver.url, {
      method: 'POST',
      headers: wrongSecretHeaders,
      body: rawBody,
    });
    assert.equal(wrongResp.status, 401);

    assert.equal(receiver.rejected.length, 5);
    assert.equal(receiver.accepted.length, 1);
  });

  it('handles duplicate deliveries, out-of-order revisions, timeout, retry, backoff, and recovery with lag/retry metrics', async () => {
    const secret = 'whsec_retry_test';
    const receiver = await startControlledReceiver(secret, BASE_NOW);
    receiversToClose.push(receiver);

    const filter = parseChangeFilter({ countries: ['FR'] });
    const cp = await createInitialSubscriptionCheckpoint(makeSnapshot([]), filter, COMMERCIAL_SCOPE, BASE_NOW);
    const snapV2 = makeSnapshot([
      makeIncident({ id: 'inc-retry-1', revision: 2, title: 'Updated rev 2', updatedAt: BASE_NOW + 2000 }),
    ]);
    const sub: IncidentWebhookSubscription = {
      subscriptionId: 'sub-retry-1',
      userId: 'user-1',
      webhookUrl: receiver.url,
      signingSecret: secret,
      accessScope: COMMERCIAL_SCOPE,
      filter,
      checkpoint: cp,
      state: { enabled: true, revoked: false, consecutiveFailures: 0, firstFailureAtMs: null },
    };

    const built = await buildIncidentWebhookEvents(sub, snapV2, BASE_NOW + 2500);
    assert.equal(built.events.length, 1);

    // Simulate 2 transient 503 failures followed by recovery on attempt 3
    receiver.setMode('fail_twice_then_ok');
    const backoffs: number[] = [];
    let clock = BASE_NOW + 2500;
    const metrics = await deliverIncidentWebhookEvent(built.events[0]!, sub, {
      now: () => clock,
      fetchImpl: globalThis.fetch,
      sleep: async (ms) => {
        backoffs.push(ms);
        clock += ms;
      },
      retryPolicy: { maxAttempts: 4, initialBackoffMs: 100, backoffMultiplier: 2, maxBackoffMs: 1000, timeoutMs: 2000 },
    });

    assert.equal(metrics.delivered, true);
    assert.equal(metrics.attempts, 3);
    assert.equal(metrics.retries, 2);
    assert.deepEqual(backoffs, [100, 200]);
    assert.equal(new Set(metrics.deliveryIds).size, 3, 'every attempt gets a fresh X-WM-Delivery-Id');
    assert.equal(metrics.deliveryLagMs, 800);
    assert.equal(sub.state.consecutiveFailures, 0);
    assert.equal(receiver.mapPins.get('inc-retry-1')?.revision, 2);

    // Duplicate delivery with same eventId is idempotently ignored
    const dupMetrics = await deliverIncidentWebhookEvent(built.events[0]!, sub, {
      now: () => clock,
      fetchImpl: globalThis.fetch,
    });
    assert.equal(dupMetrics.delivered, true);
    assert.equal(receiver.accepted.length, 1);

    // Out-of-order stale revision 1 must not overwrite revision 2
    const staleEnvelope: IncidentWebhookEnvelope = {
      ...built.events[0]!,
      payload: {
        ...built.events[0]!.payload,
        eventId: 'inc_evt_old_rev_1',
        revision: 1,
        incident: { ...built.events[0]!.payload.incident!, revision: 1, title: 'Stale rev 1' },
      },
    };
    const oooMetrics = await deliverIncidentWebhookEvent(staleEnvelope, sub, {
      now: () => clock,
      fetchImpl: globalThis.fetch,
    });
    assert.equal(oooMetrics.delivered, true);
    assert.equal(receiver.mapPins.get('inc-retry-1')?.revision, 2);
    assert.equal(receiver.mapPins.get('inc-retry-1')?.title, 'Updated rev 2');

    // Timeout exhaustion respects maxAttempts and records Request timed out
    receiver.setMode('timeout');
    const timeoutMetrics = await deliverIncidentWebhookEvent(built.events[0]!, sub, {
      now: () => clock,
      fetchImpl: globalThis.fetch,
      sleep: async () => {},
      retryPolicy: { maxAttempts: 2, initialBackoffMs: 10, timeoutMs: 40 },
    });
    assert.equal(timeoutMetrics.delivered, false);
    assert.equal(timeoutMetrics.attempts, 2);
    assert.equal(timeoutMetrics.retries, 1);
    assert.equal(timeoutMetrics.lastError, 'Request timed out');
  });

  it('disables subscription immediately on 401/410 and skips disabled or revoked subscriptions', async () => {
    const secret = 'whsec_disable_test';
    const receiver = await startControlledReceiver(secret, BASE_NOW);
    receiversToClose.push(receiver);

    const filter = parseChangeFilter({ countries: ['FR'] });
    const cp = await createInitialSubscriptionCheckpoint(makeSnapshot([]), filter, COMMERCIAL_SCOPE, BASE_NOW);
    const snap = makeSnapshot([makeIncident({ id: 'inc-gone-1', updatedAt: BASE_NOW + 1000 })]);

    const sub: IncidentWebhookSubscription = {
      subscriptionId: 'sub-gone-1',
      userId: 'user-1',
      webhookUrl: receiver.url,
      signingSecret: secret,
      accessScope: COMMERCIAL_SCOPE,
      filter,
      checkpoint: cp,
      state: { enabled: true, revoked: false, consecutiveFailures: 0, firstFailureAtMs: null },
    };

    const built = await buildIncidentWebhookEvents(sub, snap, BASE_NOW + 1500);
    receiver.setMode('status_410');
    const metrics = await deliverIncidentWebhookEvent(built.events[0]!, sub, {
      now: () => BASE_NOW + 1500,
      fetchImpl: globalThis.fetch,
    });
    assert.equal(metrics.delivered, false);
    assert.equal(metrics.attempts, 1, '410 must not retry');
    assert.equal(metrics.disabledSubscription, true);
    assert.equal(sub.state.enabled, false);
    assert.equal(sub.state.disabledReason, 'HTTP 410');

    // Subsequent build skips disabled subscription
    const skippedDisabled = await buildIncidentWebhookEvents(sub, snap, BASE_NOW + 2000);
    assert.equal(skippedDisabled.skippedReason, 'disabled');
    assert.equal(skippedDisabled.events.length, 0);

    // Revoked subscription skips delivery
    sub.state.enabled = true;
    sub.state.revoked = true;
    const skippedRevoked = await buildIncidentWebhookEvents(sub, snap, BASE_NOW + 2500);
    assert.equal(skippedRevoked.skippedReason, 'revoked');
    assert.equal(skippedRevoked.events.length, 0);
  });

  it('matches REST filter rules for entering/leaving bbox, severity, and lifecycle, and converges to REST snapshot after simulated outage', async () => {
    const secret = 'whsec_convergence_test';
    const receiver = await startControlledReceiver(secret, BASE_NOW);
    receiversToClose.push(receiver);

    // Paris bbox + minSeverity medium + active statuses (new, developing)
    const parisBbox = '2.20,48.80,2.45,48.92';
    const reqFilters = {
      euOnly: true,
      countries: ['FR'],
      bbox: parisBbox,
      minSeverity: 'medium',
      statuses: ['new', 'developing'],
    };
    const filter = parseChangeFilter(reqFilters);

    const incStay = makeIncident({
      id: 'inc-stay',
      revision: 1,
      title: 'Station closure',
      severity: 'high',
      updatedAt: BASE_NOW - 5 * MINUTE_MS,
    });
    const incMoveOut = makeIncident({
      id: 'inc-move-out',
      revision: 1,
      title: 'Incident initially in Paris',
      severity: 'high',
      updatedAt: BASE_NOW - 4 * MINUTE_MS,
    });
    const incResolve = makeIncident({
      id: 'inc-resolve',
      revision: 1,
      title: 'Power outage in Paris',
      severity: 'high',
      updatedAt: BASE_NOW - 3 * MINUTE_MS,
    });
    const incWithdraw = makeIncident({
      id: 'inc-withdraw',
      revision: 1,
      title: 'False alarm report',
      severity: 'high',
      updatedAt: BASE_NOW - 2 * MINUTE_MS,
    });

    let currentSnapshot = makeSnapshot([incStay, incMoveOut, incResolve, incWithdraw]);
    const dataSource: IncidentDataSource = {
      loadSnapshot: async () => currentSnapshot,
    };

    // 1. Initial REST backfill populates receiver pins and syncCheckpoint
    const initialRest = await executeListIncidents(
      {
        ...reqFilters,
        includeApproximate: false,
        includeUnknownLocation: false,
        from: 0,
        to: 0,
        timeField: 'occurred_at',
        categories: [],
        minConfidence: '',
        pageSize: 50,
      },
      { nowMs: BASE_NOW, accessScope: COMMERCIAL_SCOPE, dataSource },
    );
    assert.equal(initialRest.incidents.length, 4);
    for (const inc of initialRest.incidents) {
      receiver.mapPins.set(inc.id, inc);
    }

    const sub: IncidentWebhookSubscription = {
      subscriptionId: 'sub-paris-1',
      userId: 'user-1',
      webhookUrl: receiver.url,
      signingSecret: secret,
      accessScope: COMMERCIAL_SCOPE,
      filter,
      checkpoint: initialRest.syncCheckpoint,
      state: { enabled: true, revoked: false, consecutiveFailures: 0, firstFailureAtMs: null },
    };

    // 2. Live webhook tick: inc-move-out moves to Lyon (outside Paris bbox -> removed),
    //    inc-enter moves into Paris bbox (-> upsert)
    const t1 = BASE_NOW + 5 * MINUTE_MS;
    const incMovedToLyon = makeIncident({
      id: 'inc-move-out',
      revision: 2,
      title: 'Corrected to Lyon',
      severity: 'high',
      updatedAt: t1,
      changeKind: 'location_corrected',
      location: makeLocation({
        label: 'Lyon Part-Dieu',
        coordinates: { latitude: 45.7606, longitude: 4.8594 },
      }),
    });
    const incEnter = makeIncident({
      id: 'inc-enter',
      revision: 1,
      title: 'New Paris transit disruption',
      severity: 'critical',
      updatedAt: t1 + 1000,
    });
    currentSnapshot = makeSnapshot([incStay, incMovedToLyon, incResolve, incWithdraw, incEnter]);

    const tick1 = await buildIncidentWebhookEvents(sub, currentSnapshot, t1 + 2000);
    const byId1 = new Map(tick1.events.map((e) => [e.payload.incidentId, e]));
    assert.equal(byId1.get('inc-move-out')?.payload.changeKind, 'removed');
    assert.equal(byId1.get('inc-move-out')?.payload.reason, 'left_filter:bbox');
    assert.equal(byId1.get('inc-move-out')?.payload.incident, null);
    assert.equal(byId1.get('inc-enter')?.payload.changeKind, 'upsert');
    assert.equal(byId1.get('inc-enter')?.payload.reason, 'entered_filter');

    receiver.setNowMs(t1 + 2000);
    for (const ev of tick1.events) {
      const m = await deliverIncidentWebhookEvent(ev, sub, {
        now: () => t1 + 2000,
        fetchImpl: globalThis.fetch,
      });
      assert.equal(m.delivered, true);
    }
    assert.equal(receiver.mapPins.has('inc-move-out'), false);
    assert.equal(receiver.mapPins.has('inc-enter'), true);

    // 3. Simulated receiver outage while new, changed, moved, resolved, and withdrawn occur
    const t2 = BASE_NOW + 15 * MINUTE_MS;
    const incStayUpdated = makeIncident({
      id: 'inc-stay',
      revision: 2,
      title: 'Station closure extended',
      severity: 'critical',
      updatedAt: t2,
      changeKind: 'updated',
    });
    const incResolved = makeIncident({
      id: 'inc-resolve',
      revision: 2,
      title: 'Power restored in Paris',
      lifecycle: 'resolved',
      updatedAt: t2 + 1000,
      changeKind: 'resolved',
    });
    const incWithdrawn = makeIncident({
      id: 'inc-withdraw',
      revision: 2,
      title: 'False alarm withdrawn',
      lifecycle: 'withdrawn',
      updatedAt: t2 + 2000,
      changeKind: 'withdrawn',
      tombstone: { reason: 'withdrawn', at: t2 + 2000, replacementIds: [], note: 'retracted by official source' },
    });
    const incDuringOutage = makeIncident({
      id: 'inc-outage-new',
      revision: 1,
      title: 'Bridge closed during outage',
      severity: 'high',
      updatedAt: t2 + 3000,
    });
    currentSnapshot = makeSnapshot([
      incStayUpdated,
      incMovedToLyon,
      incResolved,
      incWithdrawn,
      incEnter,
      incDuringOutage,
    ]);

    const subTick2: IncidentWebhookSubscription = { ...sub, checkpoint: tick1.nextCheckpoint };
    const tick2 = await buildIncidentWebhookEvents(subTick2, currentSnapshot, t2 + 4000);
    receiver.setMode('fail_503');
    for (const ev of tick2.events) {
      const m = await deliverIncidentWebhookEvent(ev, subTick2, {
        now: () => t2 + 4000,
        fetchImpl: globalThis.fetch,
        sleep: async () => {},
        retryPolicy: { maxAttempts: 2, initialBackoffMs: 5 },
      });
      assert.equal(m.delivered, false);
    }

    // 4. Receiver comes back online and reconciles via REST list-incident-changes using lastCheckpoint
    assert.ok(receiver.lastCheckpoint, 'receiver kept recovery checkpoint from last delivered webhook');
    let checkpoint = receiver.lastCheckpoint!;
    let caughtUp = false;
    while (!caughtUp) {
      const page = await executeListIncidentChanges(
        {
          checkpoint,
          ...reqFilters,
          includeApproximate: false,
          includeUnknownLocation: false,
          categories: [],
          minConfidence: '',
          pageSize: 2,
        },
        { nowMs: t2 + 10_000, accessScope: COMMERCIAL_SCOPE, dataSource },
      );
      for (const ch of page.changes) {
        if (ch.changeType === 'upsert' && ch.incident) {
          receiver.mapPins.set(ch.incidentId, ch.incident);
        } else {
          receiver.mapPins.delete(ch.incidentId);
        }
      }
      checkpoint = page.nextCheckpoint;
      caughtUp = page.caughtUp && !page.hasMore;
    }

    // 5. Compare converged receiver state against a fresh REST list-incidents snapshot
    const freshRest = await executeListIncidents(
      {
        ...reqFilters,
        includeApproximate: false,
        includeUnknownLocation: false,
        from: 0,
        to: 0,
        timeField: 'occurred_at',
        categories: [],
        minConfidence: '',
        pageSize: 50,
      },
      { nowMs: t2 + 10_000, accessScope: COMMERCIAL_SCOPE, dataSource },
    );

    const convergedSummary = [...receiver.mapPins.values()]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((i) => ({ id: i.id, revision: i.revision, title: i.title, lifecycle: i.lifecycle }));
    const restSummary = [...freshRest.incidents]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((i) => ({ id: i.id, revision: i.revision, title: i.title, lifecycle: i.lifecycle }));

    assert.deepEqual(convergedSummary, restSummary);
    assert.deepEqual(
      convergedSummary.map((i) => i.id),
      ['inc-enter', 'inc-outage-new', 'inc-stay'],
    );
  });

  it('prevents restricted-source and entitlement-downgrade data leakage', async () => {
    const filter = parseChangeFilter({ countries: ['FR'] });
    const openInc = makeIncident({ id: 'inc-open', updatedAt: BASE_NOW - 1000 });
    const restrictedInc = makeIncident({
      id: 'inc-restricted',
      title: 'Restricted Partner Feed Item',
      updatedAt: BASE_NOW - 500,
    });
    const revocableInc = makeIncident({
      id: 'inc-revocable',
      title: 'Revocable Article Item',
      sourceUrl: 'https://partner.example.fr/story-42',
      updatedAt: BASE_NOW - 400,
    });

    // Commercial subscriber initially receives all three
    const snap1 = makeSnapshot([openInc, restrictedInc, revocableInc], {
      restrictedIncidentIds: ['inc-restricted'],
    });
    const cpBiz = await createInitialSubscriptionCheckpoint(snap1, filter, COMMERCIAL_SCOPE, BASE_NOW);

    // Non-commercial subscriber starting fresh must never see inc-restricted
    const cpProEmpty = await createInitialSubscriptionCheckpoint(makeSnapshot([]), filter, PRO_NON_COMMERCIAL_SCOPE, BASE_NOW);
    const proSub: IncidentWebhookSubscription = {
      subscriptionId: 'sub-pro',
      userId: 'user-pro',
      webhookUrl: 'https://hooks.example.com/pro',
      signingSecret: 'whsec_pro',
      accessScope: PRO_NON_COMMERCIAL_SCOPE,
      filter,
      checkpoint: cpProEmpty,
      state: { enabled: true, revoked: false, consecutiveFailures: 0, firstFailureAtMs: null },
    };
    const proEvents = await buildIncidentWebhookEvents(proSub, snap1, BASE_NOW + 1000);
    assert.equal(proEvents.events.some((e) => e.payload.incidentId === 'inc-restricted'), false);
    assert.equal(JSON.stringify(proEvents.events).includes('Restricted Partner Feed Item'), false);

    // Commercial subscriber is downgraded to non-commercial AND revocableInc's source is revoked
    const snap2 = makeSnapshot([openInc, restrictedInc, revocableInc], {
      restrictedIncidentIds: ['inc-restricted'],
      revokedUrls: ['https://partner.example.fr/story-42'],
    });
    const downgradedSub: IncidentWebhookSubscription = {
      subscriptionId: 'sub-biz-downgraded',
      userId: 'user-biz',
      webhookUrl: 'https://hooks.example.com/biz',
      signingSecret: 'whsec_biz',
      accessScope: PRO_NON_COMMERCIAL_SCOPE,
      filter,
      checkpoint: cpBiz,
      state: { enabled: true, revoked: false, consecutiveFailures: 0, firstFailureAtMs: null },
    };
    const downgraded = await buildIncidentWebhookEvents(downgradedSub, snap2, BASE_NOW + 2000);
    assert.equal(downgraded.entitlementChanged, true);
    const byId = new Map(downgraded.events.map((e) => [e.payload.incidentId, e]));
    assert.equal(byId.get('inc-restricted')?.payload.changeKind, 'removed');
    assert.equal(byId.get('inc-restricted')?.payload.reason, 'restricted_rights');
    assert.equal(byId.get('inc-restricted')?.payload.incident, null);
    assert.equal(byId.get('inc-revocable')?.payload.changeKind, 'removed');
    assert.equal(byId.get('inc-revocable')?.payload.reason, 'revoked');
    assert.equal(byId.get('inc-revocable')?.payload.incident, null);
    assert.equal(JSON.stringify(downgraded.events).includes('Restricted Partner Feed Item'), false);
    assert.equal(JSON.stringify(downgraded.events).includes('Revocable Article Item'), false);

    // Downgrade all the way to free tier (tier 0) stops all deliveries
    const freeSub: IncidentWebhookSubscription = {
      ...downgradedSub,
      accessScope: FREE_SCOPE,
      checkpoint: downgraded.nextCheckpoint,
    };
    const freeResult = await buildIncidentWebhookEvents(freeSub, snap2, BASE_NOW + 3000);
    assert.equal(freeResult.skippedReason, 'entitlement_downgraded');
    assert.equal(freeResult.events.length, 0);
  });

  it('omits incident payload on withdrawals, preserves pre-batch recovery checkpoint, and runs worker dispatch cycles', async () => {
    const filter = parseChangeFilter({ euOnly: true, countries: ['FR'] });
    const incA = makeIncident({ id: 'inc-batch-a', revision: 1, title: 'Batch A', updatedAt: BASE_NOW - 10_000 });
    const incB = makeIncident({ id: 'inc-batch-b', revision: 1, title: 'Batch B', updatedAt: BASE_NOW - 10_000 });
    const snap0 = makeSnapshot([incA, incB]);
    const cp0 = await createInitialSubscriptionCheckpoint(snap0, filter, COMMERCIAL_SCOPE, BASE_NOW);

    // Withdraw incA and update incB in the same batch
    const incAWithdrawn = makeIncident({
      id: 'inc-batch-a',
      revision: 2,
      title: 'Batch A withdrawn',
      lifecycle: 'withdrawn',
      updatedAt: BASE_NOW + 5000,
    });
    const incBUpdated = makeIncident({
      id: 'inc-batch-b',
      revision: 2,
      title: 'Batch B updated',
      severity: 'critical',
      updatedAt: BASE_NOW + 5000,
    });
    const snap1 = makeSnapshot([incAWithdrawn, incBUpdated]);

    const secret = 'whsec_worker_cycle_secret';
    const receiver = await startControlledReceiver(secret, BASE_NOW + 5000);
    try {
      const sub: IncidentWebhookSubscription = {
        subscriptionId: 'sub-worker-cycle',
        userId: 'user-worker',
        webhookUrl: receiver.url,
        signingSecret: secret,
        accessScope: COMMERCIAL_SCOPE,
        filter,
        checkpoint: cp0,
        state: { enabled: true, revoked: false, consecutiveFailures: 0, firstFailureAtMs: null },
      };

      const built = await buildIncidentWebhookEvents(sub, snap1, BASE_NOW + 5000);
      assert.equal(built.events.length, 2);
      const withdrawnEvt = built.events.find((e) => e.payload.incidentId === 'inc-batch-a');
      const upsertEvt = built.events.find((e) => e.payload.incidentId === 'inc-batch-b');
      assert.equal(withdrawnEvt?.payload.changeKind, 'withdrawn');
      assert.equal(withdrawnEvt?.payload.incident, null, 'withdrawn event must omit incident payload');
      assert.equal(withdrawnEvt?.payload.recovery.checkpoint, cp0, 'recovery checkpoint must be pre-batch checkpoint');
      assert.equal(upsertEvt?.payload.recovery.checkpoint, cp0, 'sibling event must also carry pre-batch checkpoint');

      // Run full worker dispatch entrypoint and verify checkpoint persists after delivery
      let persisted: unknown[] = [];
      const dispatched = await runIncidentWebhookDispatch({
        now: () => BASE_NOW + 5000,
        dataSource: { loadSnapshot: async () => snap1 },
        loadSubscriptions: async () => [sub],
        saveSubscriptions: async (subs) => { persisted = subs; },
        fetchImpl: globalThis.fetch,
        sleep: async () => {},
      });
      assert.equal(dispatched.summaries.length, 1);
      assert.equal(dispatched.summaries[0]?.deliveredCount, 2);
      assert.equal(dispatched.summaries[0]?.checkpointAdvanced, true);
      assert.equal(persisted.length, 1);

      // Verify dispatchIncidentWebhookCycle keeps old checkpoint when delivery fails,
      // stops the batch on first failure (does not reset failure streak on a later event),
      // and isolates an expired checkpoint so later subscriptions still deliver.
      let callIdx = 0;
      const partialFailSub: IncidentWebhookSubscription = {
        ...sub,
        subscriptionId: 'sub-partial-fail',
        state: { enabled: true, revoked: false, consecutiveFailures: 0, firstFailureAtMs: null },
      };
      const expiredSub: IncidentWebhookSubscription = {
        ...sub,
        subscriptionId: 'sub-expired-cp',
        checkpoint: 'not-a-valid-checkpoint',
        state: { enabled: true, revoked: false, consecutiveFailures: 0, firstFailureAtMs: null },
      };
      const mixedCycle = await dispatchIncidentWebhookCycle([expiredSub, partialFailSub], snap1, {
        now: () => BASE_NOW + 6000,
        sleep: async () => {},
        retryPolicy: { maxAttempts: 1, initialBackoffMs: 1, maxBackoffMs: 2 },
        fetchImpl: async () => {
          callIdx += 1;
          return new Response(null, { status: callIdx === 1 ? 503 : 200 });
        },
      });
      assert.equal(mixedCycle.summaries.length, 2);
      assert.equal(mixedCycle.summaries[0]?.checkpointAdvanced, false, 'invalid checkpoints must not silently re-bootstrap');
      assert.equal(mixedCycle.updatedSubscriptions[0]?.checkpoint, 'not-a-valid-checkpoint');
      assert.equal(mixedCycle.summaries[0]?.skippedReason, 'checkpoint_error');
      assert.equal(mixedCycle.summaries[1]?.checkpointAdvanced, false);
      assert.equal(mixedCycle.summaries[1]?.failedCount, 1);
      assert.equal(mixedCycle.summaries[1]?.deliveredCount, 0, 'batch must stop on first failure so later events do not reset failure streak');
      assert.equal(mixedCycle.updatedSubscriptions[1]!.state.consecutiveFailures, 1);
    } finally {
      await receiver.close();
    }
  });
});

it('distinguishes re-entry from retries and stops after a slow quota reservation', async () => {
  const filter = parseChangeFilter({ countries: ['FR'] });
  const sub: IncidentWebhookSubscription = {
    subscriptionId: 'reentry', userId: 'u', signingSecret: 'secret', webhookUrl: 'https://receiver.example',
    accessScope: COMMERCIAL_SCOPE, filter,
    checkpoint: await createInitialSubscriptionCheckpoint(makeSnapshot([]), filter, COMMERCIAL_SCOPE, BASE_NOW),
    state: { enabled: true, revoked: false, consecutiveFailures: 0, firstFailureAtMs: null },
  };
  const snapshot = makeSnapshot([makeIncident({ id: 'restricted' })], { restrictedIncidentIds: ['restricted'] });
  const first = await buildIncidentWebhookEvents(sub, snapshot, BASE_NOW + 1);
  const exit = await buildIncidentWebhookEvents({ ...sub, checkpoint: first.nextCheckpoint,
    accessScope: PRO_NON_COMMERCIAL_SCOPE }, snapshot, BASE_NOW + 2);
  assert.equal(exit.events[0]?.payload.changeKind, 'removed');
  const restored = { ...sub, checkpoint: exit.nextCheckpoint };
  const second = await buildIncidentWebhookEvents(restored, snapshot, BASE_NOW + 3);
  const retry = await buildIncidentWebhookEvents(restored, snapshot, BASE_NOW + 4);
  assert.notEqual(first.events[0]!.payload.eventId, second.events[0]!.payload.eventId);
  assert.equal(second.events[0]!.payload.eventId, retry.events[0]!.payload.eventId);
  let clock = BASE_NOW;
  const metrics = await deliverIncidentWebhookEvent(first.events[0]!, sub, {
    stopAt: BASE_NOW + 50, now: () => clock,
    reserveDelivery: async () => { clock += 51; return true; },
    fetchImpl: async () => { throw new Error('late delivery'); },
  });
  assert.equal(metrics.attempts, 0);
  assert.equal(metrics.lastError, 'deadline_exceeded');
  assert.equal(sub.state.consecutiveFailures, 0);
});

it('retries a lost response ahead of earlier arrivals and corrects it after revocation', async () => {
  const filter = parseChangeFilter({ countries: ['FR'], pageSize: 1 });
  const sub: IncidentWebhookSubscription = {
    subscriptionId: 'lost', userId: 'u', signingSecret: 'secret', webhookUrl: 'https://receiver.example',
    accessScope: COMMERCIAL_SCOPE, filter,
    checkpoint: await createInitialSubscriptionCheckpoint(makeSnapshot([]), filter, COMMERCIAL_SCOPE, BASE_NOW),
    state: { enabled: true, revoked: false, consecutiveFailures: 0, firstFailureAtMs: null },
  };
  const sourceUrl = 'https://example.org/lost';
  const a = makeIncident({ id: 'a', sourceUrl, updatedAt: BASE_NOW + 2 });
  const b = makeIncident({ id: 'b', updatedAt: BASE_NOW + 1 });
  const seen: IncidentWebhookEnvelope['payload'][] = [];
  let durable = sub;
  const send = async (snapshot: IncidentStoreSnapshot) => {
    await dispatchIncidentWebhookCycle([structuredClone(durable)], snapshot, {
      now: () => BASE_NOW + 5, retryPolicy: { maxAttempts: 1 },
      saveProgress: async s => { durable = structuredClone(s); },
      fetchImpl: async (_, init) => {
        seen.push(JSON.parse(String(init?.body)).payload);
        if (seen.length <= 2) throw new Error('lost response');
        return new Response(null, { status: 200 });
      },
    });
  };
  await send(makeSnapshot([a]));
  await send(makeSnapshot([b, a]));
  assert.equal(seen[1]!.eventId, seen[0]!.eventId);
  const revoked = makeSnapshot([a, b], { revokedUrls: [sourceUrl] });
  await send(revoked);
  assert.equal(seen[2]!.incidentId, 'a');
  assert.equal(seen[2]!.changeKind, 'removed');
  assert.equal(seen[2]!.incident, null);
  assert.notEqual(seen[2]!.eventId, seen[0]!.eventId);
  await send(revoked);
  assert.equal(seen[3]!.incidentId, 'b');
});

it('retains acknowledged membership across a failed sibling and requires resync on expiry', async t => {
  const filter = parseChangeFilter({ countries: ['FR'] });
  const sub: IncidentWebhookSubscription = {
    subscriptionId: 'prefix', userId: 'u', signingSecret: 'secret', webhookUrl: 'https://receiver.example',
    accessScope: COMMERCIAL_SCOPE, filter,
    checkpoint: await createInitialSubscriptionCheckpoint(makeSnapshot([]), filter, COMMERCIAL_SCOPE, BASE_NOW),
    state: { enabled: true, revoked: false, consecutiveFailures: 0, firstFailureAtMs: null },
  };
  const outsideWindow = makeIncident({ id: 'old', occurredAt: BASE_NOW - 8 * 86_400_000 });
  const outside = await buildIncidentWebhookEvents(sub, makeSnapshot([outsideWindow]), BASE_NOW);
  assert.deepEqual(outside.events, [], 'webhooks enforce the same rolling seven days as REST');
  const a = makeIncident({ id: 'a', updatedAt: BASE_NOW + 1 });
  const b = makeIncident({ id: 'b', updatedAt: BASE_NOW + 2 });
  const saved: string[] = [];
  let attempts = 0;
  const partial = await dispatchIncidentWebhookCycle([sub], makeSnapshot([a, b]), {
    now: () => BASE_NOW + 3, retryPolicy: { maxAttempts: 1 },
    saveProgress: async s => { saved.push(s.checkpoint); },
    fetchImpl: async () => new Response(null, { status: attempts++ ? 503 : 200 }),
  });
  const next = partial.updatedSubscriptions[0]!;
  assert.equal(partial.summaries[0]?.deliveredCount, 1);
  assert.equal(partial.summaries[0]?.failedCount, 1);
  assert.notEqual(next.checkpoint, sub.checkpoint);
  assert.deepEqual(saved, [sub.checkpoint, sub.checkpoint, next.checkpoint]);
  assert.deepEqual(next.state.pendingIds, ['b']);
  assert.equal(next.state.consecutiveFailures, 1);
  const moved = makeIncident({ id: 'a', revision: 2, updatedAt: BASE_NOW + 4, location: makeLocation({ countryCode: 'DE' }) });
  const replay = await buildIncidentWebhookEvents(next, makeSnapshot([moved, b]), BASE_NOW + 5);
  assert.deepEqual(replay.events.map(e => [e.payload.incidentId, e.payload.changeKind]), [['b', 'upsert'], ['a', 'removed']]);
  assert.equal(replay.events[0]?.payload.eventId, partial.summaries[0]?.metrics[1]?.eventId);
  const expired = await dispatchIncidentWebhookCycle([next], makeSnapshot([b]), {
    now: () => BASE_NOW + 25 * HOUR_MS,
    fetchImpl: async () => { throw new Error('unexpected send'); },
  });
  assert.equal(expired.summaries[0]?.skippedReason, 'resync_required');
  assert.equal(expired.summaries[0]?.failedCount, 1);
  assert.equal(expired.updatedSubscriptions[0]?.checkpoint, next.checkpoint);
  assert.equal(expired.updatedSubscriptions[0]?.state.enabled, false);

  const terminal = { ...sub, state: { enabled: true, revoked: false, consecutiveFailures: 0, firstFailureAtMs: null } };
  const persisted: boolean[] = [];
  let sends = 0;
  await assert.rejects(dispatchIncidentWebhookCycle([terminal], makeSnapshot([a, b]), {
    now: () => BASE_NOW + 3,
    saveProgress: async s => { persisted.push(s.state.enabled); },
    fetchImpl: async () => {
      if (++sends === 1) return new Response(null, { status: 200 });
      t.mock.method(crypto.subtle, 'sign', async () => { throw new Error('checkpoint signing failed'); });
      return new Response(null, { status: 410 });
    },
  }), /checkpoint signing failed/);
  assert.deepEqual(persisted, [true, true, false]);
});

it('dispatches enabled notification rules through the default store, signed pinned transport and progress keys', async t => {
  const redis = await import('../server/_shared/redis.ts');
  const previous = process.env;
  process.env = { ...previous, ...relayEnv };
  redis.__resetKeyPrefixCacheForTests();
  resetIncidentSnapshotMemoForTests();
  t.after(() => { process.env = previous; redis.__resetKeyPrefixCacheForTests(); resetIncidentSnapshotMemoForTests(); });
  stubRelayMailer(t);
  const { encrypt } = require('../scripts/lib/crypto.cjs');
  const transport = require('../scripts/lib/notification-webhook-ssrf.cjs');
  const destination = 'https://receiver.example/secret-path';
  const rule = { userId: 'user', enabled: true, variant: 'full', channels: ['webhook'], eventTypes: ['incident_update'], countries: ['FR'], updatedAt: BASE_NOW };
  const channel = { userId: 'user', _id: 'channel', verified: true, channelType: 'webhook', linkedAt: BASE_NOW,
    webhookEnvelope: encrypt(destination), webhookSecret: encrypt('signing-secret') };
  let tier = 1;
  let dailyLimit: number | null = 0;
  const progressByKey = new Map<string, string>();
  let progress = '';
  let error = '';
  let records: IncidentRecord[] = [];
  const sent: string[] = [];
  t.mock.method(transport, 'assertNotificationWebhookDeliveryUrlSafe', async (url: string) => {
    assert.equal(url, destination);
    return { url, resolvedAddresses: ['93.184.216.34'] };
  });
  t.mock.method(transport, 'postJsonWithPinnedAddress', async (url: string, body: string, headers: Record<string, string>, addresses: string[]) => {
    assert.deepEqual(addresses, ['93.184.216.34']);
    assert.equal(url, destination);
    const expected = buildWebhookDeliveryHeaders({ body, eventType: 'incident_update', secret: 'signing-secret',
      nowMs: BASE_NOW, deliveryId: headers['X-WM-Delivery-Id'] });
    assert.equal(headers['X-WM-Signature'], expected['X-WM-Signature']);
    sent.push(JSON.parse(body).payload.incidentId);
    return new Response(null, { status: 410 });
  });
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const path = decodeURIComponent(url.pathname);
    if (url.hostname === 'fixture.convex.site') {
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer fixture-relay');
      if (path === '/relay/enabled-rules') return Response.json([rule]);
      assert.deepEqual(JSON.parse(String(init.body)), { userId: 'user' });
      if (path === '/relay/entitlement') return Response.json({ tier, webhookDeliveriesPerDay: dailyLimit });
      if (path === '/relay/channels') return Response.json([channel]);
    }
    assert.equal(url.hostname, 'redis.example');
    if (path === '/pipeline') {
      const cmds = JSON.parse(String(init.body)) as string[][];
      return Response.json(cmds.map((cmd) => {
        if (cmd[0] === 'GET' && cmd[1]?.endsWith('incidents:public-safety:v1:store')) {
          return { result: JSON.stringify({ incidents: records }) };
        }
        if (cmd[0] === 'MGET') {
          return { result: Array.from({ length: cmd.length - 1 }, () => null) };
        }
        return { result: [] };
      }));
    }
    if (path.endsWith('incidents:public-safety:v1:store')) return Response.json({ result: JSON.stringify({ incidents: records }) });
    if (path.includes('incidents:webhooks:')) {
      assert.match(path, /^\/get\/preview:12345678:incidents:webhooks:/);
      if (error === 'read') return Response.json({ error: 'unavailable' });
      const key = path.slice('/get/'.length);
      return Response.json({ result: progressByKey.get(key) ?? null });
    }
    if (path === '/') {
      const [command, key, value] = JSON.parse(String(init.body));
      assert.equal(command, 'SET');
      assert.match(key, /^preview:12345678:incidents:webhooks:/);
      if (error === 'write') return Response.json({ error: 'unavailable' });
      progress = value;
      progressByKey.set(key, value);
      return Response.json({ result: 'OK' });
    }
    return Response.json({ result: null });
  });

  let dispatchTime = BASE_NOW;
  const run = () => {
    resetIncidentSnapshotMemoForTests();
    return runIncidentWebhookDispatch({ now: () => dispatchTime, retryPolicy: { maxAttempts: 1 } });
  };
  await run();
  assert.ok(progress);
  const firstGeneration = JSON.parse(progress).state.generation;
  assert.ok(firstGeneration);
  assert.doesNotMatch(progress, /secret-path|signing-secret|webhookEnvelope|accessScope/);
  records = [makeIncident({ id: 'fr' }), makeIncident({ id: 'de', location: makeLocation({ countryCode: 'DE' }) })];
  tier = 0;
  await run();
  tier = 1;
  channel.verified = false;
  await run();
  channel.verified = true;
  rule.eventTypes = [];
  await run();
  assert.deepEqual(sent, []);
  rule.eventTypes = ['incident_update'];
  error = 'read';
  await assert.rejects(run, AggregateError);
  error = '';
  const capped = await run();
  assert.equal(capped.summaries[0].metrics[0].lastError, 'quota_unavailable');
  assert.equal(JSON.parse(progress).state.consecutiveFailures, 0);
  assert.deepEqual(sent, []);
  dailyLimit = null;
  // Unrelated rule edits (e.g. quiet hours) bump updatedAt without abandoning an active checkpoint
  rule.updatedAt = BASE_NOW + 500;
  error = 'write';
  await assert.rejects(run, AggregateError);
  assert.deepEqual(sent, [], 'failed pre-send journal write prevents delivery');
  error = '';
  await run();
  assert.equal(JSON.parse(progress).state.enabled, false);
  assert.equal(JSON.parse(progress).state.generation, firstGeneration);
  await run();
  assert.deepEqual(sent, ['fr']);
  // After resync_required disablement, re-saving/restoring the rule (newer updatedAt) resets progress
  for (const [k, v] of progressByKey.entries()) {
    const parsed = JSON.parse(v);
    parsed.state.disabledReason = 'resync_required';
    parsed.ruleUpdatedAt = BASE_NOW + 500;
    progressByKey.set(k, JSON.stringify(parsed));
  }
  rule.updatedAt = BASE_NOW + 1000;
  const restored = await run();
  assert.equal(restored.summaries.length, 1);
  assert.equal(restored.summaries[0]?.checkpointAdvanced, true);
  assert.equal(JSON.parse(progress).state.enabled, true);
  rule.countries = ['DE'];
  rule.updatedAt = dispatchTime += HOUR_MS;
  await run();
  assert.deepEqual(JSON.parse(progress).countries, ['DE']);
  rule.countries = ['FR'];
  rule.updatedAt = dispatchTime += 48 * HOUR_MS;
  const returned = await run();
  assert.equal(returned.summaries[0]?.checkpointAdvanced, true);
  assert.equal(JSON.parse(progress).state.enabled, true);
  assert.deepEqual(JSON.parse(progress).countries, ['FR']);
  assert.notEqual(JSON.parse(progress).state.generation, firstGeneration);
  assert.equal(progressByKey.size, 1);
});

it('retries stalled Convex reads but not rejected ones, and still fails on an outage or a spent budget', async t => {
  const redis = await import('../server/_shared/redis.ts');
  const previous = process.env;
  process.env = { ...previous, ...relayEnv };
  redis.__resetKeyPrefixCacheForTests();
  resetIncidentSnapshotMemoForTests();
  t.after(() => { process.env = previous; redis.__resetKeyPrefixCacheForTests(); resetIncidentSnapshotMemoForTests(); });
  stubRelayMailer(t);
  t.mock.method(console, 'warn', () => {});
  const rule = { userId: 'user', enabled: true, variant: 'full', channels: ['webhook'], eventTypes: ['incident_update'], countries: ['FR'] };
  const stall = () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); };
  let calls: string[] = [];
  let respond: (path: string, attempt: number) => Response = () => Response.json([]);
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const { hostname, pathname } = new URL(input);
    if (hostname !== 'fixture.convex.site') {
      const store = { result: JSON.stringify({ incidents: [] }) };
      if (pathname !== '/pipeline') return Response.json(store);
      return Response.json((JSON.parse(String(init.body)) as string[][]).map(([command, ...keys]) =>
        command === 'GET' ? store : { result: command === 'MGET' ? keys.map(() => null) : [] }));
    }
    calls.push(pathname);
    return respond(pathname, calls.filter(path => path === pathname).length);
  });
  let now = BASE_NOW;
  const run = () => {
    calls = [];
    return runIncidentWebhookDispatch({ now: () => now, sleep: async (ms: number) => { now += ms; } });
  };

  respond = (_path, attempt) => attempt === 1 ? stall() : Response.json([]);
  assert.deepEqual(await run(), { summaries: [], snapshotUnavailable: false });
  assert.equal(calls.length, 2, 'one stalled rules read is retried');

  respond = (_path, attempt) => attempt === 1 ? new Response(null, { status: 503 }) : Response.json([]);
  await run();
  assert.equal(calls.length, 2, 'a 5xx is retried');

  respond = stall;
  await assert.rejects(run, { name: 'TimeoutError' });
  assert.equal(calls.length, 3, 'an outage still fails after three attempts');

  respond = () => new Response(null, { status: 401 });
  await assert.rejects(run, /HTTP 401/);
  assert.equal(calls.length, 1, 'a rejected credential is not retried');

  respond = () => { now += 235_000; return stall(); };
  await assert.rejects(run, { name: 'TimeoutError' });
  assert.equal(calls.length, 1, 'no retry starts once the run budget cannot fit it');

  // Tier 0 ends the rule after its entitlement read, so no delivery is attempted.
  respond = (path, attempt) => {
    if (path === '/relay/enabled-rules') return Response.json([rule]);
    return attempt === 1 ? stall() : Response.json({ tier: 0 });
  };
  assert.deepEqual(await run(), { summaries: [], snapshotUnavailable: false });
  assert.deepEqual(calls, ['/relay/enabled-rules', '/relay/entitlement', '/relay/entitlement']);

  // Access can end while the channel read stalls, so its retry must not keep the earlier tier.
  respond = (path, attempt) => {
    if (path === '/relay/enabled-rules') return Response.json([rule]);
    if (path === '/relay/entitlement') return Response.json({ tier: attempt === 1 ? 1 : 0 });
    return attempt === 1 ? stall() : Response.json([]);
  };
  assert.deepEqual(await run(), { summaries: [], snapshotUnavailable: false });
  assert.deepEqual(calls, ['/relay/enabled-rules', '/relay/entitlement', '/relay/channels', '/relay/entitlement']);
});

it('isolates slow receivers, bounds concurrency and leaves retries for the next run', async () => {
  const filter = parseChangeFilter({ countries: ['FR'] });
  const checkpoint = await createInitialSubscriptionCheckpoint(makeSnapshot([]), filter, COMMERCIAL_SCOPE, BASE_NOW);
  const rules = Array.from({ length: 8 }, (_, i) => ({
    subscriptionId: String(i), userId: String(i), signingSecret: 'secret', webhookUrl: 'https://receiver.example/' + i,
    accessScope: COMMERCIAL_SCOPE, filter, checkpoint,
    state: { enabled: true, revoked: false, consecutiveFailures: 0, firstFailureAtMs: null },
  }));
  let active = 0, peak = 0, calls = 0;
  const snapshot = makeSnapshot([makeIncident({ id: 'fr', updatedAt: BASE_NOW + 1 })]);
  const deps = {
    now: () => BASE_NOW + 2, loadSubscriptions: async () => rules, saveSubscriptions: async () => {},
    dataSource: { loadSnapshot: async () => snapshot },
    fetchImpl: async () => {
      peak = Math.max(peak, ++active);
      calls++;
      await new Promise(resolve => setTimeout(resolve, 10));
      active--;
      return new Response(null, { status: 503 });
    },
  };
  const result = await runIncidentWebhookDispatch(deps);
  assert.ok(peak > 1 && peak <= 4);
  assert.equal(calls, rules.length);
  assert.equal(result.summaries.length, rules.length);
  assert.ok(result.summaries.every((s: { nextCheckpoint: string }) => s.nextCheckpoint === checkpoint));
  let time = BASE_NOW;
  await assert.rejects(runIncidentWebhookDispatch({ ...deps, now: () => time,
    loadSubscriptions: async () => { time += 250_000; return rules; },
  }), AggregateError);
  assert.equal(calls, rules.length);
});

describe('incident webhooks: SSRF guard, redirects, 24h failure disablement, recovery filter, and relay branches', () => {
  it('includes normalized recovery.filter, sets redirect: manual, and refuses delivery without an explicit transport', async (t) => {
    const filter = parseChangeFilter({ countries: ['FR'], minSeverity: 'high' });
    const cp = await createInitialSubscriptionCheckpoint(makeSnapshot([]), filter, COMMERCIAL_SCOPE, BASE_NOW);
    const snap = makeSnapshot([makeIncident({ id: 'inc-ssrf-1', updatedAt: BASE_NOW + 1000 })]);

    const sub: IncidentWebhookSubscription = {
      subscriptionId: 'sub-ssrf-1',
      userId: 'user-ssrf',
      webhookUrl: 'https://169.254.169.254/latest',
      signingSecret: 'whsec_ssrf',
      accessScope: COMMERCIAL_SCOPE,
      filter,
      checkpoint: cp,
      state: { enabled: true, revoked: false, consecutiveFailures: 0, firstFailureAtMs: null },
    };

    const built = await buildIncidentWebhookEvents(sub, snap, BASE_NOW + 1500);
    assert.equal(built.events.length, 1);
    assert.deepEqual(built.events[0]?.payload.recovery.filter, {
      euOnly: false,
      countries: ['FR'],
      categories: [],
      minSeverity: 'high',
      statuses: ['new', 'developing'],
      minConfidence: null,
      includeApproximate: false,
      includeUnknownLocation: false,
      bbox: null,
      radius: null,
    });

    const fetchSpy = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 200 }));
    const noTransport = { now: () => BASE_NOW + 2000 };
    // @ts-expect-error Exercise an untyped caller that omitted the required transport.
    await assert.rejects(deliverIncidentWebhookEvent(built.events[0]!, { ...sub, webhookUrl: 'https://receiver.example/hook' }, noTransport),
      /requires an explicit transport/);
    assert.equal(fetchSpy.mock.callCount(), 0);
    assert.equal(sub.state.consecutiveFailures, 0);
    let sleepCalls = 0;

    // redirect: 'manual' is passed to fetchImpl and 3xx fails without following or retrying
    let seenRedirect: RequestRedirect | undefined;
    const redirectSub: IncidentWebhookSubscription = {
      ...sub,
      webhookUrl: 'https://hooks.example.com/redirect',
      state: { enabled: true, revoked: false, consecutiveFailures: 0, firstFailureAtMs: null },
    };
    const redirectMetrics = await deliverIncidentWebhookEvent(built.events[0]!, redirectSub, {
      now: () => BASE_NOW + 2000,
      sleep: async () => { sleepCalls++; },
      retryPolicy: { maxAttempts: 3, initialBackoffMs: 1 },
      fetchImpl: async (_url, init) => {
        seenRedirect = init?.redirect;
        return new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/latest' } });
      },
    });
    assert.equal(seenRedirect, 'manual');
    assert.equal(redirectMetrics.delivered, false);
    assert.equal(redirectMetrics.attempts, 1);
    assert.equal(redirectMetrics.lastStatus, 302);
    assert.equal(sleepCalls, 0);
  });

  it('blocks SSRF URLs and private DNS resolutions in runIncidentWebhookDispatch using real assertNotificationWebhookDeliveryUrlSafe with zero retries', async (t) => {
    const dns = require('node:dns').promises;
    const transport = require('../scripts/lib/notification-webhook-ssrf.cjs');
    const postSpy = t.mock.method(transport, 'postJsonWithPinnedAddress', async () => {
      throw new Error('postJsonWithPinnedAddress must not be called for blocked targets');
    });
    t.mock.method(dns, 'lookup', async (hostname: string) => {
      if (hostname === 'rebind-private.example') {
        return [{ address: '10.0.0.1', family: 4 }];
      }
      throw new Error(`unexpected DNS lookup for ${hostname}`);
    });

    const filter = parseChangeFilter({ countries: ['FR'] });
    const checkpoint = await createInitialSubscriptionCheckpoint(makeSnapshot([]), filter, COMMERCIAL_SCOPE, BASE_NOW);
    const snapshot = makeSnapshot([makeIncident({ id: 'inc-ssrf-dispatch', updatedAt: BASE_NOW + 1000 })]);

    const blockedUrls = [
      'http://example.com/hook',
      'https://169.254.169.254/latest',
      'https://10.0.0.1/hook',
      'https://[::1]/hook',
      'https://rebind-private.example/hook',
    ];
    const subs: IncidentWebhookSubscription[] = blockedUrls.map((webhookUrl, idx) => ({
      subscriptionId: `sub-ssrf-${idx}`,
      userId: `user-${idx}`,
      webhookUrl,
      signingSecret: 'whsec_test',
      accessScope: COMMERCIAL_SCOPE,
      filter,
      checkpoint,
      state: { enabled: true, revoked: false, consecutiveFailures: 0, firstFailureAtMs: null },
    }));

    let sleepCalls = 0;
    const result = await runIncidentWebhookDispatch({
      now: () => BASE_NOW + 2000,
      sleep: async () => { sleepCalls++; },
      retryPolicy: { maxAttempts: 3, initialBackoffMs: 1 },
      dataSource: { loadSnapshot: async () => snapshot },
      loadSubscriptions: async () => subs,
      saveSubscriptions: async () => {},
    });

    assert.equal(postSpy.mock.callCount(), 0, 'blocked URLs must never reach postJsonWithPinnedAddress');
    assert.equal(sleepCalls, 0, 'ERR_SSRF_BLOCKED must never sleep/retry');
    assert.equal(result.summaries.length, blockedUrls.length);
    for (const summary of result.summaries) {
      assert.equal(summary.deliveredCount, 0);
      assert.equal(summary.failedCount, 1);
      assert.equal(summary.checkpointAdvanced, false);
      assert.equal(summary.metrics.length, 1);
      assert.equal(summary.metrics[0]?.attempts, 1);
      assert.equal(summary.metrics[0]?.retries, 0);
    }
  });

  it('disables subscription after 10 consecutive 503 failures only once failures span >= 24h', async () => {
    const filter = parseChangeFilter({ countries: ['FR'] });
    const checkpoint = await createInitialSubscriptionCheckpoint(makeSnapshot([]), filter, COMMERCIAL_SCOPE, BASE_NOW);
    const snap = makeSnapshot([makeIncident({ id: 'inc-streak', updatedAt: BASE_NOW + 1000 })]);
    const sub: IncidentWebhookSubscription = {
      subscriptionId: 'sub-streak',
      userId: 'user-streak',
      webhookUrl: 'https://hooks.example.com/streak',
      signingSecret: 'whsec_streak',
      accessScope: COMMERCIAL_SCOPE,
      filter,
      checkpoint,
      state: { enabled: true, revoked: false, consecutiveFailures: 0, firstFailureAtMs: null },
    };

    const built = await buildIncidentWebhookEvents(sub, snap, BASE_NOW + 1500);
    const event = built.events[0]!;
    let clock = BASE_NOW + 2000;
    const failFetch = async () => new Response(null, { status: 503 });

    // 10 consecutive failures within < 24h (spaced 2h apart -> 18h total span) must NOT disable
    for (let i = 0; i < 10; i++) {
      const m = await deliverIncidentWebhookEvent(event, sub, {
        now: () => clock,
        fetchImpl: failFetch,
        retryPolicy: { maxAttempts: 1 },
      });
      assert.equal(m.delivered, false);
      assert.equal(m.disabledSubscription, false);
      assert.equal(sub.state.enabled, true);
      if (i < 9) clock += 2 * HOUR_MS;
    }
    assert.equal(sub.state.consecutiveFailures, 10);
    assert.equal(sub.state.enabled, true, '10 failures spanning < 24h must keep subscription enabled');

    // Still < 24h (23h59m after firstFailureAtMs) -> stays enabled
    clock = sub.state.firstFailureAtMs! + 24 * HOUR_MS - MINUTE_MS;
    const before24h = await deliverIncidentWebhookEvent(event, sub, {
      now: () => clock,
      fetchImpl: failFetch,
      retryPolicy: { maxAttempts: 1 },
    });
    assert.equal(before24h.disabledSubscription, false);
    assert.equal(sub.state.enabled, true);

    // At >= 24h after firstFailureAtMs -> disables subscription
    clock = sub.state.firstFailureAtMs! + 24 * HOUR_MS;
    const at24h = await deliverIncidentWebhookEvent(event, sub, {
      now: () => clock,
      fetchImpl: failFetch,
      retryPolicy: { maxAttempts: 1 },
    });
    assert.equal(at24h.disabledSubscription, true);
    assert.equal(sub.state.enabled, false);
    assert.equal(sub.state.disabledReason, 'HTTP 503');
  });

  it('notification-relay.cjs handles incident_update opt-in, web push tags, and non-critical withdrawals/removals', (t) => {
    const previous = process.env;
    process.env = { ...previous, ...relayEnv };
    t.after(() => { process.env = previous; });
    stubRelayMailer(t);
    const relay = require('../scripts/notification-relay.cjs');
    const withdrawalEvent = {
      eventType: INCIDENT_UPDATE_EVENT_TYPE,
      severity: 'medium',
      payload: { incidentId: 'inc-fr-paris', changeKind: 'withdrawn' },
    };
    const removalEvent = {
      eventType: INCIDENT_UPDATE_EVENT_TYPE,
      severity: 'low',
      payload: { incidentId: 'inc-fr-lyon', changeKind: 'removed' },
    };
    const broadcastEvent = {
      eventType: 'rss_alert',
      severity: 'critical',
      payload: { title: 'Breaking' },
    };

    // ruleMatchesEventType requires explicit opt-in and does not narrow broadcast events
    assert.equal(relay.ruleMatchesEventType({ eventTypes: [] }, withdrawalEvent), false);
    assert.equal(relay.ruleMatchesEventType({ eventTypes: ['rss_alert'] }, withdrawalEvent), false);
    assert.equal(relay.ruleMatchesEventType({ eventTypes: [INCIDENT_UPDATE_EVENT_TYPE] }, withdrawalEvent), true);
    assert.equal(relay.ruleMatchesEventType({ eventTypes: [INCIDENT_UPDATE_EVENT_TYPE] }, broadcastEvent), true);

    // webPushTagFor scopes by incidentId
    assert.equal(relay.webPushTagFor(withdrawalEvent, 'user-42'), 'incident_update:inc-fr-paris:user-42');
    assert.equal(relay.webPushTagFor({ eventType: INCIDENT_UPDATE_EVENT_TYPE, payload: {} }, 'user-42'), 'incident_update:user-42');

    // notifyBlockReason allows non-critical withdrawals and removals under realtime critical-only rules
    const realtimeRule = { digestMode: 'realtime', sensitivity: 'critical', eventTypes: [INCIDENT_UPDATE_EVENT_TYPE] };
    assert.equal(relay.notifyBlockReason(realtimeRule, withdrawalEvent), null);
    assert.equal(relay.notifyBlockReason(realtimeRule, removalEvent), null);
    assert.equal(relay.shouldNotify(realtimeRule, withdrawalEvent), true);
    assert.equal(relay.shouldNotify(realtimeRule, removalEvent), true);
  });
});

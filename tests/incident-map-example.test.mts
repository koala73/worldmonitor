import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { get } from 'node:http';
import { createConnection } from 'node:net';
import {
  IncidentMapStore,
  describeCoverageBanner,
  safeHttpUrl,
  toGeoJsonAndUnlocated,
} from '../examples/incident-map/lib/map-sync.mjs';
import { runCleanEnvironmentDemo } from '../examples/incident-map/demo.mjs';
import {
  MAX_WEBHOOK_BODY_BYTES,
  createIncidentMapServer,
  createRemoteIncidentClient,
} from '../examples/incident-map/server.mjs';

function makeProtoIncident(overrides = {}) {
  return {
    id: overrides.id ?? 'inc-1',
    revision: overrides.revision ?? 1,
    title: overrides.title ?? 'Paris transit incident',
    summary: overrides.summary ?? 'Summary',
    originalLanguage: 'fr',
    incidentClass: 'transport_disruption',
    severity: overrides.severity ?? 'high',
    confidence: 'confirmed',
    lifecycle: overrides.lifecycle ?? 'new',
    timestamps: {
      occurredAt: 1_780_000_000_000,
      firstSeenAt: 1_780_000_060_000,
      updatedAt: overrides.updatedAt ?? 1_780_000_120_000,
      resolvedAt: 0,
      withdrawnAt: 0,
      expiresAt: 0,
    },
    location: overrides.location ?? {
      precision: 'point',
      renderMode: 'exact_pin',
      label: 'Gare du Nord, Paris',
      countryCode: 'FR',
      hasCoordinates: true,
      latitude: 48.8809,
      longitude: 2.3553,
      uncertaintyRadiusKm: 0.5,
      approximate: false,
      areas: [],
    },
    sources: [
      {
        reportId: 'rep-1',
        source: 'Prefecture de Police',
        publisherFamily: 'prefecture-fr',
        authority: 'official',
        language: 'fr',
        originalTitle: 'Notice',
        originalUrl: 'https://prefecture.example.fr/1',
        publishedAt: 1_780_000_000_000,
      },
    ],
  };
}

describe('developer incident map example (#12540)', () => {
  it('converts point, locality, region, and multi-area locations to GeoJSON with uncertainty labels and separates unlocated records', () => {
    const point = makeProtoIncident({ id: 'inc-point' });
    const locality = makeProtoIncident({
      id: 'inc-locality',
      location: {
        precision: 'locality',
        renderMode: 'locality_pin_with_ring',
        label: 'Lyon',
        countryCode: 'FR',
        hasCoordinates: true,
        latitude: 45.764,
        longitude: 4.8357,
        uncertaintyRadiusKm: 6,
        approximate: false,
        areas: [],
      },
    });
    const region = makeProtoIncident({
      id: 'inc-region',
      location: {
        precision: 'region',
        renderMode: 'region_overlay',
        label: 'Occitanie',
        countryCode: 'FR',
        hasCoordinates: true,
        latitude: 43.6,
        longitude: 1.44,
        uncertaintyRadiusKm: 60,
        approximate: true,
        areas: [],
      },
    });
    const multiArea = makeProtoIncident({
      id: 'inc-multi',
      location: {
        precision: 'multi_area',
        renderMode: 'multi_area_overlay',
        label: 'Paris-Lyon corridor',
        countryCode: 'FR',
        hasCoordinates: false,
        latitude: 0,
        longitude: 0,
        uncertaintyRadiusKm: 0,
        approximate: true,
        areas: [
          { name: 'Paris', countryCode: 'FR', hasCoordinates: true, latitude: 48.8566, longitude: 2.3522, uncertaintyRadiusKm: 10 },
          { name: 'Lyon', countryCode: 'FR', hasCoordinates: true, latitude: 45.764, longitude: 4.8357, uncertaintyRadiusKm: 10 },
        ],
      },
    });
    const unknown = makeProtoIncident({
      id: 'inc-unknown',
      location: {
        precision: 'unknown',
        renderMode: 'suppress_pin',
        label: 'France (unspecified)',
        countryCode: 'FR',
        hasCoordinates: false,
        latitude: 0,
        longitude: 0,
        uncertaintyRadiusKm: 0,
        approximate: true,
        areas: [],
      },
    });

    const { geojson, unlocated } = toGeoJsonAndUnlocated([point, locality, region, multiArea, unknown]);
    assert.equal(geojson.type, 'FeatureCollection');
    assert.equal(geojson.features.length, 5); // point + locality + region + 2 multi-area features
    assert.equal(unlocated.length, 1);
    assert.equal(unlocated[0].id, 'inc-unknown');
    assert.equal(unlocated[0].reason, 'unknown_location');

    const byId = new Map(geojson.features.map((f) => [f.id, f]));
    assert.match(byId.get('inc-point').properties.uncertaintyLabel, /exact pin/);
    assert.match(byId.get('inc-locality').properties.uncertaintyLabel, /locality pin/);
    assert.match(byId.get('inc-region').properties.uncertaintyLabel, /approximate region/);
    assert.equal(byId.get('inc-region').properties.approximate, true);
    assert.match(byId.get('inc-multi#area-0').properties.uncertaintyLabel, /multi-area \(Paris\)/);
    assert.equal(byId.get('inc-point').properties.attribution[0].source, 'Prefecture de Police');
  });

  it('distinguishes healthy, quiet, degraded, stale, unavailable, and unsupported coverage states', () => {
    assert.equal(describeCoverageBanner({ state: 'healthy', healthySourceCount: 3, expectedSourceCount: 3 }, false, 2).kind, 'healthy');
    assert.equal(describeCoverageBanner({ state: 'healthy', healthySourceCount: 3, expectedSourceCount: 3 }, false, 0).kind, 'quiet');
    assert.equal(describeCoverageBanner({ state: 'partial', degradedCountries: ['FR'] }, false, 1).kind, 'degraded');
    assert.equal(describeCoverageBanner({ state: 'stale' }, false, 1).kind, 'stale');
    assert.equal(describeCoverageBanner({ state: 'outage' }, false, 0).kind, 'unavailable');
    assert.equal(describeCoverageBanner({ state: 'healthy' }, true, 0).kind, 'unavailable');
    assert.equal(describeCoverageBanner({ state: 'unsupported' }, false, 0).kind, 'unsupported');
  });

  it('recovers automatically when a snapshot cursor expires mid-pagination', async () => {
    const store = new IncidentMapStore();
    let call = 0;
    const state = await store.backfill(async (q) => {
      call += 1;
      if (call === 1) {
        return {
          incidents: [makeProtoIncident({ id: 'inc-a' })],
          hasMore: true,
          nextCursor: 'cursor-page-2',
          syncCheckpoint: 'ckpt-1',
          coverage: { state: 'healthy', healthySourceCount: 2, expectedSourceCount: 2 },
          upstreamUnavailable: false,
        };
      }
      if (call === 2 && q.cursor === 'cursor-page-2') {
        throw new Error('HTTP 400: CURSOR_EXPIRED');
      }
      return {
        incidents: [makeProtoIncident({ id: 'inc-a' }), makeProtoIncident({ id: 'inc-b' })],
        hasMore: false,
        nextCursor: '',
        syncCheckpoint: 'ckpt-2',
        coverage: { state: 'healthy', healthySourceCount: 2, expectedSourceCount: 2 },
        upstreamUnavailable: false,
      };
    }, { countries: ['FR'], pageSize: 1 }, 1_780_000_200_000);

    assert.equal(state.pinCount, 2);
    assert.equal(state.stats.expiredCheckpointRecoveries, 1);
  });

  it('runs the clean-environment demo against #12538 handlers without leaking API keys or webhook secrets', async () => {
    const result = await runCleanEnvironmentDemo();
    assert.equal(result.initialState.pinCount, 2);
    assert.equal(result.initialState.unlocatedCount, 1);
    assert.equal(result.afterWebhook.pinCount, 1);
    assert.equal(result.recovered.syncMode, 'fallback_full_backfill');
    assert.equal(result.recovered.stats.expiredCheckpointRecoveries, 1);
  });

  it('redacts server secrets even if an upstream error message echoes them', async () => {
    const logs = [];
    const secretKey = 'wm_super_secret_key_for_redaction_test';
    const app = createIncidentMapServer({
      apiKey: secretKey,
      webhookSecret: 'whsec_super_secret_for_redaction_test',
      log: (line) => logs.push(line),
      fetchListIncidents: async () => {
        throw new Error(`upstream failed with ${secretKey}`);
      },
      fetchListIncidentChanges: async () => {
        throw new Error(`changes failed with ${secretKey}`);
      },
    });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const port = app.server.address().port;
    try {
      const origin = `http://127.0.0.1:${port}`;
      for (const headers of [{}, { origin: 'https://external.example' }, { origin, 'Sec-Fetch-Site': 'cross-site' }]) {
        const blocked = await fetch(`${origin}/api/reconcile`, { method: 'POST', headers });
        assert.equal(blocked.status, 403);
      }
      assert.deepEqual(logs, []);
      const res = await fetch(`${origin}/api/reconcile`, { method: 'POST', headers: { origin } });
      assert.equal(res.status, 502);
      const body = await res.text();
      assert.equal(body.includes(secretKey), false);
      assert.equal(logs.join('\n').includes(secretKey), false);
      assert.ok(logs.some((line) => line.includes('[REDACTED]')));
    } finally {
      await new Promise((resolve) => app.server.close(resolve));
    }
  });

  it('rejects oversized unauthenticated webhook payloads with HTTP 413 before buffering', async () => {
    const app = createIncidentMapServer({
      apiKey: 'wm_test',
      webhookSecret: 'whsec_test',
      fetchListIncidents: async () => ({ incidents: [], hasMore: false, nextCursor: '', syncCheckpoint: 'cp-0' }),
      fetchListIncidentChanges: async () => ({ changes: [], caughtUp: true, hasMore: false, nextCheckpoint: 'cp-0' }),
    });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const port = app.server.address().port;
    try {
      const oversized = 'x'.repeat(MAX_WEBHOOK_BODY_BYTES + 1024);
      const res = await fetch(`http://127.0.0.1:${port}/webhooks/incidents`, {
        method: 'POST',
        body: oversized,
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(res.status, 413);
    } finally {
      await new Promise((resolve) => app.server.close(resolve));
    }
  });

  it('retains revision tombstones, keeps reconciled checkpoint behind missed sibling webhooks, and enforces backfill time window on reconcile', async () => {
    const nowMs = 1_780_000_200_000;
    const store = new IncidentMapStore();
    await store.backfill(async () => ({
      incidents: [makeProtoIncident({ id: 'inc-live', revision: 1 })],
      hasMore: false,
      nextCursor: '',
      syncCheckpoint: 'cp-reconciled-0',
      coverage: { state: 'healthy', healthySourceCount: 2, expectedSourceCount: 2 },
      upstreamUnavailable: false,
    }), { countries: ['FR'] }, nowMs);

    // 1. Remove at revision 2, then receive delayed revision 1 upsert -> must NOT resurrect
    store.removeIncident('inc-live', 2);
    assert.equal(store.getPublicState(nowMs).pinCount, 0);
    store.upsertIncident(makeProtoIncident({ id: 'inc-live', revision: 1 }));
    assert.equal(store.getPublicState(nowMs).pinCount, 0, 'stale revision must not resurrect removed pin');

    // 2. Receive webhook B carrying a newer recovery checkpoint -> store.checkpoint must stay at cp-reconciled-0
    const secret = 'whsec_batch_recovery';
    const rawBody = JSON.stringify({
      version: '1',
      eventType: 'incident_update',
      payload: {
        eventId: 'evt-b',
        incidentId: 'inc-b',
        revision: 1,
        changeKind: 'upsert',
        recovery: { endpoint: '/api/incidents/v1/list-incident-changes', checkpoint: 'cp-after-batch' },
        incident: makeProtoIncident({ id: 'inc-b', revision: 1 }),
      },
    });
    const ts = String(Math.floor(nowMs / 1000));
    const deliveryId = 'del-b';
    const sig = createHmac('sha256', secret).update(`${ts}.${deliveryId}.${rawBody}`).digest('hex');
    const whRes = store.applyWebhook(rawBody, {
      'x-wm-timestamp': ts,
      'x-wm-delivery-id': deliveryId,
      'x-wm-signature': `sha256=${sig}`,
    }, secret, nowMs);
    assert.equal(whRes.ok, true);
    assert.equal(store.checkpoint, 'cp-reconciled-0', 'single webhook must not advance reconciled checkpoint');

    // 3. Reconcile replays missed sibling inc-a AND filters out an out-of-window (> 7 days old) incident
    const seenCheckpoints = [];
    const oldIncident = makeProtoIncident({
      id: 'inc-too-old',
      revision: 1,
      updatedAt: nowMs - 10 * 24 * 60 * 60 * 1000,
    });
    oldIncident.timestamps.occurredAt = nowMs - 10 * 24 * 60 * 60 * 1000;

    const reconciled = await store.reconcile(
      async (q) => {
        seenCheckpoints.push(q.checkpoint);
        return {
          changes: [
            { changeType: 'upsert', incidentId: 'inc-a', revision: 1, incident: makeProtoIncident({ id: 'inc-a', revision: 1 }) },
            { changeType: 'upsert', incidentId: 'inc-too-old', revision: 1, incident: oldIncident },
          ],
          caughtUp: true,
          hasMore: false,
          nextCheckpoint: 'cp-reconciled-1',
          coverage: { state: 'healthy', healthySourceCount: 2, expectedSourceCount: 2 },
          upstreamUnavailable: false,
        };
      },
      async () => ({ incidents: [], hasMore: false, nextCursor: '', syncCheckpoint: 'cp-fallback' }),
      { countries: ['FR'] },
      nowMs,
    );
    assert.deepEqual(seenCheckpoints, ['cp-reconciled-0']);
    assert.equal(store.checkpoint, 'cp-reconciled-1');
    const ids = reconciled.geojson.features.map((f) => f.id).sort();
    assert.deepEqual(ids, ['inc-a', 'inc-b']);
  });

  it('returns HTTP 400 for malformed request targets without crashing the receiver', async () => {
    const app = createIncidentMapServer({
      apiKey: 'wm_test',
      webhookSecret: 'whsec_test',
      fetchListIncidents: async () => ({ incidents: [], hasMore: false, nextCursor: '', syncCheckpoint: 'cp-0' }),
      fetchListIncidentChanges: async () => ({ changes: [], caughtUp: true, hasMore: false, nextCheckpoint: 'cp-0' }),
    });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const port = app.server.address().port;
    try {
      const rawResponse = await new Promise((resolve, reject) => {
        const socket = createConnection({ host: '127.0.0.1', port }, () => {
          socket.write('GET // HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
        });
        let data = '';
        socket.on('data', (chunk) => { data += chunk.toString('utf8'); });
        socket.on('end', () => resolve(data));
        socket.on('error', reject);
      });
      assert.ok(String(rawResponse).startsWith('HTTP/1.1 400'));

      for (const headers of [{ host: 'external.example' }, { 'sec-fetch-site': 'cross-site' }, { origin: 'https://external.example' }]) {
        const status = await new Promise((resolve, reject) => {
          get({ hostname: '127.0.0.1', port, path: '/api/map-state', headers, signal: AbortSignal.timeout(5000) }, res => {
            res.resume();
            resolve(res.statusCode);
          }).on('error', reject);
        });
        assert.equal(status, 403);
      }
      const followUp = await fetch(`http://127.0.0.1:${port}/api/map-state`, {
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(followUp.status, 200);
    } finally {
      await new Promise((resolve) => app.server.close(resolve));
    }
  });
});

it('keeps the last complete map through a page outage and restarts at page one', async () => {
  const store = new IncidentMapStore();
  const now = 1_780_000_200_000;
  const complete = async () => ({ incidents: [makeProtoIncident()], syncCheckpoint: 'good' });
  await store.backfill(complete, {}, now);
  const partial = await store.backfill(async q => q.cursor
    ? { upstreamUnavailable: true }
    : { incidents: [], hasMore: true, nextCursor: 'next', syncCheckpoint: 'partial' }, {}, now);
  assert.equal(partial.upstreamUnavailable, true);
  assert.equal(partial.pinCount, 1);
  assert.equal(store.checkpoint, 'good');
  await store.reconcile(() => assert.fail('partial cursor resumed'), async q => {
    assert.equal(q.cursor, undefined);
    return complete();
  }, {}, now);
  assert.equal(store.getPublicState().upstreamUnavailable, false);
});

it('blocks equal-revision redelivery until REST confirms reentry, and ages out quiet pins', async () => {
  const store = new IncidentMapStore();
  const incident = makeProtoIncident();
  const now = 1_780_000_200_000;
  const list = async () => ({ incidents: [incident], syncCheckpoint: 'good' });
  await store.backfill(list, {}, now);
  store.removeIncident(incident.id, 1);
  assert.equal(store.upsertIncident(incident), false);
  const page = { caughtUp: true, nextCheckpoint: 'next' };
  await store.reconcile(async () => ({ ...page, changes: [{ changeType: 'upsert', incident }] }), list, {}, now);
  assert.equal(store.getPublicState(now).pinCount, 1);
  await store.reconcile(async () => page, list, {}, now + 7 * 86400000);
  assert.equal(store.getPublicState(now + 7 * 86400000).pinCount, 0);
  await store.backfill(list, { from: now - 300000 }, now);
  await store.reconcile(async () => page, list, { from: now - 300000 }, now + 7 * 86400000);
  assert.equal(store.getPublicState(now + 7 * 86400000).pinCount, 1);
});

it('excludes out-of-scope low-severity, wrong-country, and non-matching lifecycle webhooks from map pins', async () => {
  const store = new IncidentMapStore();
  const now = 1_780_000_200_000;
  const query = { countries: ['FR'], minSeverity: 'medium', statuses: ['new', 'developing'] };
  await store.backfill(async () => ({ incidents: [], syncCheckpoint: 'cp-0' }), query, now);

  const lowFr = makeProtoIncident({ id: 'inc-low-fr', severity: 'low', revision: 1 });
  const medDe = makeProtoIncident({ id: 'inc-med-de', severity: 'medium', revision: 1 });
  medDe.location.countryCode = 'DE';
  medDe.location.countryCodes = ['DE'];
  const crossBorder = makeProtoIncident({ id: 'inc-de-fr', severity: 'medium', revision: 1 });
  crossBorder.location.countryCode = 'DE';
  crossBorder.location.countryCodes = ['DE', 'FR'];
  const resolvedFr = makeProtoIncident({ id: 'inc-res-fr', severity: 'high', lifecycle: 'resolved', revision: 1 });
  const medFr = makeProtoIncident({ id: 'inc-med-fr', severity: 'medium', revision: 1 });

  assert.equal(store.upsertIncident(lowFr), false);
  assert.equal(store.upsertIncident(medDe), false);
  assert.equal(store.upsertIncident(resolvedFr), false);
  assert.equal(store.getPublicState(now).pinCount, 0);

  assert.equal(store.upsertIncident(medFr), true);
  assert.equal(store.upsertIncident(crossBorder), true, 'cross-border DE/FR incident must match FR query');
  assert.equal(store.getPublicState(now).pinCount, 2);

  // Downgrading below minSeverity removes the pin
  assert.equal(store.upsertIncident(makeProtoIncident({ id: 'inc-med-fr', severity: 'low', revision: 2 })), false);
  assert.equal(store.getPublicState(now).pinCount, 1);
});

it('preserves a brand-new incident delivered via signed webhook between backfill pages and deduplicates replays', async () => {
  const store = new IncidentMapStore();
  const now = 1_780_000_200_000;
  const secret = 'whsec_mid_backfill';
  const sign = (rawBody, deliveryId) => {
    const ts = String(Math.floor(now / 1000));
    const sig = createHmac('sha256', secret).update(`${ts}.${deliveryId}.${rawBody}`).digest('hex');
    return {
      'x-wm-timestamp': ts,
      'x-wm-delivery-id': deliveryId,
      'x-wm-signature': `sha256=${sig}`,
    };
  };

  let releasePage2;
  const page2Gate = new Promise((resolve) => { releasePage2 = resolve; });
  let page1Returned;
  const page1Done = new Promise((resolve) => { page1Returned = resolve; });

  const backfillPromise = store.backfill(async (q) => {
    if (!q.cursor) {
      page1Returned();
      return {
        incidents: [makeProtoIncident({ id: 'inc-page-1', revision: 1 })],
        hasMore: true,
        nextCursor: 'cursor-2',
        syncCheckpoint: 'cp-1',
        coverage: { state: 'healthy', healthySourceCount: 2, expectedSourceCount: 2 },
        upstreamUnavailable: false,
      };
    }
    await page2Gate;
    return {
      incidents: [makeProtoIncident({ id: 'inc-page-2', revision: 1 })],
      hasMore: false,
      nextCursor: '',
      syncCheckpoint: 'cp-2',
      coverage: { state: 'healthy', healthySourceCount: 2, expectedSourceCount: 2 },
      upstreamUnavailable: false,
    };
  }, { countries: ['FR'], pageSize: 1 }, now);

  await page1Done;

  // Signed upsert for brand-new incident arrives while page 2 is in flight
  const rawBody = JSON.stringify({
    version: '1',
    eventType: 'incident_update',
    payload: {
      eventId: 'evt-mid-backfill-new',
      incidentId: 'inc-brand-new',
      revision: 1,
      changeKind: 'upsert',
      recovery: { endpoint: '/api/incidents/v1/list-incident-changes', checkpoint: 'cp-wh' },
      incident: makeProtoIncident({ id: 'inc-brand-new', revision: 1, title: 'Arrived mid-backfill' }),
    },
  });
  const first = store.applyWebhook(rawBody, sign(rawBody, 'del-mid-1'), secret, now);
  assert.equal(first.ok, true);
  assert.equal(first.duplicate, false);

  // Duplicate delivery during backfill must still be deduplicated
  const dup = store.applyWebhook(rawBody, sign(rawBody, 'del-mid-2'), secret, now);
  assert.equal(dup.ok, true);
  assert.equal(dup.duplicate, true);

  // Live map must not have been mutated mid-backfill
  assert.equal(store.incidents.has('inc-brand-new'), false);
  assert.equal(store.highestRevisionById.has('inc-brand-new'), false);

  releasePage2();
  const state = await backfillPromise;
  const ids = state.geojson.features.map((f) => f.id).sort();
  assert.deepEqual(ids, ['inc-brand-new', 'inc-page-1', 'inc-page-2']);
  assert.equal(state.stats.webhooksAccepted, 1);
  assert.equal(state.stats.webhooksDuplicate, 1);
});

it('safeHttpUrl rejects javascript:, data:, and malformed URLs and sanitizes attribution', () => {
  assert.equal(safeHttpUrl('https://prefecture.example.fr/notice?id=1'), 'https://prefecture.example.fr/notice?id=1');
  assert.equal(safeHttpUrl('http://example.com/a'), 'http://example.com/a');
  assert.equal(safeHttpUrl('javascript:alert(1)'), '');
  assert.equal(safeHttpUrl('JAVASCRIPT:alert(1)'), '');
  assert.equal(safeHttpUrl('data:text/html,<script>alert(1)</script>'), '');
  assert.equal(safeHttpUrl('vbscript:msgbox(1)'), '');
  assert.equal(safeHttpUrl('not a url'), '');
  assert.equal(safeHttpUrl(''), '');
  assert.equal(safeHttpUrl(null), '');

  const inc = makeProtoIncident({ id: 'inc-xss' });
  inc.sources = [
    { ...inc.sources[0], originalUrl: 'javascript:alert(1)' },
    { ...inc.sources[0], originalUrl: 'https://safe.example.fr/ok' },
  ];
  const { geojson } = toGeoJsonAndUnlocated([inc]);
  assert.equal(geojson.features[0].properties.attribution[0].url, '');
  assert.equal(geojson.features[0].properties.attribution[1].url, 'https://safe.example.fr/ok');
});

function deliverChange(store, now, payload) {
  const raw = JSON.stringify({ payload });
  const ts = String(Math.floor(now / 1000));
  const id = payload.eventId;
  const sig = createHmac('sha256', 'test').update(`${ts}.${id}.${raw}`).digest('hex');
  return store.applyWebhook(raw, {
    'x-wm-timestamp': ts, 'x-wm-delivery-id': id, 'x-wm-signature': `sha256=${sig}`,
  }, 'test', now);
}

it('keeps a removal ahead of a pending changes page until a later REST observation', async () => {
  const store = new IncidentMapStore();
  const now = 1_780_000_200_000;
  const incident = makeProtoIncident();
  const list = async () => ({ incidents: [incident], syncCheckpoint: 'initial' });
  await store.backfill(list, {}, now);
  const page = { caughtUp: true, nextCheckpoint: 'next', changes: [{ changeType: 'upsert', incident }] };
  const gate = Promise.withResolvers();
  const pending = store.reconcile(() => gate.promise, list, {}, now);
  deliverChange(store, now, { eventId: 'remove', incidentId: incident.id, changeKind: 'remove', revision: 1 });
  gate.resolve(page);
  const state = await pending;
  assert.equal(state.pinCount, 0);
  assert.equal(state.syncMode, 'reconcile_incomplete');
  assert.equal(store.checkpoint, 'initial');
  assert.equal((await store.reconcile(async () => assert.fail('must reload snapshot'), list, {}, now)).pinCount, 1);
});

it('automatically confirms equal-revision webhook re-entry against a fresh snapshot', async () => {
  const now = 1_780_000_200_000;
  const store = new IncidentMapStore();
  const incident = makeProtoIncident();
  let eligible = true;
  const list = async () => ({ incidents: eligible ? [incident] : [], syncCheckpoint: 'snapshot' });
  await store.backfill(list, {}, now);
  deliverChange(store, now, { eventId: 'remove', incidentId: incident.id, changeKind: 'remove', revision: 1 });
  for (eligible of [false, true]) {
    const payload = { eventId: String(eligible), incidentId: incident.id, changeKind: 'upsert', incident };
    assert.equal(deliverChange(store, now, payload).duplicate, false);
    assert.equal(store.getPublicState(now).pinCount, 0);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(store.getPublicState(now).pinCount, Number(eligible));
  }
  assert.equal(store.stats.backfills, 3);
});

it('does not revert a queued query change when confirming re-entry', async () => {
  const store = new IncidentMapStore();
  const now = 1_780_000_200_000;
  const incident = makeProtoIncident();
  const list = async () => ({ incidents: [incident], syncCheckpoint: 'initial' });
  await store.backfill(list, {}, now);
  const gate = Promise.withResolvers();
  const pending = store.reconcile(() => gate.promise, list, {}, now);
  const switched = store.backfill(async () => ({ incidents: [], syncCheckpoint: 'new' }), { countries: ['DE'] }, now);
  deliverChange(store, now, { eventId: 'remove', incidentId: incident.id, changeKind: 'remove', revision: 1 });
  deliverChange(store, now, { eventId: 'return', incidentId: incident.id, changeKind: 'upsert', incident });
  gate.resolve({ caughtUp: true, nextCheckpoint: 'next' });
  await Promise.all([pending, switched]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.checkpoint, 'new');
  assert.equal(store.getPublicState(now).pinCount, 0);
});

it('refreshes rolling pin and unlocated counts on polling while preserving fixed windows', async () => {
  const incident = makeProtoIncident();
  const unlocated = makeProtoIncident({ id: 'unknown', location: { precision: 'unknown' } });
  const start = incident.timestamps.occurredAt;
  let clock = start;
  const app = createIncidentMapServer({
    now: () => clock,
    fetchListIncidents: async () => ({ incidents: [incident, unlocated] }),
    fetchListIncidentChanges: async () => assert.fail('poll should only read local state'),
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  try {
    const poll = async () => {
      const res = await fetch(`http://127.0.0.1:${app.server.address().port}/api/map-state`);
      const state = await res.json();
      return [state.pinCount, state.unlocatedCount, state.totalIncidents];
    };
    await app.backfill({ includeUnknownLocation: true });
    clock += 7 * 86400000;
    assert.deepEqual(await poll(), [1, 1, 2]);
    clock++;
    assert.deepEqual(await poll(), [0, 0, 0]);
    for (const bounds of [{ from: start }, { to: start }, { from: start, to: start }]) {
      await app.backfill({ ...bounds, includeUnknownLocation: true });
      assert.deepEqual(await poll(), [1, 1, 2]);
    }
  } finally {
    await new Promise(resolve => app.server.close(resolve));
  }
});

it('applies REST category, confidence, EU, spatial, lifecycle and time limits to live updates', async () => {
  const now = 1_780_000_200_000;
  const store = new IncidentMapStore();
  const incident = makeProtoIncident();
  const query = {
    euOnly: true, countries: ['FR,US'], categories: ['TRANSPORT_DISRUPTION'], minConfidence: 'corroborated',
    bbox: '2,48,3,49', lat: 48.88, lon: 2.35, radiusKm: 5, to: now, includeUnknownLocation: true,
  };
  const list = async () => ({ incidents: [], syncCheckpoint: 'initial' });
  await store.backfill(list, query, now);
  const located = patch => ({ location: { ...incident.location, eligibleForPreciseMapQuery: true, ...patch } });
  const updates = [
    located({}), { incidentClass: 'hazard_weather' }, { confidence: 'single_source' }, { lifecycle: 'resolved' },
    located({ countryCode: 'US' }), located({ countryCode: '' }), located({ longitude: 2.9 }),
    located({ precision: 'unknown' }), located({ eligibleForPreciseMapQuery: false }),
    { timestamps: { occurredAt: now + 1 } },
  ];
  for (const [index, patch] of updates.entries()) {
    const id = String(index);
    const result = deliverChange(store, now, {
      incidentId: id, eventId: id, changeKind: 'upsert', incident: { ...incident, ...located({}), ...patch, id },
    });
    assert.equal(result.ok, true);
    assert.equal(store.incidents.has(id), index === 0, JSON.stringify(patch));
  }
  const area = { ...incident, location: { precision: 'multi_area', countryCodes: ['FR'], areas: [incident.location] } };
  await store.backfill(list, { ...query, includeApproximate: true }, now);
  assert.equal(store.upsertIncident(area), true);
  await store.backfill(list, { bbox: '0,0,1,1', includeApproximate: true }, now);
  assert.equal(store.upsertIncident({ ...area, id: 'outside' }), false);
  const unknown = { ...incident, id: 'unknown', ...located({ precision: 'unknown' }) };
  await store.backfill(list, {}, now);
  assert.equal(store.upsertIncident(unknown), false);
  await store.backfill(list, { includeUnknownLocation: true }, now);
  assert.equal(store.upsertIncident({ ...unknown, revision: 2 }), true);
});

it('replays accepted withdrawals on unavailable and rejected backfills and releases queued syncs', async () => {
  const now = 1_780_000_200_000;
  for (const throws of [false, true]) {
    const store = new IncidentMapStore();
    await store.backfill(async () => ({ incidents: [makeProtoIncident()], syncCheckpoint: 'old' }), {}, now);
    const gate = Promise.withResolvers();
    const pending = store.backfill(async () => {
      await gate.promise;
      if (throws) throw new Error('offline');
      return { upstreamUnavailable: true };
    }, {}, now);
    let started = false;
    const next = store.reconcile(() => assert.fail('must retry snapshot'), async () => {
      started = true;
      assert.equal(store.incidents.size, 0);
      assert.equal(store.highestRevisionById.get('inc-1'), 2);
      return { incidents: [], syncCheckpoint: 'new' };
    }, {}, now);
    await Promise.resolve();
    assert.equal(started, false);
    const withdrawal = { incidentId: 'inc-1', revision: 2, eventId: 'withdraw', changeKind: 'remove' };
    assert.equal(deliverChange(store, now, withdrawal).duplicate, false);
    gate.resolve();
    if (throws) await assert.rejects(pending, /offline/);
    else assert.equal((await pending).pinCount, 0);
    assert.equal((await next).syncMode, 'backfilled');
    assert.equal(deliverChange(store, now, withdrawal).duplicate, true);
  }
});

it('resumes capped reconciliation from the last advancing checkpoint', async () => {
  const now = 1_780_000_200_000;
  const store = new IncidentMapStore();
  const list = async () => ({ incidents: [], syncCheckpoint: 'start', coverage: { state: 'healthy' } });
  await store.backfill(list, {}, now);
  const state = await store.reconcile(async () => ({ caughtUp: false, hasMore: true, nextCheckpoint: 'progress' }), list, {}, now, 1);
  assert.equal(state.syncMode, 'reconcile_incomplete');
  assert.equal(state.stats.reconciliations, 0);
  assert.equal(state.coverage.state, 'healthy');
  const done = await store.reconcile(async ({ checkpoint }) => {
    assert.equal(checkpoint, 'progress');
    return { caughtUp: true, nextCheckpoint: 'done' };
  }, list, {}, now);
  assert.equal(done.syncMode, 'reconciled');
});

it('reports a stalled checkpoint and requires a snapshot even with a matching webhook', async () => {
  const now = 1_780_000_200_000;
  const store = new IncidentMapStore();
  await store.backfill(async () => ({
    incidents: [makeProtoIncident({ id: 'inc-1' })],
    hasMore: false,
    nextCursor: '',
    syncCheckpoint: 'cp-stuck',
    coverage: { state: 'healthy', healthySourceCount: 2, expectedSourceCount: 2 },
    upstreamUnavailable: false,
  }), { countries: ['FR'] }, now);

  let changeCalls = 0;
  const state = await store.reconcile(
    async (q) => {
      changeCalls += 1;
      return {
        changes: [],
        caughtUp: false,
        hasMore: true,
        nextCheckpoint: q.checkpoint, // non-advancing!
        coverage: { state: 'healthy', healthySourceCount: 2, expectedSourceCount: 2 },
        upstreamUnavailable: false,
      };
    },
    async () => assert.fail('unexpected backfill'),
    { countries: ['FR'] },
    now,
  );
  assert.equal(changeCalls, 1, 'reconcile must stop immediately on non-advancing checkpoint');
  assert.equal(state.syncMode, 'reconcile_stalled');
  assert.equal(state.stats.reconciliations, 0);

  // Guard adopting payload.recovery.checkpoint when recovery.filter does not match store query
  const guarded = new IncidentMapStore({ query: { countries: ['FR'] } });
  const secret = 'whsec_filter_guard';
  const sign = (rawBody, deliveryId) => {
    const ts = String(Math.floor(now / 1000));
    const sig = createHmac('sha256', secret).update(`${ts}.${deliveryId}.${rawBody}`).digest('hex');
    return {
      'x-wm-timestamp': ts,
      'x-wm-delivery-id': deliveryId,
      'x-wm-signature': `sha256=${sig}`,
    };
  };
  const mismatchedBody = JSON.stringify({
    version: '1',
    eventType: 'incident_update',
    payload: {
      eventId: 'evt-mismatch',
      incidentId: 'inc-de',
      revision: 1,
      changeKind: 'upsert',
      recovery: {
        endpoint: '/api/incidents/v1/list-incident-changes',
        checkpoint: 'cp-de-only',
        filter: {
          euOnly: false,
          countries: ['DE'],
          categories: [],
          minSeverity: null,
          statuses: ['new', 'developing'],
          minConfidence: null,
          includeApproximate: false,
          includeUnknownLocation: false,
          bbox: null,
          radius: null,
        },
      },
      incident: makeProtoIncident({ id: 'inc-de' }),
    },
  });
  guarded.applyWebhook(mismatchedBody, sign(mismatchedBody, 'del-mm-1'), secret, now);
  assert.equal(guarded.checkpoint, '', 'mismatched recovery.filter must not adopt checkpoint');

  const matchingBody = JSON.stringify({
    version: '1',
    eventType: 'incident_update',
    payload: {
      eventId: 'evt-match',
      incidentId: 'inc-fr',
      revision: 1,
      changeKind: 'upsert',
      recovery: {
        endpoint: '/api/incidents/v1/list-incident-changes',
        checkpoint: 'cp-fr-match',
        filter: {
          euOnly: false,
          countries: ['FR'],
          categories: [],
          minSeverity: null,
          statuses: ['new', 'developing'],
          minConfidence: null,
          includeApproximate: false,
          includeUnknownLocation: false,
          bbox: null,
          radius: null,
        },
      },
      incident: makeProtoIncident({ id: 'inc-fr' }),
    },
  });
  guarded.applyWebhook(matchingBody, sign(matchingBody, 'del-mm-2'), secret, now);
  assert.equal(guarded.lastWebhookRecoveryCheckpoint, 'cp-fr-match');
  assert.equal(guarded.checkpoint, '');
  const snapshot = await guarded.reconcile(() => assert.fail('missing initial snapshot'), async () => ({
    incidents: [makeProtoIncident({ id: 'inc-fr' }), makeProtoIncident({ id: 'unchanged' })], syncCheckpoint: 'full',
  }), { countries: ['FR'] }, now);
  assert.equal(snapshot.totalIncidents, 2);
  assert.equal(guarded.checkpoint, 'full');
});

it('createRemoteIncidentClient serializes GET paths, queries, X-WorldMonitor-Key header, and throws on non-OK', async (t) => {
  const requests = [];
  let nextStatus = 200;
  let nextBody = JSON.stringify({ incidents: [], hasMore: false, nextCursor: '', syncCheckpoint: 'cp-1' });
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = input instanceof URL ? input : new URL(String(input));
    requests.push({ url, method: init?.method, headers: init?.headers });
    return new Response(nextBody, { status: nextStatus, headers: { 'Content-Type': 'application/json' } });
  });

  const client = createRemoteIncidentClient({
    apiBaseUrl: 'https://api.worldmonitor.app',
    apiKey: 'wm_test_key_123',
  });

  await client.fetchListIncidents({
    euOnly: true,
    countries: ['FR', 'DE'],
    bbox: '1.4,48.1,3.5,49.2',
    lat: 48.85,
    lon: 2.35,
    radiusKm: 50,
    includeApproximate: true,
    includeUnknownLocation: true,
    from: 1000,
    to: 2000,
    timeField: 'updated_at',
    categories: ['transport_disruption', 'hazard_weather'],
    minSeverity: 'high',
    statuses: ['new', 'developing'],
    minConfidence: 'corroborated',
    pageSize: 25,
    cursor: 'cur-1',
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'GET');
  assert.equal(requests[0].headers['X-WorldMonitor-Key'], 'wm_test_key_123');
  assert.equal(requests[0].url.pathname, '/api/incidents/v1/list-incidents');
  assert.equal(requests[0].url.searchParams.get('eu_only'), 'true');
  assert.deepEqual(requests[0].url.searchParams.getAll('countries'), ['FR', 'DE']);
  assert.equal(requests[0].url.searchParams.get('bbox'), '1.4,48.1,3.5,49.2');
  assert.equal(requests[0].url.searchParams.get('lat'), '48.85');
  assert.equal(requests[0].url.searchParams.get('lon'), '2.35');
  assert.equal(requests[0].url.searchParams.get('radius_km'), '50');
  assert.equal(requests[0].url.searchParams.get('include_approximate'), 'true');
  assert.equal(requests[0].url.searchParams.get('include_unknown_location'), 'true');
  assert.equal(requests[0].url.searchParams.get('from'), '1000');
  assert.equal(requests[0].url.searchParams.get('to'), '2000');
  assert.equal(requests[0].url.searchParams.get('time_field'), 'updated_at');
  assert.deepEqual(requests[0].url.searchParams.getAll('categories'), ['transport_disruption', 'hazard_weather']);
  assert.equal(requests[0].url.searchParams.get('min_severity'), 'high');
  assert.deepEqual(requests[0].url.searchParams.getAll('statuses'), ['new', 'developing']);
  assert.equal(requests[0].url.searchParams.get('min_confidence'), 'corroborated');
  assert.equal(requests[0].url.searchParams.get('page_size'), '25');
  assert.equal(requests[0].url.searchParams.get('cursor'), 'cur-1');

  await client.fetchListIncidentChanges({ countries: ['FR'], checkpoint: 'cp-abc', pageSize: 50 });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].url.pathname, '/api/incidents/v1/list-incident-changes');
  assert.equal(requests[1].url.searchParams.get('checkpoint'), 'cp-abc');
  assert.deepEqual(requests[1].url.searchParams.getAll('countries'), ['FR']);
  assert.equal(requests[1].url.searchParams.get('page_size'), '50');

  const spatial = {
    bbox: { minLon: 2, minLat: 48, maxLon: 3, maxLat: 49 },
    radius: { lat: 48.86, lon: 2.35, radiusKm: 5 },
  };
  const store = new IncidentMapStore();
  await store.backfill(client.fetchListIncidents, spatial);
  nextBody = JSON.stringify({ caughtUp: true, nextCheckpoint: 'cp-2' });
  await store.reconcile(client.fetchListIncidentChanges, client.fetchListIncidents, spatial);
  assert.equal(requests.length, 4);
  for (const { url } of requests.slice(2)) {
    assert.equal(url.searchParams.get('bbox'), '2,48,3,49');
    assert.equal(url.searchParams.get('lat'), '48.86');
    assert.equal(url.searchParams.get('lon'), '2.35');
    assert.equal(url.searchParams.get('radius_km'), '5');
  }

  nextStatus = 400;
  nextBody = 'CURSOR_EXPIRED';
  await assert.rejects(
    client.fetchListIncidentChanges({ checkpoint: 'cp-old' }),
    /HTTP 400: CURSOR_EXPIRED/,
  );
});

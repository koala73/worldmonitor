import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createIncidentMapServer } from './server.mjs';
import {
  asIncidentId,
  asPublisherFamilyId,
  asReportId,
} from '../../server/worldmonitor/incidents/index.ts';
import { executeListIncidents } from '../../server/worldmonitor/incidents/v1/list-incidents.ts';
import { executeListIncidentChanges } from '../../server/worldmonitor/incidents/v1/list-incident-changes.ts';
import {
  buildIncidentWebhookEvents,
  deliverIncidentWebhookEvent,
  parseChangeFilter,
} from '../../server/worldmonitor/incidents/v1/webhooks.ts';
import { EXPECTED_INCIDENT_SOURCES } from '../../server/worldmonitor/incidents/v1/coverage.ts';

const NOW = Date.UTC(2026, 5, 15, 12, 0, 0);
const MINUTE_MS = 60 * 1000;
const SYNTHETIC_API_KEY = 'wm_example_server_only_key_never_in_browser';
const SYNTHETIC_WEBHOOK_SECRET = 'whsec_example_server_only_secret_never_in_browser';

function healthyObservations(nowMs) {
  const obs = new Map();
  for (const src of EXPECTED_INCIDENT_SOURCES) {
    obs.set(src.sourceId, {
      sourceId: src.sourceId,
      lastCheckAt: nowMs - 2 * MINUTE_MS,
      lastSuccessAt: nowMs - 2 * MINUTE_MS,
      lastUsableContentAt: nowMs - 5 * MINUTE_MS,
      consecutiveFailures: 0,
    });
  }
  return obs;
}

function makeFixtureRecord({ id, revision = 1, title, severity = 'high', lifecycle = 'new', updatedAt, location, changeKind = 'created' }) {
  return {
    id: asIncidentId(id),
    revision,
    title,
    summary: `Fixture summary for ${id}`,
    originalLanguage: 'fr',
    incidentClass: 'transport_disruption',
    severity,
    confidence: 'confirmed',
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
      durationMinutes: 45,
      affectedPopulation: 'unknown',
      casualties: { fatalities: 0, injuries: 0 },
    },
    lifecycle,
    timestamps: {
      occurredAt: NOW - 30 * MINUTE_MS,
      firstSeenAt: NOW - 28 * MINUTE_MS,
      updatedAt,
      resolvedAt: lifecycle === 'resolved' ? updatedAt : null,
      withdrawnAt: lifecycle === 'withdrawn' ? updatedAt : null,
      expiresAt: null,
    },
    location,
    sources: [
      {
        reportId: asReportId(`rep-${id}`),
        source: 'Prefecture de Police',
        publisherFamily: asPublisherFamilyId('prefecture-fr'),
        authority: 'official',
        language: 'fr',
        originalTitle: title,
        originalUrl: `https://prefecture.example.fr/notices/${id}`,
        publishedAt: NOW - 30 * MINUTE_MS,
        ingestedAt: NOW - 28 * MINUTE_MS,
        reportKind: 'current_incident',
        isLowConfidenceSignal: false,
      },
    ],
    tombstone: lifecycle === 'withdrawn'
      ? { reason: 'withdrawn', at: updatedAt, replacementIds: [], note: 'Retracted by official notice' }
      : null,
    history: [{ revision, at: updatedAt, changeKind, note: 'fixture', addedReportIds: [] }],
  };
}

export async function runCleanEnvironmentDemo() {
  const logs = [];
  const scope = { tier: 2, commercialRedistributionAllowed: true, principalScope: 'demo-key' };
  let clock = NOW;

  const parisPin = makeFixtureRecord({
    id: 'inc-fr-paris',
    title: 'Gare du Nord rail halt',
    updatedAt: NOW - 10 * MINUTE_MS,
    location: {
      precision: 'point',
      label: 'Gare du Nord, Paris',
      countryCode: 'FR',
      coordinates: { latitude: 48.8809, longitude: 2.3553 },
      uncertaintyRadiusKm: 0.5,
      approximate: false,
      eligibleForPreciseMapQuery: true,
      provenance: 'official_notice',
      redactedPersonalAddress: false,
    },
  });

  const lyonLocality = makeFixtureRecord({
    id: 'inc-fr-lyon',
    title: 'Lyon metro power disruption',
    updatedAt: NOW - 8 * MINUTE_MS,
    location: {
      precision: 'locality',
      label: 'Lyon',
      countryCode: 'FR',
      coordinates: { latitude: 45.764, longitude: 4.8357 },
      uncertaintyRadiusKm: 6,
      approximate: false,
      eligibleForPreciseMapQuery: true,
      provenance: 'gazetteer_disambiguated',
      redactedPersonalAddress: false,
    },
  });

  const unlocatedFr = makeFixtureRecord({
    id: 'inc-fr-unlocated',
    title: 'Unconfirmed regional rail warning',
    updatedAt: NOW - 5 * MINUTE_MS,
    location: {
      precision: 'region',
      label: 'France (regional, no coordinates)',
      countryCode: 'FR',
      uncertaintyRadiusKm: 40,
      approximate: true,
      eligibleForPreciseMapQuery: false,
      provenance: 'official_notice',
      redactedPersonalAddress: false,
    },
  });

  let snapshot = {
    records: [parisPin, lyonLocality, unlocatedFr],
    revokedUrls: new Set(),
    restrictedIncidentIds: new Set(),
    sourceObservations: healthyObservations(NOW),
    retentionDays: 30,
    unavailableIntervals: [],
    storeUnavailable: false,
  };
  const dataSource = { loadSnapshot: async () => snapshot };

  const defaultQuery = {
    countries: ['FR'],
    pageSize: 2, // force multi-page cursor pagination
  };

  const app = createIncidentMapServer({
    apiKey: SYNTHETIC_API_KEY,
    webhookSecret: SYNTHETIC_WEBHOOK_SECRET,
    defaultQuery,
    log: (line) => logs.push(line),
    now: () => clock,
    fetchListIncidents: (q) => executeListIncidents(
      {
        euOnly: Boolean(q.euOnly),
        countries: q.countries ?? [],
        bbox: q.bbox ?? '',
        includeApproximate: Boolean(q.includeApproximate),
        includeUnknownLocation: Boolean(q.includeUnknownLocation),
        from: q.from ?? 0,
        to: q.to ?? 0,
        timeField: q.timeField ?? 'occurred_at',
        categories: q.categories ?? [],
        minSeverity: q.minSeverity ?? '',
        statuses: q.statuses ?? [],
        minConfidence: q.minConfidence ?? '',
        pageSize: q.pageSize ?? 50,
        ...(q.cursor ? { cursor: q.cursor } : {}),
      },
      { nowMs: clock, accessScope: scope, dataSource },
    ),
    fetchListIncidentChanges: (q) => executeListIncidentChanges(
      {
        checkpoint: q.checkpoint,
        euOnly: Boolean(q.euOnly),
        countries: q.countries ?? [],
        bbox: q.bbox ?? '',
        includeApproximate: Boolean(q.includeApproximate),
        includeUnknownLocation: Boolean(q.includeUnknownLocation),
        categories: q.categories ?? [],
        minSeverity: q.minSeverity ?? '',
        statuses: q.statuses ?? [],
        minConfidence: q.minConfidence ?? '',
        pageSize: q.pageSize ?? 50,
      },
      { nowMs: clock, accessScope: scope, dataSource },
    ),
  });

  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const addr = app.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Paginated backfill
    const initialState = await app.backfill();
    assert.equal(initialState.pinCount, 2);
    assert.equal(initialState.unlocatedCount, 1);
    assert.equal(initialState.stats.pagesFetched, 2);
    assert.equal(initialState.status.kind, 'healthy');

    // 2. Live signed webhook: withdraw lyonLocality after correction
    clock = NOW + 5 * MINUTE_MS;
    const lyonWithdrawn = makeFixtureRecord({
      id: 'inc-fr-lyon',
      revision: 2,
      title: 'Lyon metro power disruption (withdrawn)',
      lifecycle: 'withdrawn',
      updatedAt: clock,
      changeKind: 'withdrawn',
      location: lyonLocality.location,
    });
    snapshot = { ...snapshot, records: [parisPin, lyonWithdrawn, unlocatedFr], sourceObservations: healthyObservations(clock) };

    const sub = {
      subscriptionId: 'demo-sub-fr',
      userId: 'demo-user',
      webhookUrl: `${baseUrl}/webhooks/incidents`,
      signingSecret: SYNTHETIC_WEBHOOK_SECRET,
      accessScope: scope,
      filter: parseChangeFilter(defaultQuery),
      checkpoint: app.store.checkpoint,
      state: { enabled: true, revoked: false, consecutiveFailures: 0, firstFailureAtMs: null },
    };
    const built = await buildIncidentWebhookEvents(sub, snapshot, clock);
    assert.equal(built.events.length, 1);
    assert.equal(built.events[0].payload.changeKind, 'withdrawn');

    const delivery = await deliverIncidentWebhookEvent(built.events[0], sub, {
      now: () => clock,
      fetchImpl: globalThis.fetch,
    });
    assert.equal(delivery.delivered, true);

    const stateResponse = await fetch(`${baseUrl}/api/map-state`, { signal: AbortSignal.timeout(10_000) });
    assert.equal(stateResponse.status, 200);
    const stateText = await stateResponse.text();
    const afterWebhook = JSON.parse(stateText);
    assert.equal(afterWebhook.pinCount, 1);
    assert.equal(afterWebhook.geojson.features[0].id, 'inc-fr-paris');

    // 3. Simulate expired checkpoint recovery (> 24h)
    clock = NOW + 26 * 60 * MINUTE_MS;
    snapshot = { ...snapshot, sourceObservations: healthyObservations(clock) };
    const recovered = await (await fetch(`${baseUrl}/api/reconcile`, { method: 'POST', headers: { Origin: baseUrl }, signal: AbortSignal.timeout(10_000) })).json();
    assert.equal(recovered.syncMode, 'fallback_full_backfill');
    assert.equal(recovered.stats.expiredCheckpointRecoveries, 1);
    assert.equal(recovered.pinCount, 1);

    // 4. Verify zero secret leakage in browser HTML, JSON state, or logs
    const htmlResponse = await fetch(`${baseUrl}/`, { signal: AbortSignal.timeout(10_000) });
    assert.equal(htmlResponse.status, 200);
    const html = await htmlResponse.text();
    const logsText = logs.join('\n');
    for (const secret of [SYNTHETIC_API_KEY, SYNTHETIC_WEBHOOK_SECRET]) {
      assert.equal(html.includes(secret), false, 'secret must not appear in browser HTML');
      assert.equal(stateText.includes(secret), false, 'secret must not appear in /api/map-state');
      assert.equal(JSON.stringify(recovered).includes(secret), false, 'secret must not appear in /api/reconcile');
      assert.equal(logsText.includes(secret), false, 'secret must not appear in server logs');
    }

    return { initialState, afterWebhook, recovered, logs };
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // Standalone fixture process only. Never sign demo cursors with production credentials.
  process.env.INCIDENTS_CURSOR_SECRET = crypto.randomUUID();
  const result = await runCleanEnvironmentDemo();
  console.log(JSON.stringify({
    ok: true,
    initialPins: result.initialState.pinCount,
    initialUnlocated: result.initialState.unlocatedCount,
    pagesFetched: result.initialState.stats.pagesFetched,
    pinsAfterWithdrawal: result.afterWebhook.pinCount,
    recoveredMode: result.recovered.syncMode,
    expiredCheckpointRecoveries: result.recovered.stats.expiredCheckpointRecoveries,
    coverageState: result.recovered.status.kind,
  }, null, 2));
}

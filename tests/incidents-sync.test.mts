import { ValidationError } from '../src/generated/server/worldmonitor/incidents/v1/service_server.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { it } from 'node:test';
import { IncidentTracker, asIncidentId, type IncidentRecord } from '../server/worldmonitor/incidents/index.ts';
import { executeListIncidents } from '../server/worldmonitor/incidents/v1/list-incidents.ts';
import { executeListIncidentChanges } from '../server/worldmonitor/incidents/v1/list-incident-changes.ts';
import { encodeIncidentMembership, encodeOpaqueToken } from '../server/worldmonitor/incidents/v1/cursors.ts';
import { computeAccessScopeHash, computeSyncFilterHash, parseChangeFilter, validateRadiusQuery, type AccessScope } from '../server/worldmonitor/incidents/v1/filters.ts';
import type { IncidentDataSource } from '../server/worldmonitor/incidents/v1/store.ts';
import { bindIncidentAccess, resolveAccessScope } from '../server/_shared/incident-access.ts';
import { expectedSourcesForCountry } from '../server/worldmonitor/incidents/v1/coverage.ts';

const now = Date.UTC(2026, 5, 15, 12);
const day = 86_400_000;
const accessScope: AccessScope = { tier: 1, commercialRedistributionAllowed: false, principalScope: 'sync-test' };
const filters = {
  euOnly: false, countries: [], bbox: '', includeApproximate: false, includeUnknownLocation: false,
  categories: [], minSeverity: '', statuses: [], minConfidence: '', pageSize: 0,
};
const queryDefaults = { ...filters, from: 0, to: 0, timeField: '' };
const tracker = new IncidentTracker();
tracker.ingestReport({
  reportId: 'test', source: 'Deutsche Bahn', authority: 'official', language: 'en',
  title: 'Major rail disruption at Berlin Hauptbahnhof after signal fire',
  url: 'https://rail.example/1', publishedAt: now, occurredAt: now, ingestedAt: now,
  providerGeometry: { latitude: 52.525, longitude: 13.369, precision: 'point', countryCode: 'DE' },
});
const base = tracker.serialize().incidents[0]!;

function pin(id: string, time = now, revision = 1): IncidentRecord {
  return {
    ...base, id: asIncidentId(id), revision,
    timestamps: { ...base.timestamps, occurredAt: time, firstSeenAt: time, updatedAt: time },
    sources: [{ ...base.sources[0]!, originalUrl: 'https://rail.example/' + id }],
  };
}

function options(records: IncidentRecord[], nowMs = now, revokedUrls = new Set<string>(), restrictedIncidentIds = new Set<string>()) {
  const dataSource: IncidentDataSource = {
    async loadSnapshot() {
      return {
        records, revokedUrls, restrictedIncidentIds, sourceObservations: new Map(),
        retentionDays: 30, unavailableIntervals: [], storeUnavailable: false,
      };
    },
  };
  return { dataSource, accessScope, nowMs };
}

it('resumes the original order and reports a page-one exit from the final checkpoint', async () => {
  const first = await executeListIncidents({ ...queryDefaults, pageSize: 1 }, options([pin('a', now - 1), pin('b', now - 10), pin('c', now - 20)]));
  const live = [pin('b', now, 2), pin('c', now - 20), pin('arrival', now - 5)];
  const last = await executeListIncidents({ ...queryDefaults, cursor: first.nextCursor, pageSize: 2 }, options(live, now + 1));
  assert.deepEqual(last.incidents.map(i => i.id), ['b', 'c']);
  assert.notEqual(last.syncCheckpoint, first.syncCheckpoint);
  const sync = await executeListIncidentChanges({ ...filters, checkpoint: last.syncCheckpoint }, options(live, now + 2));
  assert.deepEqual(sync.changes.map(c => [c.incidentId, c.changeType]), [
    ['arrival', 'upsert'], ['a', 'removed'],
  ]);
});

it('delivers late revisions exactly once across change pages below an unrelated watermark', async () => {
  const rows = [pin('a', now - 20), pin('b', now - 10), pin('c')];
  const snap = await executeListIncidents(queryDefaults, options(rows));
  const live = options([pin('a', now - 20, 2), pin('b', now - 10, 2), pin('c')]);
  const first = await executeListIncidentChanges({ ...filters, checkpoint: snap.syncCheckpoint, pageSize: 1 }, live);
  assert.deepEqual(first.changes.map(c => c.incidentId), ['a']);
  assert.equal(first.caughtUp, false);
  const last = await executeListIncidentChanges({ ...filters, checkpoint: first.nextCheckpoint, pageSize: 1 }, live);
  assert.deepEqual(last.changes.map(c => c.incidentId), ['b']);
  assert.equal(last.caughtUp, true);
  assert.deepEqual((await executeListIncidentChanges({ ...filters, checkpoint: last.nextCheckpoint }, live)).changes, []);
});

it('rolls the default seven days only when the upper bound is open', async () => {
  const rows = [pin('old', now - 8 * day), pin('edge', now - 7 * day)];
  for (const query of [{}, { to: now }]) {
    const snap = await executeListIncidents({ ...queryDefaults, ...query }, options(rows));
    assert.deepEqual(snap.incidents.map(i => i.id), ['edge']);
    const sync = await executeListIncidentChanges({ ...filters, checkpoint: snap.syncCheckpoint }, options(rows, now + 1));
    assert.deepEqual(sync.changes.map(c => [c.incidentId, c.changeType]), query.to ? [] : [['edge', 'removed']]);
  }
});

it('tracks partial citation revocation and restoration without a tracker revision', async () => {
  const row = { ...pin('a'), sources: [...pin('a').sources, ...pin('b').sources] };
  const hidden = new Set(['https://rail.example/a']);
  const snap = await executeListIncidents(filters, options([row], now, hidden));
  const restored = await executeListIncidentChanges({ ...filters, checkpoint: snap.syncCheckpoint }, options([row]));
  assert.equal(restored.changes[0]?.incident?.sources.length, 2);
  const revoked = await executeListIncidentChanges({ ...filters, checkpoint: restored.nextCheckpoint }, options([row], now, hidden));
  assert.equal(revoked.changes[0]?.changeType, 'removed');
  assert.equal(revoked.changes[0]?.incident, undefined);
  assert.deepEqual((await executeListIncidentChanges({ ...filters, checkpoint: revoked.nextCheckpoint }, options([row], now, hidden))).changes, []);
});

it('reconciles purges past 80 IDs and revocations past 500 without truncation', async () => {
  for (const count of [81, 501]) {
    const rows = Array.from({ length: count }, (_, index) => pin('pin-' + index));
    let snap = await executeListIncidents(queryDefaults, options(rows));
    while (snap.hasMore) snap = await executeListIncidents({ ...queryDefaults, cursor: snap.nextCursor }, options(rows));
    const live = options(rows.slice(1), now + 1, new Set(['https://rail.example/pin-1']));
    const sync = await executeListIncidentChanges({ ...filters, checkpoint: snap.syncCheckpoint }, live);
    assert.deepEqual(sync.changes.map(c => [c.incidentId, c.reason]), [
      ['pin-1', 'revoked'], ['pin-0', 'expired_or_purged'],
    ]);
    assert.deepEqual((await executeListIncidentChanges({ ...filters, checkpoint: sync.nextCheckpoint }, live)).changes, []);
  }
});

it('supports an unwindowed webhook baseline and rejects lossy legacy membership', async () => {
  const old = pin('old', now - 8 * day);
  const payload = {
    v: 1, kind: 'sync', filterHash: computeSyncFilterHash(parseChangeFilter(filters)),
    accessHash: computeAccessScopeHash(accessScope), watermarkUpdatedAt: now,
    watermarkRevision: 1, watermarkId: 'other', issuedAt: now, expiresAt: now + day,
  } as const;
  const checkpoint = await encodeOpaqueToken({ ...payload, membership: await encodeIncidentMembership([old], new Set(), accessScope) });
  const live = options([{ ...old, revision: 2 }]);
  const sync = await executeListIncidentChanges({ ...filters, checkpoint }, live);
  assert.deepEqual(sync.changes.map(c => [c.incidentId, c.changeType]), [['old', 'upsert']]);
  const truncated = await encodeOpaqueToken({ ...payload, membershipTruncated: true });
  await assert.rejects(executeListIncidentChanges({ ...filters, checkpoint: truncated }, live), { name: 'ValidationError' });
});

it('bounds large tokens and rejects lost or corrupt Redis state instead of acknowledging a gap', async t => {
  const saved = process.env;
  process.env = { ...saved };
  t.after(() => { process.env = saved; });
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.invalid';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'offline';
  const cache = new Map<string, string>();
  t.mock.method(Date, 'now', () => now);
  let ambiguous = false;
  const budgets = new Map<string, number>();
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/pipeline')) {
      const [[cmd, key, size, , ttl], expiry] = JSON.parse(String(init.body));
      if (cmd === 'TTL') return Response.json([{ result: cache.has(key) ? 89999 : -2 }]);
      if (cmd === 'SET') {
        assert.equal(ttl, '90000');
        if (ambiguous) return Response.json([{}]);
        cache.set(key, size);
        return Response.json([{ result: 'OK' }]);
      }
      assert.equal(cmd, 'INCRBY');
      assert.deepEqual(expiry.map(String), ['EXPIRE', key, '7200']);
      const used = (budgets.get(key) ?? 0) + Number(size);
      budgets.set(key, used);
      return Response.json([{ result: used }, { result: 1 }]);
    }
    return Response.json({ result: cache.get(decodeURIComponent(url.split('/get/')[1]!)) ?? null });
  });
  const rows = Array.from({ length: 505 }, (_, i) => pin(createHash('sha256').update(String(i)).digest('hex')));
  const snap = await executeListIncidents(queryDefaults, options(rows));
  assert.ok(snap.nextCursor.length <= 4096 && snap.syncCheckpoint.length <= 8192);
  assert.equal(cache.size, 1);
  const charged = [...budgets.values()][0]!;
  await executeListIncidents(queryDefaults, options(rows));
  assert.deepEqual([...budgets.values()], [charged]);
  const budgetKey = [...budgets.keys()][0]!;
  budgets.set(budgetKey, 4 * 1024 * 1024);
  await assert.rejects(executeListIncidents(queryDefaults, options(rows.slice(2))), { name: 'ValidationError' });
  assert.equal(cache.size, 1);
  await executeListIncidents(queryDefaults, { ...options(rows.slice(2)), accessScope: { ...accessScope, principalScope: 'another' } });
  assert.equal(cache.size, 2);
  await assert.rejects(encodeIncidentMembership(Array(4000).fill(rows[0]), new Set(), accessScope), { name: 'ValidationError' });
  budgets.set(budgetKey, charged);
  let last = snap;
  while (last.hasMore) last = await executeListIncidents({ ...queryDefaults, cursor: last.nextCursor }, options(rows));
  assert.notEqual(last.syncCheckpoint, snap.syncCheckpoint);
  assert.equal(budgets.get(budgetKey), charged);
  const sync = () => executeListIncidentChanges({ ...filters, checkpoint: last.syncCheckpoint }, options(rows.slice(1)));
  assert.equal((await sync()).changes[0]?.incidentId, rows[0]!.id);
  ambiguous = true;
  await assert.rejects(executeListIncidents(queryDefaults, options(rows.slice(7))), /Unable to persist/);
  ambiguous = false;

  // The initial and final selections fit, but additions sort before purges.
  const large = Array.from({ length: 3075 }, (_, i) => pin(createHash('sha256').update(String(i)).digest('hex')));
  const largeSnap = await executeListIncidents({ ...queryDefaults, pageSize: 200 }, options(large));
  const additions = Array.from({ length: 100 }, (_, i) => pin('new-' + i, now + 1));
  const untrimmed = [...large, ...additions].map(r => [r.id, r.revision, r.timestamps.updatedAt]);
  assert.ok(Buffer.byteLength(JSON.stringify(untrimmed)) > 256 * 1024);
  const live = options([...large.slice(200), ...additions], now + 2);
  let checkpoint = largeSnap.syncCheckpoint;
  let cursor = largeSnap.nextCursor;
  while (cursor) {
    const next = await executeListIncidents({ ...queryDefaults, pageSize: 200, cursor }, options(large));
    checkpoint = next.syncCheckpoint;
    cursor = next.nextCursor;
  }
  const added = await executeListIncidentChanges({ ...filters, checkpoint, pageSize: 100 }, live);
  assert.equal(added.changes.filter(c => c.changeType === 'upsert').length, 100);
  const removed = await executeListIncidentChanges({ ...filters, checkpoint: added.nextCheckpoint, pageSize: 200 }, live);
  assert.equal(removed.changes.filter(c => c.changeType === 'removed').length, 200);
  assert.equal(removed.hasMore, false);
  for (const key of cache.keys()) cache.set(key, '[]');
  await assert.rejects(sync, { name: 'ValidationError' });
  cache.clear();
  await assert.rejects(sync, { name: 'ValidationError' });
  delete process.env.UPSTASH_REDIS_REST_URL;
  await assert.rejects(executeListIncidents(queryDefaults, options(rows)), /Unable to persist/);
});


it('tracks all ten scheduled sources in the French coverage report', () => {
  const ids = new Set(expectedSourcesForCountry('FR').map(s => s.sourceId));
  assert.equal(ids.size, 10);
  for (const id of ["Dernières Nouvelles d'Alsace", 'Nice-Matin', 'BFMTV Police-Justice']) assert.ok(ids.has(id));
});

it('retires merged pins and reports their replacement to prior members', async () => {
  const snap = await executeListIncidents(queryDefaults, options([pin('a')]));
  const retired = { ...pin('a', now, 2), tombstone: {
    reason: 'merged' as const, at: now, replacementIds: [asIncidentId('b')], note: 'merge',
  } };
  assert.deepEqual((await executeListIncidents(queryDefaults, options([retired]))).incidents, []);
  const result = await executeListIncidentChanges({ ...filters, checkpoint: snap.syncCheckpoint }, options([retired]));
  assert.equal(result.changes[0]?.changeType, 'withdrawn');
  assert.deepEqual(result.changes[0]?.replacementIds, ['b']);

  for (const [reason, snapshot] of [
    ['revoked', options([retired], now, new Set(['https://rail.example/a']))],
    ['restricted_rights', options([retired], now, new Set(), new Set(['a']))],
  ] as const) {
    const { changes } = await executeListIncidentChanges({ ...filters, checkpoint: snap.syncCheckpoint }, snapshot);
    assert.equal(changes[0]?.changeType, 'removed');
    assert.equal(changes[0]?.reason, reason);
    assert.equal(changes[0]?.incident, undefined);
    assert.deepEqual(changes[0]?.replacementIds, []);
  }
});

it('ignores caller headers and binds sync to the authenticated principal', async () => {
  const req = new Request('https://example.org/', { headers: { 'x-user-tier': '3', 'x-worldmonitor-key': 'key' } });
  assert.equal(resolveAccessScope(req).tier, 0);
  bindIncidentAccess(req, { ...accessScope, principalScope: 'other' });
  const snap = await executeListIncidents(queryDefaults, options([pin('a')]));
  await assert.rejects(executeListIncidentChanges({ ...filters, checkpoint: snap.syncCheckpoint },
    { ...options([]), accessScope: resolveAccessScope(req) }), (err: unknown) =>
    err instanceof ValidationError && err.violations.some(v => v.description.includes('CURSOR_ACCESS_MISMATCH')));
});

it('distinguishes explicit zero longitude from an omitted radius coordinate', () => {
  const url = 'https://example.org/?lat=51&radius_km=1';
  assert.throws(() => validateRadiusQuery(new Request(url)));
  validateRadiusQuery(new Request(url + '&lon=0'));
});

it('removes sensitive attribution links from snapshots and change payloads', async () => {
  const record = pin('private');
  const row = { ...record, sources: [{ ...record.sources[0]!, originalUrl: 'https://rail.example/42-W.-Oak-St?address=42' }] };
  const snap = await executeListIncidents(queryDefaults, options([row]));
  assert.equal(snap.incidents[0]?.sources[0]?.originalUrl, '');
  const delta = await executeListIncidentChanges({ ...filters, checkpoint: snap.syncCheckpoint },
    options([{ ...row, revision: 2 }]));
  assert.equal(delta.changes[0]?.incident?.sources[0]?.originalUrl, '');
});

it('delivers rebuilt incidents even when ID and revision match the prior snapshot', async () => {
  const original = pin('rebuilt-1', now - 10, 1);
  const snap = await executeListIncidents(queryDefaults, options([original]));
  const rebuilt: IncidentRecord = {
    ...original,
    title: 'Corrected rail disruption at Berlin Ostbahnhof after signal fire',
    timestamps: { ...original.timestamps, updatedAt: now + 5_000 },
  };
  const sync = await executeListIncidentChanges(
    { ...filters, checkpoint: snap.syncCheckpoint },
    options([rebuilt], now + 10_000),
  );
  assert.equal(sync.changes.length, 1);
  assert.equal(sync.changes[0]?.changeType, 'upsert');
  assert.equal(sync.changes[0]?.incident?.title, rebuilt.title);
  assert.deepEqual(
    (await executeListIncidentChanges({ ...filters, checkpoint: sync.nextCheckpoint }, options([rebuilt], now + 15_000))).changes,
    [],
  );
});

it('syncs skipped rows after recovery and preserves rolling bounds when clients echo resolved times', async () => {
  const rows = [pin('a', now), pin('b', now - 1), pin('edge', now - 7 * day)];
  const first = await executeListIncidents({ ...queryDefaults, pageSize: 1 }, options(rows));
  const continuation = { ...queryDefaults, from: now - 7 * day, to: now, cursor: first.nextCursor };
  await assert.rejects(executeListIncidents({ ...continuation, to: now - 1 }, options(rows)), ValidationError);
  const last = await executeListIncidents(continuation, options([rows[0]!, rows[2]!], now + 1));
  assert.deepEqual(last.incidents.map(r => r.id), ['edge']);
  const sync = await executeListIncidentChanges({ ...filters, checkpoint: last.syncCheckpoint },
    options([...rows, pin('new', now + 2)], now + 2));
  assert.deepEqual(sync.changes.map(c => c.incidentId + ':' + c.changeType).sort(), ['b:upsert', 'edge:removed', 'new:upsert']);
});

it('tracks later-page removals and unseen revisions through paginated sync from page one', async () => {
  const rows = [pin('a', now), pin('b', now - 1), pin('c', now - 2)];
  const first = await executeListIncidents({ ...queryDefaults, pageSize: 1 }, options(rows));
  const rest = await executeListIncidents({ ...queryDefaults, cursor: first.nextCursor }, options(rows));
  assert.deepEqual(rest.incidents.map(r => r.id), ['b', 'c']);
  const live = options([rows[0]!, rows[2]!], now + 1);
  const delta = await executeListIncidentChanges({ ...filters, checkpoint: first.syncCheckpoint, pageSize: 1 }, live);
  assert.deepEqual(delta.changes.map(c => [c.incidentId, c.changeType]), [['c', 'upsert']]);
  const last = await executeListIncidentChanges({ ...filters, checkpoint: delta.nextCheckpoint, pageSize: 1 }, live);
  assert.deepEqual(last.changes.map(c => [c.incidentId, c.changeType]), [['b', 'removed']]);
  assert.deepEqual((await executeListIncidentChanges({ ...filters, checkpoint: last.nextCheckpoint }, live)).changes, []);
});

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, test } from 'node:test';
import { ingestionGaps } from '../scripts/shared/report-retention.mjs';
import { runFranceShadow, publishIncidentSnapshot, produceIncidents, RECONCILE_STATE_KEY, STORE_KEY } from '../scripts/seed-public-safety-incidents.mjs';
import { SEED_LOCK_FENCED_PAIR_SCRIPT, SeedLockLostError } from '../scripts/_seed-utils.mjs';
import { buildEnvelope } from '../scripts/_seed-envelope-source.mjs';
import { shadowTrial } from '../scripts/lib/france-jev-shadow.mjs';
import { readFranceShadow } from '../scripts/report-france-jev-shadow.mjs';

const {
  RedisIncidentDataSource,
  INCIDENTS_STORE_REDIS_KEY,
  INCIDENTS_SEED_META_KEY,
  reportCheckpointKey,
  resetIncidentSnapshotMemoForTests,
} = await import('../server/worldmonitor/incidents/v1/store.ts');
const { __resetRevocationMemoForTest } = await import('../server/_shared/digest-revocations.ts');
const { EXPECTED_INCIDENT_SOURCES } = await import('../server/worldmonitor/incidents/v1/coverage.ts');

const now = Date.UTC(2026, 11, 13, 12);
const hour = 3_600_000;
const day = 86_400_000;
const report = {
  reportId: 'ouest-france:abc', sourceId: 'Ouest-France', revision: 1,
  language: 'fr', canonicalUrl: 'https://www.ouest-france.fr/item',
  title: 'Évacuation à la gare de Lyon à Paris après la découverte d’un colis suspect',
  sourcePublishedAt: now - day, ingestedAt: now - day, retainedFrom: 'scheduled-ingestion',
  geographicScope: ['FR'], permittedSnippet: 'Privileged text',
  rights: { commercialRedistribution: true, retentionDays: 7, snippetAllowed: false },
};

afterEach(() => {
  resetIncidentSnapshotMemoForTests();
});

function envelope(data, fetchedAt = now) {
  return JSON.stringify(buildEnvelope({ fetchedAt, state: 'OK', recordCount: 1, schemaVersion: 1, sourceVersion: 'v1', data }));
}

function reader(rows, prior, revoked = [], opts = {}) {
  const priorStore = prior?.store ?? (prior?.incidents ? prior : null);
  const priorReconcile = opts.omitReconcileState ? null : (prior?.reconcileState ?? null);
  return async (command, key, cursor) => {
    if (key === 'news:report-retention:v1:last-run') {
      return envelope({ finishedAt: opts.finishedAt ?? now, sources: (opts.sources ?? [report.sourceId]).map(sourceId => ({ sourceId, status: 'ok' })) });
    }
    if (key === STORE_KEY) return priorStore ? envelope(priorStore) : null;
    if (key === RECONCILE_STATE_KEY) return priorReconcile ? JSON.stringify(priorReconcile) : null;
    if (key === 'news:digest:revoked-urls:v1') return revoked;
    assert.equal(command, 'HSCAN');
    assert.equal(cursor, '0');
    const pairs = rows
      .filter(row => {
        if (row && typeof row === 'object' && typeof row.__rawKey === 'string') {
          return key === row.__rawKey;
        }
        return key === 'news:report-retention:v1:day:' + new Date(row.sourcePublishedAt).toISOString().slice(0, 10);
      })
      .flatMap(row => {
        if (row && typeof row === 'object' && typeof row.__rawKey === 'string') {
          return [row.__field, row.__value];
        }
        return [row.reportId, JSON.stringify(row)];
      });
    return ['0', pairs];
  };
}

function mockRedisPipeline(t, handler) {
  // Each fixture owns its SMEMBERS result, including successive mocks in one test.
  __resetRevocationMemoForTest();
  const env = process.env;
  process.env = {
    ...env,
    UPSTASH_REDIS_REST_URL: 'https://redis.invalid',
    UPSTASH_REDIS_REST_TOKEN: 'fixture',
    LOCAL_API_MODE: '',
  };
  t.after(() => { process.env = env; });
  return t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.ok(String(url).endsWith('/pipeline'), `expected /pipeline call, got ${url}`);
    const commands = JSON.parse(String(init.body));
    return Response.json(handler(commands));
  });
}

const recentFrance = { ...report, sourcePublishedAt: now, ingestedAt: now };
function livePair(jev, gemini = jev) {
  const calls = [];
  return {
    apiKey: 'fixture', now: () => now, calls,
    async fetchFn(_, init) {
      const input = JSON.parse(init.body);
      calls.push(input);
      const choice = input.model.startsWith('google/') ? gemini : jev;
      if (choice instanceof Error) throw choice;
      return Response.json({ answers: { incident: { choice } } });
    },
  };
}

test('France consensus adds missed incidents, reuses private decisions and rolls back to rules', async () => {
  const missed = { ...recentFrance, title: 'Un homme grièvement touché à Paris' };
  const live = livePair('security_threat');
  const baseline = await produceIncidents(reader([missed]), now);
  assert.equal(baseline.store.incidents.length, 0);
  const first = await produceIncidents(reader([missed]), now, undefined, live);
  assert.equal(first.store.incidents[0].incidentClass, 'security_threat');
  assert.equal(first.store.incidents[0].location.countryCode, 'FR');
  assert.equal(live.calls.length, 2);
  assert.equal(new Set(live.calls.map(c => c.model)).size, 2);
  assert.equal(live.calls[0].state, missed.title);
  assert.doesNotMatch(JSON.stringify(first.store), /franceConsensusV1|fixture/);
  const again = await produceIncidents(reader([missed], first), now, undefined, live);
  assert.deepEqual(again, first);
  assert.equal(live.calls.length, 2);
  assert.deepEqual(await produceIncidents(reader([missed], again), now), baseline);
  const revised = await produceIncidents(reader([recentFrance], first), now, undefined, livePair('none'));
  assert.equal(revised.store.incidents.length, 0);
  assert.deepEqual(revised.store.contentBySource, {});
  // Tracker expiry must not resurrect suppressed reports while retention still holds them.
  const later = now + 3 * day;
  const retained = await produceIncidents(reader([recentFrance], revised, [], { finishedAt: later }),
    later, undefined, { ...live, now: () => later });
  assert.equal(retained.store.incidents.length, 0);
  assert.equal(live.calls.length, 2);
});

test('France consensus keeps the rules on disagreement, invalid output or either provider failing', async () => {
  const baseline = await produceIncidents(reader([recentFrance]), now);
  assert.equal(baseline.store.incidents.length, 1);
  for (const pair of [['none', 'unknown'], ['civil_unrest', 'security_threat'],
    [new Error(), 'none'], ['none', new Error()], ['invalid', 'invalid']]) {
    const live = livePair(...pair);
    const result = await produceIncidents(reader([recentFrance]), now, undefined, live);
    assert.equal(live.calls.length, 2);
    assert.deepEqual(result.store, baseline.store);
  }
});

test('France refresh gets only the remaining budget and a timeout still requires the final revocation read', async t => {
  const live = livePair('none');
  const clock = t.mock.method(performance, 'now', () => 0);
  const timeouts = [];
  live.loadRevocations = async timeoutMs => {
    timeouts.push(timeoutMs);
    if (timeouts.length === 1) {
      clock.mock.mockImplementation(() => 19_800);
      return () => false;
    }
    throw new Error('Redis timeout');
  };
  const rows = Array.from({ length: 5 }, (_, i) => ({
    ...recentFrance, reportId: 'item-' + i, canonicalUrl: report.canonicalUrl + i,
  }));
  const read = reader(rows);
  let checks = 0;
  const result = await produceIncidents(async (...args) =>
    args[0] === 'SMEMBERS' && ++checks === 2 ? [rows[0].canonicalUrl] : read(...args), now, undefined, live);
  assert.deepEqual(timeouts, [2500, 200]);
  assert.equal(live.calls.length, 8);
  assert.equal(checks, 2);
  assert.equal(result.store.incidents.length, 0);
});

test('France consensus bypasses official, foreign, unlocated and revoked reports', async () => {
  const live = livePair('none');
  for (const row of [{ ...recentFrance, sourceId: 'CERT-FR' }, { ...recentFrance, language: 'en' },
    { ...recentFrance, title: 'Incendie à Londres' }, { ...recentFrance, title: 'Incendie dans un entrepôt' },
    { ...recentFrance, sourceId: 'Other' }]) {
    const read = reader([row], null, [], { sources: [row.sourceId] });
    const expected = await produceIncidents(read, now);
    const actual = await produceIncidents(read, now, undefined, live);
    assert.deepEqual(actual.store, expected.store);
    if (row.sourceId === 'CERT-FR') assert.equal(actual.store.incidents.length, 1);
  }
  let checks = 0;
  const read = reader([recentFrance]);
  const revoked = await produceIncidents(async (...args) =>
    args[0] === 'SMEMBERS' && ++checks > 1 ? [report.canonicalUrl] : read(...args), now, undefined, live);
  assert.equal(revoked.store.incidents.length, 0);
  assert.equal(live.calls.length, 0);
});

test('France shadow observes included and rejected reports without changing the published snapshot', async () => {
  const trial = shadowTrial('2026-12-13T11:00:00Z');
  const recent = { ...report, ingestedAt: now, sourcePublishedAt: now };
  const rows = [
    recent,
    { ...recent, reportId: 'business', title: 'Fermeture du site : 90 emplois seront supprimés',
      rights: { ...recent.rights, snippetAllowed: true, maxSnippetChars: 5 } },
    { ...recent, reportId: 'revoked', canonicalUrl: 'https://example.org/gone' },
    { ...recent, reportId: 'restricted', rights: { ...recent.rights, commercialRedistribution: false } },
    { ...recent, reportId: 'foreign', sourceId: 'EU Civil Protection' },
    { ...recent, reportId: 'english', language: 'en' },
    { ...recent, reportId: 'previous', ingestedAt: now - 2 * hour },
  ];
  const read = reader(rows, null, ['https://example.org/gone'], { sources: [report.sourceId, 'EU Civil Protection'] });
  const baseline = await produceIncidents(read, now);
  let batch;
  const observed = await produceIncidents(read, now, (reports, results) => { batch = { reports, results }; });
  const requests = [];
  const saved = [];
  const redis = async (cmd, script, count, key, ...args) => {
    if (cmd === 'SMEMBERS') return [];
    assert.deepEqual([cmd, count, key], ['EVAL', 1, trial.key]);
    if (script.includes('HSETNX')) return args.slice(3);
    saved.push(...args);
    return 1;
  };
  const fetchFn = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url, body });
    const choice = body.state.startsWith('Fermeture') ? 'security_threat' : 'none';
    return Response.json({ answers: { incident: { choice, confidence: 0.8 } }, usage: { cost: 0.00003 } });
  };
  const stats = await runFranceShadow({ ...batch, redis, trial, apiKey: 'secret', fetchFn, now: () => now });
  assert.deepEqual(stats, { reserved: 2, completed: 2 });
  assert.deepEqual(requests.map(r => r.body.state).sort(), [report.title, rows[1].title + '\nPrivi'].sort());
  for (const { url, body } of requests) {
    assert.equal(url, 'https://openrouter.ai/api/v1/decisions');
    assert.equal(body.model, 'typesafe/jev-1.14');
    assert.deepEqual(Object.keys(body).sort(), ['model', 'questions', 'state']);
  }
  assert.doesNotMatch(JSON.stringify(saved), /secret|Privi|emplois|https:|ouest-france|Paris/);
  const summary = await readFranceShadow(async () => ['0', saved], trial);
  assert.equal(summary.compared, 2);
  assert.equal(summary.jevOnly, 1);
  assert.equal(summary.rulesOnly, 1);
  assert.equal(summary.reportedUsd, 0.00006);
  assert.deepEqual(observed, baseline);
});

test('paired France shadow uses the revised Gemini prompt and isolates each model failure', async () => {
  const start = '2026-12-13T11:00:00Z';
  const trial = shadowTrial(start, start);
  const reports = ['agree', 'additional', 'jev-fails', 'gemini-fails', 'different', 'jev-only'].map(title => ({
    title, reportId: title, source: report.sourceId, language: 'fr', ingestedAt: now, url: report.canonicalUrl,
  }));
  const requests = [];
  const saved = [];
  const stats = await runFranceShadow({
    trial, reports, apiKey: 'secret', now: () => now,
    results: reports.map(() => ({ classified: { inclusion: { included: false } } })),
    redis: async (cmd, script, _count, _key, ...args) => {
      if (cmd === 'SMEMBERS') return [];
      if (script.includes('HSETNX')) return args.slice(3);
      saved.push(...args);
      return 1;
    },
    fetchFn: async (_url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      const { state, model } = body;
      const gemini = model === 'google/gemini-decision-2';
      if (state === 'jev-fails' && !gemini) throw new Error('secret');
      if (state === 'gemini-fails' && gemini) return new Response(null, { status: 429 });
      let choice = 'none';
      if (state === 'additional' && gemini) choice = 'security_threat';
      if (state === 'jev-only' && !gemini) choice = 'unknown';
      if (state === 'different') choice = gemini ? 'industrial_accident' : 'unknown';
      return Response.json({ answers: { incident: { choice, confidence: 0.9 } }, usage: { cost: gemini ? 2 : 1 } });
    },
  });
  assert.deepEqual(stats, { reserved: 6, completed: 6 });
  assert.equal(requests.length, 12);
  for (const { title } of reports) {
    const pair = requests.filter(r => r.state === title);
    assert.deepEqual(pair.map(r => r.model), ['typesafe/jev-1.14', 'google/gemini-decision-2']);
    const [jev, gemini] = pair.map(r => r.questions.incident);
    assert.deepEqual(gemini.criteria, jev.criteria);
    assert.equal(gemini.instructions, jev.instructions.replace('current or imminent public safety incident',
      'newly reported, ongoing or imminent public safety incident (including serious violence that has already ended)'));
    assert.match(gemini.instructions, /newly reported/);
  }
  assert.doesNotMatch(JSON.stringify(saved), /secret|additional|https:|jev-fails/);
  const summary = await readFranceShadow(async () => ['0', saved], trial);
  assert.equal(summary.reportedUsd, 5);
  assert.equal(summary.gemini.reportedUsd, 10);
  assert.equal(summary.gemini.compared, 5);
  assert.equal(summary.compared, 5);
  assert.deepEqual(summary.errors, { request: 1 });
  assert.deepEqual(summary.gemini.errors, { http_429: 1 });
  assert.deepEqual(summary.paired, { compared: 4, exact: 1, jevOnly: 1, geminiOnly: 1,
    differentClass: 1, jevMatchesRules: 2, geminiMatchesRules: 2 });
  assert.equal(summary.disagreements.length, 3);
});

test('France shadow redacts before clipping and hashing and checks revocations at dispatch', async () => {
  const start = '2026-12-13T11:00:00Z';
  const trial = shadowTrial(start, start);
  const prefix = 'A'.repeat(495);
  const recent = { ...report, ingestedAt: now, sourcePublishedAt: now,
    rights: { ...report.rights, snippetAllowed: true, maxSnippetChars: 320 } };
  const rows = [
    { ...recent, title: prefix + ' 12 rue Pasteur', permittedSnippet: 'Incendie au 34 avenue Victor Hugo' },
    { ...recent, reportId: 'split', title: 'Accident au 15', permittedSnippet: 'rue Lafayette' },
    { ...recent, reportId: 'removed', canonicalUrl: 'https://example.org/removed' },
  ];
  let batch;
  await produceIncidents(reader(rows), now, (reports, results) => { batch = { reports, results }; });
  assert.equal(batch.reports.length, 3);
  const sent = [];
  const saved = [];
  const redis = async (cmd, script, _count, _key, ...args) => {
    if (cmd === 'SMEMBERS') {
      assert.equal(script, 'news:digest:revoked-urls:v1');
      return ['https://example.org/removed?utm_source=test'];
    }
    if (script.includes('HSETNX')) return args.slice(3);
    saved.push(...args);
    return 1;
  };
  const fetchFn = async (_url, init) => {
    sent.push(JSON.parse(init.body).state);
    return Response.json({ answers: { incident: { choice: 'none' } } });
  };
  const stats = await runFranceShadow({ ...batch, trial, redis, apiKey: 'test', fetchFn, now: () => now });
  assert.deepEqual(stats, { reserved: 2, completed: 2 });
  assert.deepEqual(sent, Array(2).fill(prefix + '\nIncendie au'));
  assert.ok(saved.includes(createHash('sha256').update(JSON.stringify([report.reportId, sent[0]])).digest('hex')));
  assert.doesNotMatch(JSON.stringify(saved), /Pasteur|Victor|Lafayette|example.org/);
  assert.deepEqual((await readFranceShadow(async () => ['0', saved], trial)).errors, { revoked: 1 });
});

test('France shadow rechecks queued reports and fails closed on invalid or unavailable revocations', async () => {
  const start = '2026-12-13T11:00:00Z';
  const trial = shadowTrial(start, start);
  const reports = Array.from({ length: 13 }, (_, i) => ({
    ...report, source: report.sourceId, reportId: String(i), title: String(i), ingestedAt: now, url: report.canonicalUrl,
  }));
  const sent = [];
  let reads = 0;
  const saved = [];
  const redis = async (cmd, script, _count, _key, ...args) => {
    if (cmd === 'SMEMBERS') {
      reads++;
      if (reads === 1) return [];
      if (reads === 2) return [report.canonicalUrl];
      if (reads === 3) return [null];
      throw new Error('private');
    }
    if (script.includes('HSETNX')) return args.slice(3);
    saved.push(...args);
    return 1;
  };
  await runFranceShadow({ reports, trial, redis, apiKey: 'test', now: () => now,
    results: reports.map(() => ({ classified: { inclusion: { included: false } } })),
    fetchFn: async (_url, init) => {
      sent.push(JSON.parse(init.body).state);
      return Response.json({ answers: { incident: { choice: 'none' } } });
    },
  });
  assert.deepEqual(sent, ['12', '12', '11', '11', '10', '10', '9', '9']);
  assert.deepEqual((await readFranceShadow(async () => ['0', saved], trial)).errors,
    { revoked: 4, revocation_unavailable: 5 });
});

test('France shadow stays off outside an explicit seven-day trial and isolates failures', async () => {
  const trial = shadowTrial('2026-12-13T12:00:00Z');
  assert.equal(trial.end, now + 7 * day);
  assert.equal(shadowTrial('2026-02-30T12:00:00Z'), null);
  assert.equal(shadowTrial(undefined), null);
  let calls = 0;
  let saved;
  const options = {
    trial, apiKey: 'secret', now: () => now,
    reports: ['bad', 'network', 'quota'].map(reportId => ({ ...report, reportId, title: reportId, url: report.canonicalUrl, source: report.sourceId, ingestedAt: now })),
    results: Array(3).fill({ classified: { inclusion: { included: false } } }),
    redis: async (_cmd, script, _count, _key, ...args) => {
      calls++;
      if (_cmd === 'SMEMBERS') return [];
      if (script.includes('HSETNX')) return args.slice(3);
      saved = args;
      return 1;
    },
    fetchFn: async (_url, init) => {
      const { state } = JSON.parse(init.body);
      if (state === 'network') throw new Error('secret');
      if (state === 'quota') return new Response('secret', { status: 429 });
      return Response.json({ answers: { incident: { choice: 'secret' } } });
    },
  };
  for (const off of [{ trial: null }, { apiKey: '' }, { now: () => now - 1 }, { now: () => trial.end }]) {
    await runFranceShadow({ ...options, ...off });
  }
  assert.equal(calls, 0);
  await runFranceShadow(options);
  assert.doesNotMatch(JSON.stringify(saved), /secret/);
  const summary = await readFranceShadow(async () => ['0', saved], trial);
  assert.equal(summary.compared, 0);
  assert.deepEqual(summary.errors, { invalid: 1, request: 1, http_429: 1 });
  await assert.doesNotReject(runFranceShadow({ ...options, redis: async () => { throw new Error('secret'); } }));
});

test('retained reports publish a lean serving store + compact hashed reconcile state and same-ID corrections replace prior evidence once', async t => {
  const initial = await produceIncidents(reader([report]), now);
  assert.equal(initial.store.version, 1);
  assert.equal(initial.store.incidents.length, 1);
  // Lean serving payload must omit seeder-only fields.
  assert.equal('reportSnapshots' in initial.store, false);
  assert.equal('reportToIncident' in initial.store, false);
  assert.equal('ingestedReportIds' in initial.store, false);
  assert.ok(!JSON.stringify(initial).includes('Privileged text'));
  assert.match(initial.reconcileState.reportHashes[report.reportId], /^[0-9a-f]{64}$/);
  assert.equal(initial.reconcileState.reportToIncident[report.reportId], initial.store.incidents[0].id);

  const correction = {
    ...report, revision: 2, sourcePublishedAt: now, ingestedAt: now,
    title: 'Évacuation à Marseille après la découverte d’un colis suspect',
  };
  const updated = await produceIncidents(reader([report, correction], initial), now);
  assert.equal(updated.store.incidents[0].id, initial.store.incidents[0].id);
  assert.equal(updated.store.incidents[0].revision, 2);
  assert.equal(updated.store.incidents[0].sources.length, 1);
  assert.equal(updated.store.incidents[0].title, correction.title);
  assert.deepEqual(await produceIncidents(reader([correction], updated), now + 1000), updated);

  // Legacy first-run fallback: when reconcile-state key is absent, migrate from legacy reportSnapshots on STORE_KEY.
  const legacyPriorStore = {
    version: 1,
    incidents: initial.store.incidents,
    reportToIncident: { [report.reportId]: initial.store.incidents[0].id },
    reportSnapshots: { [report.reportId]: { legacy: true } },
  };
  const migrated = await produceIncidents(reader([correction], legacyPriorStore, [], { omitReconcileState: true }), now);
  assert.equal(migrated.store.incidents[0].id, initial.store.incidents[0].id);
  assert.equal(migrated.store.incidents[0].revision, 2);

  assert.equal(STORE_KEY, INCIDENTS_STORE_REDIS_KEY);
  const cpMap = new Map([
    [
      reportCheckpointKey('Ouest-France'),
      JSON.stringify({
        sourceId: 'Ouest-France',
        lastRunAt: now - 5 * 60_000,
        lastSuccessAt: now - 5 * 60_000,
        lastPublishedAt: now - 15 * 60_000,
        consecutiveFailures: 0,
        lastErrorCode: null,
      }),
    ],
  ]);
  const fetchMock = mockRedisPipeline(t, commands => commands.map(cmd => {
    if (cmd[0] === 'SMEMBERS') return { result: [report.canonicalUrl + '?utm_source=feed#story'] };
    if (cmd[0] === 'GET' && cmd[1] === STORE_KEY) return { result: envelope(updated.store) };
    if (cmd[0] === 'MGET') return { result: cmd.slice(1).map(k => cpMap.get(k) ?? null) };
    return { result: null };
  }));

  const snapshot = await new RedisIncidentDataSource().loadSnapshot(now);
  assert.equal(snapshot.storeUnavailable, false);
  assert.ok(snapshot.revokedUrls.has(report.canonicalUrl));
  assert.equal(snapshot.records[0].title, correction.title);
  const ofObs = snapshot.sourceObservations.get('Ouest-France');
  assert.deepEqual(ofObs, {
    locatedByClass: new Map(),
    sourceId: 'Ouest-France',
    lastCheckAt: now - 5 * 60_000,
    lastSuccessAt: now - 5 * 60_000,
    lastFeedPublishedAt: now - 15 * 60_000,
    lastUsableContentAt: null,
    consecutiveFailures: 0,
    lastErrorCode: null,
  });

  // In-isolate 10s memoization serves repeat calls without extra Redis round-trips.
  const callCountAfterFirst = fetchMock.mock.callCount();
  const cached = await new RedisIncidentDataSource().loadSnapshot(now + 1000);
  assert.equal(fetchMock.mock.callCount(), callCountAfterFirst);
  assert.equal(cached.records[0].title, correction.title);
});

test('accepts beyond-feed-cap rows, skips single malformed row with warning, and rejects unknown retainedFrom', async () => {
  const beyondCap = { ...report, reportId: 'ouest-france:cap-1', retainedFrom: 'beyond-feed-cap' };
  const res = await produceIncidents(reader([beyondCap]), now);
  assert.equal(res.store.incidents.length, 1);

  const dayKey = 'news:report-retention:v1:day:' + new Date(report.sourcePublishedAt).toISOString().slice(0, 10);
  // One valid row + one corrupt JSON row + one unknown retainedFrom row -> skips malformed, keeps valid.
  const partial = await produceIncidents(reader([
    report,
    { __rawKey: dayKey, __field: 'bad-json', __value: '{not-json' },
    { __rawKey: dayKey, __field: 'unknown-origin', __value: JSON.stringify({ ...report, reportId: 'unknown-origin', retainedFrom: 'rogue-import' }) },
  ]), now);
  assert.equal(partial.store.incidents.length, 1);
  assert.equal(partial.store.incidents[0].sources[0].reportId, report.reportId);

  // Every row in a non-empty bucket malformed (or unknown retainedFrom) -> throws fail-closed.
  await assert.rejects(
    produceIncidents(reader([
      { __rawKey: dayKey, __field: 'unknown-origin', __value: JSON.stringify({ ...report, reportId: 'unknown-origin', retainedFrom: 'rogue-import' }) },
    ]), now),
    /malformed/i,
  );
});

test('handles malformed revocation URLs and malformed row canonicalUrls without crashing the batch', async () => {
  const badRow = { ...report, reportId: 'ouest-france:bad-url', canonicalUrl: 'not a valid url' };
  const result = await produceIncidents(
    reader([report, badRow], null, ['::malformed-revoked-url::', 'https://other.example/revoked']),
    now,
  );
  assert.equal(result.store.incidents.length, 1);
  assert.equal(result.store.incidents[0].sources[0].reportId, report.reportId);

  // A valid revocation still applies even alongside a malformed revocation entry.
  const revokedRes = await produceIncidents(
    reader([report], null, ['::malformed-revoked-url::', report.canonicalUrl + '?utm_medium=social']),
    now,
  );
  assert.equal(revokedRes.store.incidents.length, 0);
});

test('applyExpiry ages >48h local_media reports to unknown while keeping recent reports active', async () => {
  const recent = await produceIncidents(reader([report]), now);
  assert.ok(['new', 'developing'].includes(recent.store.incidents[0].lifecycle));

  const staleReport = {
    ...report,
    reportId: 'ouest-france:old-72h',
    sourcePublishedAt: now - 72 * hour,
    ingestedAt: now - 72 * hour,
  };
  const expired = await produceIncidents(reader([staleReport]), now);
  assert.equal(expired.store.incidents.length, 1);
  assert.equal(expired.store.incidents[0].lifecycle, 'unknown');

  // Reconciling an incident that crossed the 48h horizon transitions lifecycle to unknown and bumps revision.
  const borderline = {
    ...report,
    reportId: 'ouest-france:borderline',
    sourcePublishedAt: now - 47 * hour,
    ingestedAt: now - 47 * hour,
  };
  const beforeExpiry = await produceIncidents(reader([borderline]), now);
  assert.ok(['new', 'developing'].includes(beforeExpiry.store.incidents[0].lifecycle));
  const afterExpiry = await produceIncidents(
    reader([borderline], beforeExpiry, [], { finishedAt: now + 2 * hour }),
    now + 2 * hour,
  );
  assert.equal(afterExpiry.store.incidents[0].id, beforeExpiry.store.incidents[0].id);
  assert.equal(afterExpiry.store.incidents[0].lifecycle, 'unknown');
  assert.equal(afterExpiry.store.incidents[0].revision, beforeExpiry.store.incidents[0].revision + 1);
});

test('expired, restricted and revoked reports leave no prior snapshots or lineage', async () => {
  const prior = await produceIncidents(reader([report]), now);
  for (const read of [
    reader([report], prior, [report.canonicalUrl + '?utm_source=feed#story']),
    reader([{ ...report, rights: { ...report.rights, commercialRedistribution: false } }], prior),
    reader([{ ...report, sourcePublishedAt: now - 7 * day }], prior),
    reader([{ ...report, sourcePublishedAt: now - 7 * day + 3600_000 }], prior),
    reader([{ ...report, sourceId: 'Not in the last report run' }], prior),
  ]) {
    const result = await produceIncidents(read, now);
    assert.equal(result.store.incidents.length, 0);
    assert.ok(!JSON.stringify(result).includes(report.reportId));
  }
});

test('unavailable upstream, malformed hash and unreadable revocations cannot publish an empty store', async () => {
  const read = reader([]);
  for (const [target, bad] of [['HSCAN', null], ['HSCAN', ['0', ['field']]], ['SMEMBERS', null], ['GET', null]]) {
    await assert.rejects(produceIncidents((cmd, key, cursor) => cmd === target ? bad : read(cmd, key, cursor), now));
  }
  await assert.rejects(produceIncidents((cmd, key, cursor) => key.endsWith(':last-run')
    ? envelope({ finishedAt: now, sources: [{ sourceId: report.sourceId, status: 'ok' }], storedCount: 1 })
    : read(cmd, key, cursor), now), /all day hashes/);
  await assert.rejects(produceIncidents(read, now + day), /stale/);
  await assert.rejects(produceIncidents((cmd, key, cursor) => key === STORE_KEY ? 'bad' : read(cmd, key, cursor), now), /previous/);
});

test('RedisIncidentDataSource fails closed on revocation failure, missing/corrupt/stale store, and validates the serving payload for coverage', async t => {
  // 1. Failed revocation SMEMBERS -> storeUnavailable: true.
  mockRedisPipeline(t, commands => commands.map(cmd => {
    if (cmd[0] === 'SMEMBERS') return { error: 'ERR redis down' };
    return { result: null };
  }));
  const revFailed = await new RedisIncidentDataSource().loadSnapshot(now);
  assert.equal(revFailed.storeUnavailable, true);

  // 2. Missing store -> storeUnavailable: true.
  resetIncidentSnapshotMemoForTests();
  mockRedisPipeline(t, commands => commands.map(cmd => {
    if (cmd[0] === 'SMEMBERS') return { result: [] };
    if (cmd[0] === 'GET' && cmd[1] === STORE_KEY) return { result: null };
    if (cmd[0] === 'MGET') return { result: EXPECTED_INCIDENT_SOURCES.map(() => null) };
    return { result: null };
  }));
  const missingStore = await new RedisIncidentDataSource().loadSnapshot(now);
  assert.equal(missingStore.storeUnavailable, true);

  // 3. Corrupt store JSON -> storeUnavailable: true.
  resetIncidentSnapshotMemoForTests();
  mockRedisPipeline(t, commands => commands.map(cmd => {
    if (cmd[0] === 'SMEMBERS') return { result: [] };
    if (cmd[0] === 'GET' && cmd[1] === STORE_KEY) return { result: '{corrupt-json' };
    if (cmd[0] === 'MGET') return { result: EXPECTED_INCIDENT_SOURCES.map(() => null) };
    return { result: null };
  }));
  const corruptStore = await new RedisIncidentDataSource().loadSnapshot(now);
  assert.equal(corruptStore.storeUnavailable, true);

  // 4. Stale store (_seed.fetchedAt > 90m) -> storeUnavailable: true.
  resetIncidentSnapshotMemoForTests();
  mockRedisPipeline(t, commands => commands.map(cmd => {
    if (cmd[0] === 'SMEMBERS') return { result: [] };
    if (cmd[0] === 'GET' && cmd[1] === STORE_KEY) {
      return { result: envelope({ version: 1, incidents: [] }, now - 95 * 60_000) };
    }
    if (cmd[0] === 'MGET') return { result: EXPECTED_INCIDENT_SOURCES.map(() => null) };
    return { result: null };
  }));
  const staleStore = await new RedisIncidentDataSource().loadSnapshot(now);
  assert.equal(staleStore.storeUnavailable, true);

  // A present key and fresh metadata cannot establish readability.
  resetIncidentSnapshotMemoForTests();
  const seenCommands = [];
  mockRedisPipeline(t, commands => {
    seenCommands.push(...commands);
    return commands.map(cmd => {
      if (cmd[0] === 'SMEMBERS') return { result: [] };
      if (cmd[0] === 'GET' && cmd[1] === INCIDENTS_SEED_META_KEY) {
        return { result: JSON.stringify({ fetchedAt: now - 10 * 60_000, recordCount: 4, sourceVersion: 'public-safety-v1' }) };
      }
      if (cmd[0] === 'GET' && cmd[1] === STORE_KEY) return { result: envelope({ version: 1 }) };
      if (cmd[0] === 'EXISTS' && cmd[1] === STORE_KEY) return { result: 1 };
      if (cmd[0] === 'MGET') {
        return {
          result: cmd.slice(1).map(k => (k === reportCheckpointKey('CERT-FR')
            ? JSON.stringify({ sourceId: 'CERT-FR', lastRunAt: now - 60_000, lastSuccessAt: now - 60_000, lastPublishedAt: now - hour, consecutiveFailures: 0 })
            : null)),
        };
      }
      return { result: null };
    });
  });
  const coverageSnap = await new RedisIncidentDataSource().loadSnapshot(now, { includeRecords: false });
  assert.equal(coverageSnap.storeUnavailable, true);
  assert.deepEqual(coverageSnap.records, []);
  assert.ok(coverageSnap.sourceObservations.has('CERT-FR'));
  assert.ok(
    seenCommands.some(cmd => cmd[0] === 'GET' && cmd[1] === STORE_KEY),
    'coverage must validate the same snapshot as listing',
  );
});

test('fences both generations and rejects a lost lease at publication', async t => {
  const result = await produceIncidents(reader([report]), now);
  const payload = envelope(result.store);
  const env = process.env;
  process.env = { ...env, UPSTASH_REDIS_REST_URL: 'https://redis.invalid', UPSTASH_REDIS_REST_TOKEN: 'fixture', LOCAL_API_MODE: '' };
  t.after(() => { process.env = env; });
  const lockFence = { lockKey: 'seed-lock:incidents', runId: 'a', ttlMs: 120000 };
  let reply = [1, ''];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.deepEqual(JSON.parse(init.body), [
      'EVAL', SEED_LOCK_FENCED_PAIR_SCRIPT, 3, lockFence.lockKey, STORE_KEY, RECONCILE_STATE_KEY,
      'a', 120000, payload, JSON.stringify(result.reconcileState), 7200,
    ]);
    return Response.json({ result: reply });
  });
  const context = { canonicalKey: STORE_KEY, payload, ttlSeconds: 7200, lockFence };
  await publishIncidentSnapshot(result, context);
  reply = [0, 'b'];
  await assert.rejects(publishIncidentSnapshot(result, context), SeedLockLostError);
});

test('recovered source retains a bounded gap and uses eligible evidence instead of a revoked publication', async t => {
  const recent = { ...report, reportId: 'recent', sourcePublishedAt: now - 1000, canonicalUrl: 'https://example.org/revoked' };
  const { store } = await produceIncidents(reader([{ ...report, canonicalUrl: 'https://www.ouest-france.fr/eligible' }, recent], null, [recent.canonicalUrl]), now);
  const failure = { consecutiveFailures: 1, lastRunAt: now - hour,
    gaps: ingestionGaps({ lastRunAt: now - 2 * hour }, now - hour, true) };
  const gaps = ingestionGaps(failure, now, false);
  assert.deepEqual(ingestionGaps({ gaps }, now + 8 * day, false), []);
  mockRedisPipeline(t, commands => commands.map(cmd => {
    if (cmd[0] === 'SMEMBERS') return { result: [] };
    if (cmd[0] === 'GET') return { result: envelope(store) };
    return { result: cmd.slice(1).map(k => k === reportCheckpointKey(report.sourceId)
      ? JSON.stringify({ gaps, lastSuccessAt: now, lastRunAt: now, lastPublishedAt: recent.sourcePublishedAt }) : null) };
  }));
  const source = new RedisIncidentDataSource();
  const coverage = await source.loadSnapshot(now, { includeRecords: false });
  assert.equal(coverage.sourceObservations.get(report.sourceId).lastUsableContentAt, report.sourcePublishedAt);
  assert.deepEqual(coverage.unavailableIntervals, [{ from: now - 2 * hour, to: now, reason: 'source_unavailable:' + report.sourceId }]);
  assert.equal((await source.loadSnapshot(now)).records.length, 1);
});

test('excluded reports cannot refresh source coverage', async () => {
  const excluded = { ...report, reportId: 'excluded', sourcePublishedAt: now - 1000,
    canonicalUrl: 'https://www.ouest-france.fr/sports', title: 'Fausse alerte à la gare de Lyon à Paris' };
  const only = await produceIncidents(reader([excluded]), now);
  assert.deepEqual(only.store.contentBySource, {});
  const mixed = await produceIncidents(reader([report, excluded]), now);
  assert.equal(mixed.store.contentBySource[report.sourceId].publishedAt, report.sourcePublishedAt);
});

test('French places come from event evidence, including department disambiguation and nearby-city qualifiers', async () => {
  const regional = await produceIncidents(reader([{ ...report, title: 'Fuite de gaz à Orange en Occitanie' }]), now);
  assert.equal(regional.store.incidents[0].location.precision, 'region');
  assert.equal(regional.store.incidents[0].location.eligibleForPreciseMapQuery, false);
  for (const [text, expected] of [
    ['à Seysses, au sud de Toulouse', 'Seysses'],
    ['à la prison de Lille-Annœullin', 'Annœullin'],
    ['à Saint-Étienne, Loire : trafic perturbé entre Nice et Marseille', 'Saint-Étienne'],
    ['à Orange, Vaucluse : trafic perturbé entre Nice et Marseille', 'Orange'],
    ['à Èze : trafic perturbé entre Nice et Monaco', 'Èze'],
    ['à Kiev, sa famille est à l’abri en Bretagne', null],
    ['à Laval : trafic perturbé au Canada entre Montréal et Québec', null],
    ['signalée par les secours en Essonne : intervention à Grigny', null],
    ['à Grigny après le départ de renforts venus de l’Essonne', null],
    ['à Grigny. Essonne : autre intervention', null],
    ['à Grigny (Essonne)', 'Grigny'], ['à Grigny, dans l’Essonne', 'Grigny'],
    ['Métropole de Lyon. Évacuation à Saint-Genis-Laval', 'Saint-Genis-Laval'],
    ['à Montauban', 'Montauban'], ['au port de Hyères', 'Hyères'],
    ['à Samatan dans le Gers', 'Samatan'], ['à Lafrançaise', 'Lafrançaise'],
    ['dans le tunnel de Toulon', 'Toulon'], ['. Essonne : évacuation à Grigny', 'Grigny'],
    ['à Paris, dans le quartier de Strasbourg-Saint-Denis', 'Paris'],
    ['à Paris dans le quartier de Strasbourg-S', 'Paris'],
    ['à Montauban sur la ligne POLT (Paris-Orléans-Limoges-Toulouse)', 'Montauban'],
    ['à Montauban (Canada)', null], ['à Laval, au Québec', null],
    ['signalée. Loire. Départ des secours', null], ['à Loiré', 'Loiré'],
    ['à Granville', 'Granville'], ['à Port Said', null], ['à Port', 'Port'], ['à Port (Ain)', 'Port'],
    ['à Lagos', null], ['à Cologne', null], ['à Sion, dans le canton du Valais', null],
    ['à Lagos (Pyrénées-Atlantiques)', 'Lagos'], ['à Cologne dans le Gers', 'Cologne'],
    ['à Orange, dans la province de Mendoza', null],
    ['à Orange dans la province de Québec', null], ['à Orange, canton du Valais', null],
    ['à Montauban, dans le nord du Canada', null],
    ['à Orange dans le Gers et intervention des pompiers', null],
    ['à Orange dans le Vaucluse et intervention des pompiers', 'Orange'],
    ['à Orange dans le Gers', null], ['à Orange, en Isère', null],
    ['à Orange dans le Vaucluse après une alerte', 'Orange'], ['à Orange en pleine rue', 'Orange'],
    ['. Gers : intervention à Orange', null],
    ['à Orange (New Jersey)', null], ['à Orange (84)', 'Orange'],
    ['à Orange (Californie)', null], ['à Orange (Vaucluse)', 'Orange'],
    ['à Brest en Biélorussie', null], ['à Vienne (Autriche)', null],
    ['à Vienne en Autriche', null], ['à Montauban au Canada', null],
    ['à Brest', null], ['à Vienne', null],
    ['à Solesmes', null], ['à Venise', null], ['à Venise sur la place Saint-Marc', null],
    ['à Venise en Italie', null], ['à Venise (Doubs)', 'Venise'],
    ['à Brest dans le Finistère', 'Brest'], ['à Vienne en Isère', 'Vienne'],
    ['à Grigny', null], ['à la gare de Lyon', null], ['à New York', null],
    ['au sud de Toulouse', null], ['à la suite de travaux', null],
  ]) {
    const result = await produceIncidents(reader([{ ...report, title: 'Fuite de gaz ' + text }]), now);
    const loc = result.store.incidents[0].location;
    if (!expected) assert.equal(loc.precision, 'unknown', text);
    else {
      if (expected === 'Granville') {
        assert.deepEqual(loc.coordinates, { latitude: 48.8376, longitude: -1.5971 });
        assert.ok(loc.uncertaintyRadiusKm >= 13);
      }
      assert.equal(loc.label, expected, text);
      assert.equal(loc.precision, 'locality');
      assert.ok(loc.approximate);
      assert.ok(loc.adminCodes.inseeCode);
    }
  }
});

test('French locality matching preserves full commune names and distinguishes Nord from a direction', async () => {
  for (const [site, code] of [
    ['Aure sur Mer', '14591'], ['Aure', '08031'], ['Aure sur Seine', null], ['Aure en Meuse', null],
    ['Solesmes dans le nord de la Sarthe', '72336'], ['Solesmes dans le Nord', '59571'],
    ['Solesmes dans le nord du pays', null],
  ]) {
    const { store } = await produceIncidents(reader([{ ...report, title: 'Fuite de gaz à ' + site }]), now);
    const loc = store.incidents[0].location;
    if (code) assert.equal(loc.adminCodes.inseeCode, code, site);
    else assert.equal(loc.precision, 'unknown', site);
  }
});

test('multi-area reports retain distinct INSEE codes for same-name communes', async () => {
  const title = 'Fuite de gaz à Saint-Aubin (Aisne) et Saint-Aubin (Jura) : trafic perturbé entre Nice et Marseille';
  const { store } = await produceIncidents(reader([{ ...report, title }]), now);
  const location = store.incidents[0].location;
  assert.equal(location.precision, 'multi_area');
  assert.deepEqual(location.areas.map(area => area.adminCodes.inseeCode).sort(), ['02671', '39476']);
});

test('French site clauses retain both affected towns without pinning route endpoints', async () => {
  for (const [site, expected] of [
    ['Paris et Lyon', ['Lyon', 'Paris']], ['Paris, Lyon', ['Lyon', 'Paris']], ['Lyon, Paris', ['Lyon', 'Paris']],
    ['Paris et à Lyon', ['Lyon', 'Paris']], ['Èze et Lyon', ['Lyon', 'Èze']],
    ['Strasbourg et Kehl', ['Kehl', 'Strasbourg']],
  ]) {
    const title = 'Fuite de gaz à ' + site + ' : trafic perturbé entre Nice et Marseille';
    const { store } = await produceIncidents(reader([{ ...report, title }]), now);
    const location = store.incidents[0].location;
    assert.equal(location.precision, 'multi_area', site);
    assert.deepEqual(location.areas.map(area => area.name).sort(), expected);
    assert.equal(location.eligibleForPreciseMapQuery, false);
  }
});

test('oversized durations remain unknown and stable across a JSON storage round trip', async () => {
  for (const duration of ['9'.repeat(307) + ' jours', '9'.repeat(307) + ' heures', '2147483648 minutes']) {
    const rows = [{ ...report, title: 'Fuite de gaz à Lyon depuis ' + duration }];
    const first = await produceIncidents(reader(rows), now);
    const stored = JSON.parse(JSON.stringify(first));
    const second = await produceIncidents(reader(rows, stored), now + 1);
    assert.equal(second.store.incidents[0].revision, first.store.incidents[0].revision);
    assert.equal(first.store.incidents[0].impact.durationMinutes, 'unknown');
  }
});

test('unchanged inputs reprocess stale location and class once, keeping the incident ID', async () => {
  const prior = await produceIncidents(reader([report]), now);
  const old = prior.store.incidents[0];
  old.location.label = 'Lyon';
  old.incidentClass = 'unknown';
  const fixed = await produceIncidents(reader([report], prior), now + 1);
  const current = fixed.store.incidents[0];
  assert.equal(current.id, old.id);
  assert.equal(current.location.label, 'Paris');
  assert.equal(current.incidentClass, 'security_threat');
  assert.equal(current.revision, old.revision + 1);
  const stable = await produceIncidents(reader([report], fixed), now + 2);
  assert.deepEqual(stable.store.incidents, fixed.store.incidents);
});

test('road direction does not override the commune named at the accident site', async () => {
  for (const [site, direction] of [
    ['Guémar', 'Colmar vers Strasbourg'],
    ['La Ferté-Bernard', 'Le Mans vers Paris'],
    ['Guémar', 'Colmar vers Porte de Paris'],
    ['Guémar', 'le Havre vers Paris'],
    ['Guémar', 'Strasbourg vers la Rochelle'],
    ['Guémar', 'Colmar-Strasbourg'],
    ['Guémar', 'Colmar – Strasbourg'],
    ['La Ferté-Bernard', 'Le Mans-Paris'],
    ['Guémar', 'province-Paris'],
    ['Guémar', 'province vers Paris'],
    ['Guémar', 'Strasbourg'],
  ]) {
    const { store } = await produceIncidents(reader([{ ...report,
      title: site + '. Accident sur la route',
      permittedSnippet: 'Accident au niveau de la commune de ' + site + ', dans le sens ' + direction + '.',
      rights: { ...report.rights, snippetAllowed: true, maxSnippetChars: 240 },
    }]), now);
    assert.equal(store.incidents[0].location.label, site, direction);
  }
  const { store } = await produceIncidents(reader([{ ...report,
    title: 'Fuite de gaz dans le sens Le Havre vers Porte de Paris à Strasbourg',
  }]), now);
  assert.equal(store.incidents[0].location.label, 'Strasbourg');
  for (const cue of ['À', 'Commune de', 'Ville de']) {
    const upper = await produceIncidents(reader([{ ...report,
      title: 'Fuite de gaz dans le sens Colmar vers Strasbourg ' + cue + ' Guémar',
    }]), now);
    assert.equal(upper.store.incidents[0].location.label, 'Guémar', cue);
  }
  const foreign = await produceIncidents(reader([{ ...report,
    title: 'Accident à Montreux : la route est coupée dans le sens Lausanne vers Sion en Suisse',
  }]), now);
  assert.notEqual(foreign.store.incidents[0].location.countryCode, 'FR');
});

test('ICI local assault advances freshness while newer unrelated news does not', async () => {
  const sourceId = 'ICI (France Bleu)';
  const rows = ["Nantes : la présidente de l'université agressée en centre-ville par un individu masqué",
    'Euro de handball : les Bleues arrachent le nul'].map((title, i) => ({ ...report, sourceId, title,
    reportId: 'ici:' + i, canonicalUrl: 'https://www.ici.fr/' + i, sourcePublishedAt: now - (2 - i) * hour, ingestedAt: now }));
  const { store } = await produceIncidents(reader(rows, null, [], { sources: [sourceId] }), now);
  assert.equal(store.contentBySource[sourceId]?.publishedAt, now - 2 * hour);
  assert.deepEqual(store.incidents.map(x => [x.location.label, x.incidentClass]), [['Nantes', 'security_threat']]);
});

test('a negated assault does not corroborate a different incident in the same city', async () => {
  const sources = ['Ouest-France', 'Le Progrès'];
  for (const denial of ['la victime n’a pas été agressée dans la rue', 'aucune agression',
    'la présidente n’a pas été victime d’une agression',
    'pas d’agression dans la rue', 'l’agression n’a pas eu lieu', 'elle affirme ne pas avoir été agressée']) {
    const rows = ['Nantes : la présidente agressée en centre-ville', 'Braquage à Nantes : ' + denial]
      .map((title, i) => ({ ...report, title, sourceId: sources[i], reportId: 'distinct:' + i,
        canonicalUrl: i ? 'https://www.leprogres.fr/item' : report.canonicalUrl }));
    const { store } = await produceIncidents(reader(rows, null, [], { sources }), now);
    assert.deepEqual(store.incidents.map(x => x.confidence), ['single_source', 'single_source'], denial);
  }
});

test('late shooting updates require matching district and victim evidence within a day', async () => {
  const first = 'Des coups de feu dans le 10e arrondissement de Paris, un policier touché par balle';
  const recap = 'Un homme ouvre le feu dans le Xe arrondissement de Paris : policier blessé… Ce que l’on sait';
  for (const [second, delay, count] of [
    [recap, 19, 1], [recap.replace('Xe', 'XIe'), 19, 2],
    [recap.replace('policier', 'passant'), 19, 2], [recap, 25, 2],
    [recap.replace('Ce que l’on sait', 'Ce qu’on sait'), 19, 1],
    [recap.split('…')[0], 19, 2],
    ['Nouvelle fusillade dans le Xe arrondissement de Paris : policier blessé par balle, ce que l’on sait', 19, 2],
    ['Un autre policier blessé par balle dans le Xe arrondissement de Paris : ce que l’on sait', 19, 2],
    ['Un second policier blessé par balle dans le Xe arrondissement de Paris : ce que l’on sait', 19, 2],
  ]) {
    const rows = [first, second]
      .map((title, i) => ({ ...report, title, reportId: 'case:' + i, canonicalUrl: report.canonicalUrl + i,
        sourcePublishedAt: now - (1 - i) * delay * hour, ingestedAt: now - (1 - i) * delay * hour }));
    const { store } = await produceIncidents(reader(rows), now);
    assert.equal(store.incidents.length, count, rows[1].title);
  }
});

test('street assaults in one city merge only when a second detail matches', async () => {
  const president = 'Nantes : la présidente de l’université agressée en centre-ville par un individu masqué';
  for (const [first, second, count, snippet] of [
    [president, 'Nantes : un livreur à vélo agressé dans la rue, il perd trois dents', 2],
    [president, 'Nantes : une femme agressée en centre-ville par un individu', 2],
    ['Nantes : un homme agressé dans la rue mardi soir', 'Nantes : mardi soir, un homme violemment agressé dans la rue', 2],
    ['Loire-Atlantique. À Nantes, un lycéen agressé dans la rue', 'Loire-Atlantique. À Nantes, une retraitée agressée dans la rue', 2],
    [president, 'Repérée par un individu masqué, la présidente de l’université de Nantes agressée en plein centre-ville', 1],
    ['Nantes : deux lycéens agressés dans la rue', 'Nantes : une lycéenne agressée en centre-ville', 1],
    [president, 'Nantes : Carine Bernault agressée en centre-ville', 1, 'Carine Bernault préside l’université.'],
  ]) {
    const rows = [first, second].map((title, i) => ({ ...report, title, reportId: 'assault:' + i,
      sourceId: ['Ouest-France', 'Le Progrès'][i], canonicalUrl: i ? 'https://www.leprogres.fr/item' : report.canonicalUrl,
      ...(snippet ? { permittedSnippet: snippet, rights: { ...report.rights, snippetAllowed: true, maxSnippetChars: 240 } } : {}),
      sourcePublishedAt: now - (5 - i) * hour, ingestedAt: now - (5 - i) * hour }));
    const { store } = await produceIncidents(reader(rows, null, [], { sources: ['Ouest-France', 'Le Progrès'] }), now);
    assert.equal(store.incidents.length, count, second);
    if (count === 2) assert.deepEqual(store.incidents.map(x => x.confidence), ['single_source', 'single_source'], second);
  }
});

test('a district recap joins its own shooting when another district had one the same day', async () => {
  const titles = ['Des coups de feu dans le 10e arrondissement de Paris, un policier touché par balle',
    'Fusillade dans le 19e arrondissement de Paris : un mort et deux blessés',
    'Un homme ouvre le feu dans le Xe arrondissement de Paris : policier blessé… Ce que l’on sait'];
  // Incident IDs are hashes, so several dates cover both candidate orders.
  for (let i = 0; i < 12; i += 1) {
    const at = now - i * day;
    const rows = titles.map((title, n) => ({ ...report, title, reportId: 'district:' + i + ':' + n,
      canonicalUrl: report.canonicalUrl + i + '-' + n, sourcePublishedAt: at - [20, 1.5, 1][n] * hour, ingestedAt: at - [20, 1.5, 1][n] * hour }));
    const { store } = await produceIncidents(reader(rows, null, [], { finishedAt: at }), at);
    const groups = store.incidents.map(x => x.sources.map(s => s.reportId.split(':')[2]).sort().join()).sort();
    assert.deepEqual(groups, ['0,2', '1'], String(i));
  }
});

test('French replay groups independent reports without merging other events or nearby communes', async () => {
  const sources = ['Ouest-France', 'Le Progrès'];
  const rows = [
    'Un policier blessé par balle à Paris dans le quartier de Strasbourg-Saint-Denis',
    'Des coups de feu à Paris, un policier blessé',
    'Braquage d’une bijouterie à Paris',
    'Plusieurs bateaux détruits par les flammes au port de Hyères',
    'Un incendie ravage trois bateaux à Hyères',
    'Un incendie ravage trois bateaux à Toulon',
    'Strasbourg. Grève pour une « prime canicule »',
  ].map((title, i) => ({ ...report, reportId: String(i), title, sourceId: sources[i % 2],
    canonicalUrl: (i % 2 ? 'https://www.leprogres.fr/' : 'https://www.ouest-france.fr/') + i }));
  const run = prior => produceIncidents(reader(rows, prior, [], { sources }), now);
  const result = await run();
  const incidents = result.store.incidents;
  assert.deepEqual(incidents.map(r => [r.location.label, r.sources.length]).sort(), [
    ['Hyères', 2], ['Paris', 1], ['Paris', 2], ['Toulon', 1],
  ]);
  assert.equal(incidents.find(r => r.location.label === 'Paris' && r.sources.length === 2).confidence, 'corroborated');
  assert.deepEqual((await run(JSON.parse(JSON.stringify(result)))).store.incidents, incidents);
});

test('coverage separates located classes and ignores later revocation and unlocated reports', async t => {
  const weather = { ...report, reportId: 'weather', title: 'Tempête à Paris', canonicalUrl: 'https://www.ouest-france.fr/weather' };
  const other = { ...report, reportId: 'other', title: 'Fusillade en pleine rue', canonicalUrl: 'https://www.ouest-france.fr/other' };
  const { store } = await produceIncidents(reader([report, weather, other]), now);
  mockRedisPipeline(t, commands => commands.map(cmd => {
    if (cmd[0] === 'SMEMBERS') return { result: [report.canonicalUrl] };
    if (cmd[0] === 'GET') return { result: envelope(store) };
    return { result: cmd.slice(1).map(() => JSON.stringify({ lastSuccessAt: now, lastRunAt: now })) };
  }));
  const coverage = await new RedisIncidentDataSource().loadSnapshot(now, { includeRecords: false });
  assert.deepEqual([...coverage.sourceObservations.get(report.sourceId).locatedByClass], [['hazard_weather', weather.sourcePublishedAt]]);
});

test('a robbery and a shooting can describe the same incident in either report order', async () => {
  const sources = ['Ouest-France', 'Le Progrès'];
  const titles = ['Braquage à Paris : un homme ouvre le feu', 'Des coups de feu à Paris'];
  for (const ordered of [titles, titles.toReversed()]) {
    const rows = ordered.map((title, i) => ({ ...report, reportId: String(i), title, sourceId: sources[i],
      canonicalUrl: i ? 'https://www.leprogres.fr/local' : report.canonicalUrl }));
    const { store } = await produceIncidents(reader(rows, null, [], { sources }), now);
    assert.equal(store.incidents.length, 1);
    assert.equal(store.incidents[0].confidence, 'corroborated');
  }
});

test('French grouping requires event evidence and considers every supporting headline', async () => {
  const sources = ['Ouest-France', 'Le Progrès'];
  async function replay(titles) {
    const rows = titles.map((title, i) => ({ ...report, reportId: String(i), title, sourceId: sources[i % 2],
      canonicalUrl: (i % 2 ? 'https://www.leprogres.fr/' : 'https://www.ouest-france.fr/') + i }));
    return (await produceIncidents(reader(rows, null, [], { sources }), now)).store.incidents;
  }
  const shooting = 'Des coups de feu à Paris';
  const robbery = 'Braquage à Paris';
  for (const pair of [
    ['Fusillade à Paris', 'Un homme blessé par balles à Paris'],
    [robbery, 'Un homme braqué puis séquestré à Paris'],
  ]) {
    const events = await replay(pair);
    assert.equal(events.length, 1, pair[1]);
    assert.equal(events[0].confidence, 'corroborated', pair[1]);
  }
  const [question] = await replay([shooting, shooting + ' ?']);
  assert.equal(question.sources.length, 2);
  assert.equal(question.confidence, 'single_source');
  assert.equal((await replay([shooting, 'Prise d’otage à Paris'])).length, 2);
  assert.equal((await replay([robbery, 'Braquage à Paris : un homme ouvre le feu', shooting])).length, 1);
  const border = ['Des coups de feu à Strasbourg', 'Prise d’otage à Kehl'];
  for (const titles of [border, border.toReversed()]) {
    const events = await replay(titles);
    assert.deepEqual(events.map(event => event.location.countryCode).sort(), ['DE', 'FR']);
    assert.ok(events.every(event => event.confidence === 'single_source'));
  }
  const multi = 'Des coups de feu à Paris et Lyon';
  const unrelated = 'Prise d’otage à Paris et Marseille';
  for (const titles of [[multi, unrelated], [unrelated, multi]]) {
    const events = await replay(titles);
    assert.equal(events.length, 2);
    assert.ok(events.every(event => event.location.precision === 'multi_area' && event.confidence === 'single_source'));
  }
  assert.equal((await replay([multi, 'Fusillade à Paris et Marseille'])).length, 2);
  assert.equal((await replay([multi, 'Prise d’otage à Lyon et Paris'])).length, 2);
  const related = await replay([multi, 'Fusillade à Lyon et Paris']);
  assert.equal(related.length, 1);
  assert.equal(related[0].sources.length, 2);
  const collision = 'Accident à Paris : 3 blessés dans la collision';
  const copies = await replay([collision, collision]);
  assert.equal(copies.length, 1);
  assert.equal(copies[0].sources.length, 2);
  assert.equal(copies[0].corroboration.independentFamilyCount, 1);
  assert.equal(copies[0].confidence, 'single_source');
});

test('French contracted articles resolve Le/Les communes without summary destination override or generic noun false positives', async () => {
  const withSnippet = (id, title, permittedSnippet = '') => ({
    ...report,
    reportId: 'fr-contract:' + id,
    canonicalUrl: report.canonicalUrl + '-' + id,
    title,
    permittedSnippet,
    rights: { ...report.rights, snippetAllowed: Boolean(permittedSnippet), maxSnippetChars: 320 },
  });

  // Live production Ouest-France report: "au Mans" in title must win over "du Mans vers Paris" in summary.
  const leMansTrains = await produceIncidents(reader([withSnippet(
    'lemans-trains',
    'Tempête Éric : plus aucun train ne circule au Mans ce vendredi 1er janvier 2027, tous les TER et TGV sont supprimés',
    'Après quelques rares départs ce vendredi 1er janvier 2027, plus aucun train ne circulera de la journée en gare du Mans : ni TGV, ni TER. Le dernier train est parti à 10 h 59 du Mans vers Paris.',
  )]), now);
  assert.equal(leMansTrains.store.incidents.length, 1);
  assert.equal(leMansTrains.store.incidents[0].location.label, 'Le Mans');
  assert.equal(leMansTrains.store.incidents[0].location.adminCodes.inseeCode, '72181');

  // Second live Ouest-France report: "fermés au Mans" with no city in summary.
  const leMansParks = await produceIncidents(reader([withSnippet(
    'lemans-parks',
    'Tempête Éric : la Sarthe placée en vigilance orange « vent » ce vendredi, tous les parcs et jardins fermés au Mans',
    'Météo France vient de placer la Sarthe en vigilance orange « vent », vendredi 1er janvier 2027, en raison du passage de la tempête Éric.',
  )]), now);
  assert.equal(leMansParks.store.incidents.length, 1);
  assert.equal(leMansParks.store.incidents[0].location.label, 'Le Mans');
  assert.equal(leMansParks.store.incidents[0].location.adminCodes.inseeCode, '72181');

  // Other contracted forms: au <Le>, aux <Les>, SITE_CUE du <Le>, and qualified Le Palais.
  for (const [id, title, expectedLabel, expectedInsee] of [
    ['lehavre', 'Incendie dans un entrepôt au Havre', 'Le Havre', '76351'],
    ['sables', 'Tempête : la digue submergée aux Sables-d’Olonne', "Les Sables-d'Olonne", '85194'],
    ['port-lehavre', 'Incendie dans un entrepôt au port du Havre', 'Le Havre', '76351'],
    ['lepalais-qualified', 'Incendie dans un immeuble au Palais (Morbihan)', 'Le Palais', '56152'],
    ['lechatelet-qualified', 'Incendie dans un immeuble au Châtelet (Cher)', 'Le Châtelet', '18059'],
    ['lecaire-qualified', 'Incendie dans un immeuble au Caire (Alpes-de-Haute-Provence)', 'Le Caire', '04037'],
  ]) {
    const { store } = await produceIncidents(reader([withSnippet(id, title)]), now);
    assert.equal(store.incidents.length, 1, title);
    assert.equal(store.incidents[0].location.label, expectedLabel, title);
    assert.equal(store.incidents[0].location.adminCodes.inseeCode, expectedInsee, title);
  }

  // Generic capitalized landmark nouns after au/aux must not pin to homonymous tiny villages without a department qualifier.
  for (const [id, title, summary] of [
    ['halles', 'Incendie dans un immeuble aux Halles ce matin'],
    ['palais', 'Incendie dans un immeuble au Palais ce matin'],
    ['parc', 'Incendie dans un immeuble au Parc ce matin'],
    ['chatelet', 'Incendie dans un immeuble au Châtelet ce matin'],
    ['pompidou', 'Incendie dans un immeuble au Pompidou ce matin'],
    ['ternes', 'Incendie dans un immeuble aux Ternes ce matin'],
    // Foreign places whose French names match a small commune.
    ['caire', 'Incendie dans un immeuble au Caire : trois blessés'],
    ['vermont', 'Incendie dans un immeuble au Vermont : trois blessés'],
    // Explicit foreign context in the summary vetoes the headline commune.
    ['belgique', 'Incendie dans un entrepôt au Mans', 'La scène se passe en Belgique.'],
  ]) {
    const { store } = await produceIncidents(reader([withSnippet(id, title, summary)]), now);
    assert.equal(store.incidents.length, 1, title);
    assert.equal(store.incidents[0].location.precision, 'unknown', title);
  }

  // "aux Halles à Paris" still pins to Paris (not multi_area with Les Halles, Rhône).
  const hallesParis = await produceIncidents(reader([withSnippet('halles-paris', 'Incendie dans un immeuble aux Halles à Paris')]), now);
  assert.equal(hallesParis.store.incidents.length, 1);
  assert.equal(hallesParis.store.incidents[0].location.label, 'Paris');

  // A street address redacted from the summary stays flagged on a headline commune.
  const redactedSummary = await produceIncidents(reader([withSnippet(
    'redacted-summary', 'Incendie dans un entrepôt au Mans', 'Les faits au 12 rue de la Paix.',
  )]), now);
  assert.equal(redactedSummary.store.incidents[0].location.label, 'Le Mans');
  assert.equal(redactedSummary.store.incidents[0].location.redactedPersonalAddress, true);

  // Summary-only city still resolves when the headline names no locality.
  const summaryOnly = await produceIncidents(reader([withSnippet(
    'summary-only',
    'Un incendie ravage un entrepôt ce matin',
    'Le feu s’est déclaré tôt ce matin à Paris.',
  )]), now);
  assert.equal(summaryOnly.store.incidents[0].location.label, 'Paris');

  // Residence mention in headline must not override an explicit incident city in the summary.
  const residentVsSite = await produceIncidents(reader([withSnippet(
    'resident-vs-site',
    'Un homme résidant à Lyon blessé par balle',
    'La fusillade a eu lieu à Paris.',
  )]), now);
  assert.equal(residentVsSite.store.incidents.length, 1);
  assert.equal(residentVsSite.store.incidents[0].location.label, 'Paris');

  // Explicit incident at the victim's residence still preserves the headline commune,
  // including when a suspect is mentioned afterward, "À son domicile" leads the sentence,
  // or the summary states the attack occurred at the resident's home.
  for (const [id, title, summary, expectedLabel, expectedInsee] of [
    ['at-residence', 'Un homme domicilié au Mans poignardé à son domicile', '', 'Le Mans', '72181'],
    ['at-residence-suspect', 'Un homme résidant à Granville poignardé à son domicile par un suspect', '', 'Granville', '50218'],
    ['at-residence-leading', 'À son domicile, un homme résidant à Granville poignardé', '', 'Granville', '50218'],
    ['at-residence-summary', 'Un homme domicilié à Granville poignardé', 'Il a été attaqué à son domicile.', 'Granville', '50218'],
    ['at-residence-after-suspect', 'Un homme domicilié à Granville poignardé', 'Le suspect a pris la fuite. La victime a été attaquée à son domicile.', 'Granville', '50218'],
    ['at-residence-apartment', 'Une femme domiciliée à Granville poignardée dans son appartement', '', 'Granville', '50218'],
    ['at-residence-chez-elle', 'Une femme domiciliée à Granville poignardée chez elle', '', 'Granville', '50218'],
    ['fire-origin-granville', 'Un incendie né à Granville ravage un immeuble', '', 'Granville', '50218'],
    ['fire-origin-aux-granville', 'Un incendie est né à Granville et ravage un immeuble', '', 'Granville', '50218'],
    ['fire-origin-adj-granville', 'Un incendie criminel né à Granville ravage un immeuble', '', 'Granville', '50218'],
  ]) {
    const { store } = await produceIncidents(reader([withSnippet(id, title, summary)]), now);
    assert.equal(store.incidents.length, 1, title);
    assert.equal(store.incidents[0].location.label, expectedLabel, title);
    assert.equal(store.incidents[0].location.adminCodes.inseeCode, expectedInsee, title);
  }

  // Origin and birthplace ("originaire de", "née au") are never a current home even when "À son domicile" appears,
  // and biographical residence forms ("qui réside", "qui habite", "demeurant") yield to an explicit summary site.
  for (const [id, title, summary] of [
    ['origin-with-home', 'À son domicile, une femme originaire de la commune de Granville poignardée', 'L’agression a eu lieu à Paris.'],
    ['birthplace-lemans', 'Une femme née au Mans poignardée', 'L’agression a eu lieu à Paris.'],
    ['birthplace-age-lemans', 'Une femme de 30 ans née au Mans poignardée', 'L’agression a eu lieu à Paris.'],
    ['birthplace-age-granville', 'Un homme de 40 ans né à Granville blessé par balle', 'La fusillade a eu lieu à Paris.'],
    ['qui-reside', 'Un homme qui réside à Samatan évacué après un incendie dans un immeuble', 'L’incendie s’est déclaré à Paris.'],
    ['demeurant', 'Un retraité demeurant à Samatan blessé par balle', 'La fusillade a eu lieu à Paris.'],
    ['habitant', 'Une femme habitant à Granville blessée par balle', 'La fusillade a eu lieu à Paris.'],
    ['qui-vit', 'Une femme qui vit à Granville blessée par balle', 'La fusillade a eu lieu à Paris.'],
    ['ternes-paris', 'Incendie dans un immeuble aux Ternes', 'Le feu a pris à Paris.'],
  ]) {
    const { store } = await produceIncidents(reader([withSnippet(id, title, summary)]), now);
    assert.equal(store.incidents.length, 1, title);
    assert.equal(store.incidents[0].location.label, 'Paris', title);
  }

  // A suspect/arrest sentence before a later "chez lui" in the summary must not pin the resident's town.
  const crossSentenceSuspectHome = await produceIncidents(reader([withSnippet(
    'cross-sentence-suspect-home',
    'Un homme domicilié à Granville blessé par balle',
    'Le suspect a été arrêté. Une arme a été retrouvée chez lui.',
  )]), now);
  assert.equal(crossSentenceSuspectHome.store.incidents.length, 1);
  assert.equal(crossSentenceSuspectHome.store.incidents[0].location.precision, 'unknown');

  // Another person's home arrest in a later clause must not disable the residence exclusion.
  const suspectHomeArrest = await produceIncidents(reader([withSnippet(
    'suspect-home-arrest',
    'Un homme domicilié au Mans blessé par balle, le suspect interpellé chez lui',
    'La fusillade a eu lieu à Paris.',
  )]), now);
  assert.equal(suspectHomeArrest.store.incidents.length, 1);
  assert.equal(suspectHomeArrest.store.incidents[0].location.label, 'Paris');

  // Department desk heading before a contracted generic name ("Morbihan : au Palais") stays qualified.
  const headingQualified = await produceIncidents(reader([withSnippet(
    'morbihan-palais',
    'Morbihan : au Palais, un incendie ravage un immeuble',
  )]), now);
  assert.equal(headingQualified.store.incidents.length, 1);
  assert.equal(headingQualified.store.incidents[0].location.label, 'Le Palais');
  assert.equal(headingQualified.store.incidents[0].location.adminCodes.inseeCode, '56152');

  // Capitalized SITE_CUE after "au" ("au Port de Granville") must keep the full site cue.
  const portGranville = await produceIncidents(reader([withSnippet(
    'port-granville',
    'Incendie dans un entrepôt au Port de Granville',
  )]), now);
  assert.equal(portGranville.store.incidents.length, 1);
  assert.equal(portGranville.store.incidents[0].location.label, 'Granville');
  assert.equal(portGranville.store.incidents[0].location.adminCodes.inseeCode, '50218');

  // Sentence-initial and post-punctuation contracted cues ("Aux Sables-d’Olonne") must resolve.
  for (const [id, title] of [
    ['initial-aux', 'Aux Sables-d’Olonne, un incendie ravage un immeuble'],
    ['post-period-aux', 'Tempête Éric. Aux Sables-d’Olonne, un incendie ravage un immeuble'],
  ]) {
    const { store } = await produceIncidents(reader([withSnippet(id, title, 'Les pompiers de Paris envoient des renforts.')]), now);
    assert.equal(store.incidents.length, 1, title);
    assert.equal(store.incidents[0].location.label, "Les Sables-d'Olonne", title);
    assert.equal(store.incidents[0].location.adminCodes.inseeCode, '85194', title);
  }
});

test('French headline communes yield to an incident site stated in the summary', async () => {
  const locate = async (id, title, permittedSnippet = '') => {
    const { store } = await produceIncidents(reader([{
      ...report,
      reportId: 'fr-precedence:' + id,
      canonicalUrl: report.canonicalUrl + '-' + id,
      title,
      permittedSnippet,
      rights: { ...report.rights, snippetAllowed: Boolean(permittedSnippet), maxSnippetChars: 320 },
    }]), now);
    assert.equal(store.incidents.length, 1, title);
    return store.incidents[0].location;
  };
  for (const [id, title, summary, label] of [
    // The headline town is a hospital, arrest or travel destination, or a biographical mention.
    ['transfer', 'Incendie dans un immeuble : un blessé transféré au Mans', 'L’incendie a eu lieu à Nantes.', 'Nantes'],
    ['arrest', 'Un suspect arrêté à Granville après une fusillade', 'La fusillade a eu lieu à Nantes.', 'Nantes'],
    ['travel', 'Incendie dans un entrepôt sur la route menant au Havre', 'Le feu a pris à Rouen.', 'Rouen'],
    ['born-rixe', 'L’homme blessé par balle lors de la rixe est né au Mans', 'La fusillade a eu lieu à Paris.', 'Paris'],
    ['treated-home', 'Un homme domicilié au Mans blessé par balle puis soigné à son domicile', 'L’agression a eu lieu à Paris.', 'Paris'],
    // Not an alternative site: route endpoint, hospital, arrest, residence, or a mention of the headline town.
    ['vers', 'Incendie dans un immeuble au Mans', 'Aucun train du Mans vers Paris.', 'Le Mans'],
    ['route', 'Incendie dans un immeuble au Mans', 'Aucun train ne va de Lille à Paris.', 'Le Mans'],
    ['hospital', 'Incendie dans un immeuble à Granville', 'Un blessé a été transporté par hélicoptère à Nantes.', 'Granville'],
    ['suspect-held', 'Un homme tué par balle à Granville', 'Le suspect a été interpellé à Nantes.', 'Granville'],
    ['summary-resident', 'Un homme tué par balle à Granville', 'La victime, domiciliée à Nantes, avait 30 ans.', 'Granville'],
    ['summary-living', 'Un homme tué par balle à Granville', 'La victime, vivant à Nantes, avait 30 ans.', 'Granville'],
    ['repeated', 'Incendie dans un immeuble au Mans', 'Au Mans, un immeuble a brûlé. Un autre feu est signalé à Paris.', 'Le Mans'],
    // Live reports: any mention of the headline commune in the summary confirms it.
    ['cannes', 'Un homme tué par balle à Cannes', 'Il a été abattu mardi en plein Cannes. Son passager a été opéré dans la nuit à Nice.', 'Cannes'],
    ['barr', 'Incendie dans un immeuble à Barr', 'Trois véhicules ont brûlé à Sélestat. A Barr, des policiers ont été pris à partie.', 'Barr'],
    ['barr-prefix', 'Incendie dans un immeuble à Barr', 'L’incendie a eu lieu à Strasbourg, près du quartier Barrès.', 'Strasbourg'],
    // "installé à" also describes objects.
    ['radar', 'Incendie dans un immeuble près de la RN88', 'Le radar est installé à Saint-Ferréol-d’Auroure.', "Saint-Ferréol-d'Auroure"],
    // A fire in the resident's own home is at the residence.
    ['own-house-fire', 'Un homme domicilié à Granville meurt dans l’incendie de sa maison', '', 'Granville'],
    // School, tunnel and mall names after du/des are usually common nouns.
    ['college-pins-city', 'Incendie au collège des Pins', 'Le feu a pris à Lyon.', 'Lyon'],
  ]) assert.equal((await locate(id, title, summary)).label, label, title + ' | ' + summary);

  // Conflicting small communes, common-noun venues and biographical mentions stay unpinned.
  for (const [id, title, summary] of [
    ['two-communes', 'Incendie dans un immeuble à Granville', 'L’incendie a aussi touché une maison à Donville-les-Bains.'],
    ['college-pins', 'Incendie au collège des Pins'],
    ['lycee-tilleul', 'Incendie au lycée du Tilleul'],
    ['tunnel-chemin', 'Incendie dans le tunnel du Chemin'],
    ['mall-pontets', 'Incendie au centre commercial des Pontets'],
    ['vivant', 'Un homme vivant à Granville blessé par balle'],
    ['born-year', 'Un homme né en 1990 au Mans blessé par balle'],
    ['born-date', 'Un homme né le 3 mai à Granville blessé par balle'],
  ]) assert.equal((await locate(id, title, summary)).precision, 'unknown', title);
});

test('French geolocation fixes non-site mentions, corridor headings, ligatures, train stations, and same-sentence department confirmation', async () => {
  const locate = async (id, title, permittedSnippet = '') => {
    const { store } = await produceIncidents(reader([{
      ...report,
      reportId: 'fr-geo-fix:' + id,
      canonicalUrl: report.canonicalUrl + '-' + id,
      title,
      permittedSnippet,
      rights: { ...report.rights, snippetAllowed: Boolean(permittedSnippet), maxSnippetChars: 320 },
    }]), now);
    assert.equal(store.incidents.length, 1, title);
    return store.incidents[0].location;
  };

  // Positive locality fixes from live production reports.
  for (const [id, title, summary, expectedLabel, expectedInsee] of [
    [
      'ostheim',
      'Ostheim. Accident sur la RD83 entre Strasbourg et Colmar, des perturbations sur la route',
      'Un accident entre quatre véhicules s’est produit sur la RD83 à hauteur de l’échangeur d’Ostheim, dans le sens Strasbourg-Colmar.',
      'Ostheim', '68252',
    ],
    [
      'verdun-sur-garonne',
      'Accident de la route en Tarn-et-Garonne : un jeune homme évacué par hélicoptère vers Toulouse après une sortie de route',
      'Un accident de la route s’est produit tôt ce matin sur la route départementale 26, à Verdun-sur-Garonne (Tarn-et-Garonne).',
      'Verdun-sur-Garonne', '82190',
    ],
    [
      'cannes-not-nice',
      'Mort de Joseph Menconi à Cannes : Johann Carta, le passager blessé par balles a été opéré dans la nuit à Nice, la PJ poursuit ses investigations',
      'Alors que la PJ de Nice débute une enquête, l’homme blessé a été opéré dans la nuit à l’hôpital Pasteur de Nice.',
      'Cannes', '06029',
    ],
    [
      'hoenheim-ligature',
      'Bas-Rhin. Un homme mortellement percuté par un TER à Hoenheim, la circulation des trains a été perturbée',
      'Un TER a percuté un homme âgé de 74 ans à environ un km de la gare de Hoenheim.',
      'Hœnheim', '67204',
    ],
    [
      'gare-du-mans',
      'Tempête Éric : suppressions de trains, retards… De nombreuses perturbations en gare du Mans ce vendredi matin',
      'Plusieurs TGV et Ouigo sont supprimés en gare du Mans.',
      'Le Mans', '72181',
    ],
    [
      'gare-de-rennes',
      'Trafic ferroviaire interrompu en gare de Rennes après un colis suspect',
      '',
      'Rennes', '35238',
    ],
    [
      'laval-same-sentence-dept',
      'VIDÉO - Tempête Éric : des blocs d’isolation tombent d’un toit d’immeuble à Laval',
      'Lors du passage de la tempête Éric en Mayenne, des blocs d’isolation sont tombés du toit d’un immeuble à Laval.',
      'Laval', '53130',
    ],
    [
      'evacue-incident-site',
      'Un immeuble évacué à Paris après une fuite de gaz',
      '',
      'Paris', '75056',
    ],
    [
      'evacue-hospital-transfer',
      'Incendie dans un immeuble à Granville',
      'Un blessé a été évacué à l’hôpital de Nantes.',
      'Granville', '50218',
    ],
    [
      'non-corridor-entre-yields',
      'Granville. Collision entre une voiture et un vélo, 3 blessés',
      'L’accident a eu lieu à Paris.',
      'Paris', '75056',
    ],
    [
      'non-place-entre-yields',
      'Granville. Rixe entre Français et Britanniques, 3 blessés',
      'La rixe a eu lieu à Paris.',
      'Paris', '75056',
    ],
    [
      'heading-route-explicit-summary-site-wins',
      'Ostheim. Accident sur la RD83 entre Sélestat et Colmar, des perturbations sur la route',
      'L’accident a eu lieu à Strasbourg.',
      'Strasbourg', '67482',
    ],
    [
      'heading-route-explicit-headline-site-wins',
      'Ostheim. Accident à Strasbourg : trafic interrompu entre Sélestat et Colmar, 3 blessés',
      '',
      'Strasbourg', '67482',
    ],
    [
      'heading-route-trailing-headline-site-wins',
      'Ostheim. Trafic interrompu sur la route entre Sélestat et Colmar après un accident à Strasbourg',
      '',
      'Strasbourg', '67482',
    ],
    [
      'hospitalise-apres-explosion-keeps-paris',
      'Un homme hospitalisé après une explosion d’usine à Paris',
      '',
      'Paris', '75056',
    ],
    [
      'transporte-hopital-apres-agression-keeps-venissieux',
      'Un homme transporté à l’hôpital après une agression à Vénissieux, 1 blessé',
      '',
      'Vénissieux', '69259',
    ],
    [
      'heliporte-hopital-apres-accident-keeps-venissieux',
      'Un motard héliporté à l’hôpital après un accident à Vénissieux, 2 blessés',
      '',
      'Vénissieux', '69259',
    ],
    [
      'opere-apres-fusillade-keeps-venissieux',
      'Opéré après une fusillade à Vénissieux, il témoigne',
      '',
      'Vénissieux', '69259',
    ],
    [
      'juge-dangereux-keeps-venissieux',
      'Un homme jugé dangereux ouvre le feu à Vénissieux',
      '',
      'Vénissieux', '69259',
    ],
    [
      'juge-apres-fusillade-keeps-paris',
      'Un suspect jugé après une fusillade à Paris',
      '',
      'Paris', '75056',
    ],
    [
      'crans-montana-reference-keeps-french-site',
      'Incendie dans un immeuble à Granville après le drame de Crans-Montana',
      '',
      'Granville', '50218',
    ],
    [
      'crans-montana-background-keeps-summary-site',
      'Après l’incendie de Crans-Montana, un bar évacué par précaution',
      'Un bar a été évacué à Paris après un départ de feu.',
      'Paris', '75056',
    ],
    [
      'hospital-active-shooting-keeps-paris',
      'Un homme hospitalisé à Paris ouvre le feu sur les soignants',
      '',
      'Paris', '75056',
    ],
    [
      'court-active-shooting-keeps-paris',
      'Un homme jugé à Paris ouvre le feu au tribunal',
      '',
      'Paris', '75056',
    ],
    [
      'gare-site-deraillement-keeps-granville',
      'Déraillement en gare de Granville : 3 blessés',
      '',
      'Granville', '50218',
    ],
  ]) {
    const loc = await locate(id, title, summary);
    assert.equal(loc.label, expectedLabel, id);
    assert.equal(loc.adminCodes.inseeCode, expectedInsee, id);
  }

  // Negative multi-region scope ("plusieurs régions [sont] épargnées") must keep the summary-derived region.
  for (const [id, title] of [
    ['spared-regions-keeps-bretagne', 'Inondation : plusieurs régions épargnées'],
    ['spared-regions-verb-keeps-bretagne', 'Inondation : plusieurs régions sont épargnées'],
  ]) {
    const sparedRegions = await locate(
      id,
      title,
      'Les inondations touchent uniquement la Bretagne. Des maisons sont inondées.',
    );
    assert.equal(sparedRegions.precision, 'region', id);
    assert.equal(sparedRegions.label, 'Bretagne', id);
  }

  // Non-site mentions (road direction, tollbooth, court venue, timezone, foreign resort, nationwide storm) must not manufacture wrong pins.
  for (const [id, title, summary] of [
    [
      'frejus-not-marseille',
      'Deux personnes gravement blessées dans un accident survenu sur l’A8 du côté de Fréjus, la circulation fortement ralentie',
      'Un poids lourd accidenté du côté de Fréjus en direction de Marseille ralentit la circulation sur l’A8.',
    ],
    [
      'saint-alban-not-toulouse',
      'Au nord de Toulouse, un véhicule en feu sur la bande d’urgence à l’origine de plusieurs kilomètres de bouchons',
      'Un véhicule a pris feu sur la bande d’arrêt d’urgence de l’A62, au niveau de la commune de Saint-Alban, avant la barrière de péage de Toulouse-Nord.',
    ],
    [
      'perpignan-not-paris',
      'Soupçonné d’être lié à une cyberattaque contre l’hôpital de Perpignan, un hacker présumé de 22 ans jugé à Paris',
      '',
    ],
    [
      'cuba-heure-de-paris',
      'Opposant arrêté, réunion d’urgence à l’ONU : la situation à Cuba menacée de nouvelles frappes américaines',
      'Au lendemain du bombardement du port de La Havane, le Conseil de sécurité de l’ONU doit se réunir en urgence à 16 heures, heure de Paris.',
    ],
    [
      'crans-montana-not-isere',
      'Incendie de Crans-Montana : on avait dit plus jamais ça',
      'Les flammes de Crans Montana ont ravivé le drame du Cinq-Sept à Saint-Laurent-du-Pont en Isère.',
    ],
    [
      'crans-montana-testimony-not-isere',
      'Après l’incendie de Crans-Montana, trois blessés témoignent',
      'Les flammes de Crans Montana ont ravivé le drame du Cinq-Sept à Saint-Laurent-du-Pont en Isère.',
    ],
    [
      'nationwide-storm-not-bretagne',
      'Tempête Éric : jusqu’à 120 mm de pluie par endroits dans le Sud-Ouest, 63 départements en vigilance orange',
      'La tempête Éric traverse la France. Les rafales les plus fortes sont attendues entre la Bretagne et le Cotentin.',
    ],
    [
      'gare-de-saint-jean-not-haute-garonne',
      'Trafic ferroviaire interrompu en gare de Saint-Jean après un colis suspect',
      '',
    ],
    [
      'gare-de-lyon-not-lyon',
      'Trafic ferroviaire interrompu en gare de Lyon après un colis suspect',
      '',
    ],
    [
      'gare-departure-not-site',
      'Déraillement : un train parti de la gare de Granville, 3 blessés',
      '',
    ],
    [
      'gare-destination-not-site',
      'Déraillement : un train à destination de la gare de Granville, 3 blessés',
      '',
    ],
  ]) {
    const loc = await locate(id, title, summary);
    assert.equal(loc.precision, 'unknown', id + ' -> ' + loc.label);
  }
});

test('French department and region fallback resolves regional alerts while quarantining foreign reports', async () => {
  const locate = async (id, title, permittedSnippet = '') => {
    const { store } = await produceIncidents(reader([{
      ...report,
      reportId: 'fr-area:' + id,
      canonicalUrl: report.canonicalUrl + '-' + id,
      title,
      permittedSnippet,
      rights: { ...report.rights, snippetAllowed: Boolean(permittedSnippet), maxSnippetChars: 320 },
    }]), now);
    assert.equal(store.incidents.length, 1, title);
    return store.incidents[0].location;
  };

  // Single French department or administrative region resolves to region precision (eligibleForPreciseMapQuery: false).
  for (const [id, title, summary, expectedLabel, expectedAdmin1, expectedAdmin2] of [
    ['alpes-maritimes-vigilance', 'Les Alpes-Maritimes en vigilance orange avalanches et jaune neige-verglas', '', 'Alpes-Maritimes', "Provence-Alpes-Côte d'Azur", 'Alpes-Maritimes'],
    ['alpes-maritimes-lowercase-second', 'Tempête Eric : les Alpes-maritimes placés en vigilance neige-verglas', '', 'Alpes-Maritimes', "Provence-Alpes-Côte d'Azur", 'Alpes-Maritimes'],
    ['alpes-maritimes-space', 'Tempête : les Alpes Maritimes en vigilance orange', '', 'Alpes-Maritimes', "Provence-Alpes-Côte d'Azur", 'Alpes-Maritimes'],
    ['var-vigilance', 'Tempête Éric : le Var placé en vigilance jaune vagues-submersion', '', 'Var', "Provence-Alpes-Côte d'Azur", 'Var'],
    ['var-suspect-fled-spain', 'Un homme tué par balle dans le Var, le suspect en fuite en Espagne', '', 'Var', "Provence-Alpes-Côte d'Azur", 'Var'],
    ['var-and-italy-floods', 'Inondations dans le Var et en Italie : des routes coupées', '', 'Var', "Provence-Alpes-Côte d'Azur", 'Var'],
    ['jura-francais', 'Tempête dans le Jura français : des routes coupées', '', 'Jura', 'Bourgogne-Franche-Comté', 'Jura'],
    ['bas-rhin-heading', 'Bas-Rhin. Tempête Éric : plus de 150 sorties des pompiers et des vents à plus de 100km/h', '', 'Bas-Rhin', 'Grand Est', 'Bas-Rhin'],
    ['haut-rhin-a36', "Haut-Rhin. A36 : un piéton tué par un camion à hauteur de l'aire de la Porte d'Alsace, l'autoroute coupée", '', 'Haut-Rhin', 'Grand Est', 'Haut-Rhin'],
    ['sarthe-outage', 'Tempête Éric. 39 000 foyers privés d’électricité en Sarthe', '', 'Sarthe', 'Pays de la Loire', 'Sarthe'],
    ['oise-explosion', 'Au moins 20 blessés, dont six grièvement, après l’explosion d’un feu de joie pour le Nouvel An dans l’Oise', '', 'Oise', 'Hauts-de-France', 'Oise'],
    ['dordogne-evac', 'DIRECT - Tempête Éric en Dordogne : des habitants évacués en pleine nuit', '', 'Dordogne', 'Nouvelle-Aquitaine', 'Dordogne'],
    ['gironde-evac-not-transfer', 'Tempête Éric : 300 habitants évacués en Gironde', '', 'Gironde', 'Nouvelle-Aquitaine', 'Gironde'],
    ['gironde-summary-foreign-comparison', 'DIRECT - Inondations en Gironde : 300 évacués', 'Un épisode similaire avait frappé l’Espagne en 2024.', 'Gironde', 'Nouvelle-Aquitaine', 'Gironde'],
    ['pyrenees-atlantiques-a64', "30 blessés dont quatre graves dans un double carambolage sur l'A64 dans les Pyrénées-Atlantiques", '', 'Pyrénées-Atlantiques', 'Nouvelle-Aquitaine', 'Pyrénées-Atlantiques'],
    ['maine-et-loire-east', 'Tempête Éric. Annulations et retards de trains : le point dans l’est du Maine-et-Loire', '', 'Maine-et-Loire', 'Pays de la Loire', 'Maine-et-Loire'],
    ['ain-origin-belgique', 'Un homme originaire de Belgique poignardé dans l’Ain', '', 'Ain', 'Auvergne-Rhône-Alpes', 'Ain'],
    ['nouvelle-aquitaine-region', 'Tempête Éric : le trafic ferroviaire perturbé en Nouvelle-Aquitaine', '', 'Nouvelle-Aquitaine', 'Nouvelle-Aquitaine', undefined],
    ['nouvelle-aquitaine-notamment-gironde', 'Inondations en Nouvelle-Aquitaine, notamment en Gironde : des routes coupées', '', 'Nouvelle-Aquitaine', 'Nouvelle-Aquitaine', undefined],
    ['alsace-markstein', "Alsace. Rafales à 177km/h au Markstein, chutes d'arbres et coupures d'électricité : la tempête Éric a soufflé", '', 'Alsace', 'Grand Est', undefined],
    ['nord-department', 'Incendie dans un entrepôt dans le Nord : 20 habitants évacués', '', 'Nord', 'Hauts-de-France', 'Nord'],
    ['nord-department-explicit-with-belgium', 'Tempête dans le département du Nord et en Belgique : des routes coupées', '', 'Nord', 'Hauts-de-France', 'Nord'],
    ['aube-department', 'Tempête Éric : 2 000 foyers sans électricité dans l’Aube', '', 'Aube', 'Grand Est', 'Aube'],
    ['manche-station-passengers', 'Incendie dans une gare dans la Manche : 20 passagers évacués', '', 'Manche', 'Normandie', 'Manche'],
    ['la-reunion-vigilance', 'La Réunion en vigilance orange', '', 'La Réunion', 'La Réunion', 'La Réunion'],
  ]) {
    const loc = await locate(id, title, summary);
    assert.equal(loc.precision, 'region', id);
    assert.equal(loc.countryCode, 'FR', id);
    assert.equal(loc.label, expectedLabel, id);
    assert.equal(loc.eligibleForPreciseMapQuery, false, id);
    assert.equal(loc.adminCodes.admin1, expectedAdmin1, id);
    assert.equal(loc.adminCodes.admin2, expectedAdmin2, id);
    assert.ok(loc.coordinates && loc.uncertaintyRadiusKm >= 20, id);
  }

  // Multi-department alerts resolve to multi_area with FR countryCode.
  for (const [id, title, expectedAreas] of [
    ['landes-gironde-vigilance', 'Tempête Éric : les Landes et la Gironde en vigilance rouge, 65 départements en orange', ['Gironde', 'Landes']],
    ['gironde-landes-fin', 'DIRECT. Tempête Éric : fin de la vigilance rouge en Gironde et dans les Landes, 13 départements toujours en vigilance orange', ['Gironde', 'Landes']],
    ['savoie-haute-savoie', 'La Savoie et la Haute-Savoie placées en vigilance orange neige-verglas, vent et avalanches', ['Haute-Savoie', 'Savoie']],
    ['loire-haute-loire', 'Météo. La tempête Éric balaie la Loire et la Haute-Loire : des rafales à 117 km/h', ['Haute-Loire', 'Loire']],
    ['alpes-maritimes-endash-var', 'Tempête : inondations dans les Alpes–Maritimes et dans le Var', ['Alpes-Maritimes', 'Var']],
    ['alsace-et-moselle', 'Tempête : des milliers de foyers privés d’électricité en Alsace et en Moselle', ['Alsace', 'Moselle']],
  ]) {
    const loc = await locate(id, title);
    assert.equal(loc.precision, 'multi_area', id);
    assert.deepEqual(loc.countryCodes, ['FR'], id);
    assert.equal(loc.eligibleForPreciseMapQuery, false, id);
    assert.deepEqual(loc.areas.map(a => a.name).sort(), expectedAreas, id);
  }

  // Broad >3-area headlines and explicit France scope stay unspecified FR without summary narrowing
  // or secondary foreign mentions hijacking the country code.
  for (const [id, title, summary] of [
    ['four-dept-vigilance', 'Tempête : la Gironde, les Landes, la Dordogne et le Lot en vigilance orange', ''],
    ['four-dept-space-vigilance', 'Tempête : le Var, les Alpes Maritimes, la Gironde et le Lot en vigilance orange', ''],
    ['four-dept-no-summary-narrowing', 'Tempête : inondations en Gironde, dans les Landes, en Dordogne et dans le Lot', 'De nombreux habitants sont évacués en Gironde.'],
    ['france-summary-comparison', 'Incendie en France : 20 habitants évacués', 'Un incendie similaire avait fait dix morts en Espagne en 2024.'],
    ['toute-la-france-summary-belgium', 'Tempête sur toute la France : des routes coupées', 'Des routes sont aussi coupées en Belgique.'],
    ['france-shipment-turkey', 'Incendie dans un entrepôt en France : des véhicules destinés à la Turquie détruits', ''],
    ['france-born-1980-belgium', 'Un homme né en 1980 en Belgique poignardé en France', ''],
    ['france-born-leading-belgium', 'Né en Belgique, un homme poignardé en France', ''],
    ['france-after-belgium-catastrophe', 'Après la catastrophe en Belgique, un bar évacué en France', ''],
  ]) {
    const loc = await locate(id, title, summary);
    assert.equal(loc.precision, 'unknown', id);
    assert.equal(loc.countryCode, 'FR', id);
  }

  // Cross-border medical transfer ("Hospitalisé en Belgique") must not veto a French commune ("Longwy").
  const longwy = await locate(
    'longwy-hospitalised-belgium',
    'Un sapeur-pompier de 29 ans meurt dans l’incendie d’un immeuble à Longwy, son binôme gravement blessé',
    'Le sergent est mort dans un violent incendie à Longwy, en Meurthe-et-Moselle. Hospitalisé en Belgique, son collègue est hors de danger.',
  );
  assert.equal(longwy.precision, 'locality');
  assert.equal(longwy.countryCode, 'FR');
  assert.equal(longwy.label, 'Longwy');
  assert.equal(longwy.adminCodes.inseeCode, '54323');

  // Nationwide multi-region roundups stay unspecified FR rather than collapsing to one summary example.
  const nationalRoundup = await locate(
    'national-regions-roundup',
    'Tempête Éric : 350 000 foyers restent toujours privés d’électricité ce samedi matin, voici les régions les plus touchées',
    'La France comptait encore 350 000 foyers privés d’électricité, surtout en Bourgogne-Franche-Comté.',
  );
  assert.equal(nationalRoundup.precision, 'unknown');
  assert.equal(nationalRoundup.countryCode, 'FR');

  // Lowercase common words, non-department idioms, water bodies, and secondary foreign arrest/shipment
  // mentions must neither resolve to French departments nor quarantine an unlocated French incident abroad.
  for (const [id, title] of [
    ['tunnel-manche', 'Trafic ferroviaire interrompu dans le tunnel sous la Manche après un incident technique'],
    ['bateau-manche', 'Un bateau prend feu dans la Manche : 20 passagers évacués'],
    ['voiture-loire', 'Incendie : une voiture en feu plonge dans la Loire'],
    ['a-l-aube', 'Incendie dans un entrepôt à l’aube : 20 habitants évacués'],
    ['cuba-libre-venue', 'Incendie au Cuba Libre : 20 personnes évacuées'],
    ['suspect-arrested-belgium', 'Incendie dans un immeuble : le suspect a été interpellé en Belgique'],
  ]) {
    const loc = await locate(id, title);
    assert.equal(loc.precision, 'unknown', id);
    assert.equal(loc.countryCode, undefined, id);
  }

  // Foreign world-news reports from FR regional feeds get tagged with their foreign ISO2 code (quarantined from FR).
  for (const [id, title, summary, expectedCountry] of [
    ['turquie-bus', 'Un autocar de touristes chute dans un ravin en Turquie, 23 morts et 25 blessés', '', 'TR'],
    ['inde-cachemire', 'Inde. « Une immense tragédie » : une avalanche meurtrière ravage le Cachemire, des dizaines de morts', '', 'IN'],
    ['cachemire-indien', 'Avalanches dans le Cachemire indien : au moins 43 morts et 26 disparus', '', 'IN'],
    ['californie-storm', 'La Californie passe le jour de l’An sous une puissante tempête, alimentée par El Niño', '', 'US'],
    ['allemagne-storm', 'Allemagne. Tempête Éric : une blessée grave à Freiburg, un train évacué dans le Bade-Wurtemberg', '', 'DE'],
    ['allemagne-regions-roundup', 'Tempête Éric en Allemagne : voici les régions les plus touchées', '', 'DE'],
    ['bade-wurtemberg-space', 'Tempête : routes coupées dans le Bade Wurtemberg', '', 'DE'],
    ['belgique-heading-nord', 'Belgique. Tempête : des routes coupées dans le Nord', '', 'BE'],
    ['belgique-locative-nord', 'En Belgique, tempête dans le Nord : des routes coupées', '', 'BE'],
    ['belgique-summary-2026', 'Inondations meurtrières : des routes coupées', 'En Belgique, les inondations ont fait leurs premières victimes en 2026.', 'BE'],
    ['belgique-toute-la-france-choc', 'Incendie meurtrier en Belgique : 10 morts, toute la France sous le choc', '', 'BE'],
    ['swiss-jura', 'Jura. Tempête : 500 foyers privés d’électricité ce matin', 'Les coupures touchent le canton du Jura en Suisse.', 'CH'],
    ['jura-suisse', 'Tempête dans le Jura suisse : des routes coupées', '', 'CH'],
    ['ardennes-belges', 'Tempête dans les Ardennes belges : des routes coupées', '', 'BE'],
    ['crans-montana-ch', 'Incendie de Crans-Montana : un immeuble évacué, trois blessés', '', 'CH'],
    ['cuba-onu', 'Opposant arrêté, réunion d’urgence à l’ONU : la situation à Cuba menacée de nouvelles frappes américaines', 'Au lendemain du bombardement du port de La Havane, réunion à 16 heures, heure de Paris.', 'CU'],
  ]) {
    const loc = await locate(id, title, summary);
    assert.equal(loc.precision, 'unknown', id);
    assert.equal(loc.countryCode, expectedCountry, id);
  }

  // Distinct incidents that only share a French department (region or regional multi_area) must stay
  // separate, while two distinct outlets describing the same distinctive department event still corroborate.
  const { store: varSeparate } = await produceIncidents(reader([
    {
      ...report,
      reportId: 'fr-var-shooting',
      sourceId: 'Var-Matin',
      canonicalUrl: 'https://www.varmatin.com/var-shooting',
      title: 'Un homme tué par balle dans le Var',
      sourcePublishedAt: now - 30 * 60_000,
      ingestedAt: now - 30 * 60_000,
    },
    {
      ...report,
      reportId: 'fr-var-stabbing',
      sourceId: 'ICI Provence',
      canonicalUrl: 'https://www.francebleu.fr/var-stabbing',
      title: 'Une femme poignardée dans le Var',
      sourcePublishedAt: now - 20 * 60_000,
      ingestedAt: now - 20 * 60_000,
    },
  ], null, [], { sources: ['Var-Matin', 'ICI Provence'] }), now);
  assert.equal(varSeparate.incidents.length, 2, 'distinct attacks in the Var must stay separate');

  const { store: girondeSeparate } = await produceIncidents(reader([
    {
      ...report,
      reportId: 'fr-gironde-warehouse-fire',
      sourceId: 'Sud Ouest',
      canonicalUrl: 'https://www.sudouest.fr/gironde-warehouse',
      title: 'Incendie dans un entrepôt en Gironde : 20 personnes évacuées',
      sourcePublishedAt: now - 30 * 60_000,
      ingestedAt: now - 30 * 60_000,
    },
    {
      ...report,
      reportId: 'fr-gironde-school-fire',
      sourceId: 'ICI Gironde',
      canonicalUrl: 'https://www.francebleu.fr/gironde-school',
      title: 'Incendie dans une école en Gironde : 40 élèves évacués',
      sourcePublishedAt: now - 20 * 60_000,
      ingestedAt: now - 20 * 60_000,
    },
  ], null, [], { sources: ['Sud Ouest', 'ICI Gironde'] }), now);
  assert.equal(girondeSeparate.incidents.length, 2, 'distinct fires in Gironde must stay separate');

  const { store: multiAreaSeparate } = await produceIncidents(reader([
    {
      ...report,
      reportId: 'fr-gl-a63',
      sourceId: 'Sud Ouest',
      canonicalUrl: 'https://www.sudouest.fr/a63-crash',
      title: 'Carambolage sur l’A63 en Gironde et dans les Landes : l’autoroute coupée',
      sourcePublishedAt: now - 30 * 60_000,
      ingestedAt: now - 30 * 60_000,
    },
    {
      ...report,
      reportId: 'fr-gl-a65',
      sourceId: 'ICI Gironde',
      canonicalUrl: 'https://www.francebleu.fr/a65-crash',
      title: 'Carambolage sur l’A65 en Gironde et dans les Landes : l’autoroute coupée',
      sourcePublishedAt: now - 29 * 60_000,
      ingestedAt: now - 29 * 60_000,
    },
  ], null, [], { sources: ['Sud Ouest', 'ICI Gironde'] }), now);
  assert.equal(multiAreaSeparate.incidents.length, 2, 'distinct highway crashes across same multi_area departments stay separate');

  const { store: a64Corroborated } = await produceIncidents(reader([
    {
      ...report,
      reportId: 'fr-pa-a64-1',
      sourceId: 'Sud Ouest',
      canonicalUrl: 'https://www.sudouest.fr/pa-a64',
      title: "Double carambolage sur l'A64 dans les Pyrénées-Atlantiques : l'autoroute coupée",
      sourcePublishedAt: now - 30 * 60_000,
      ingestedAt: now - 30 * 60_000,
    },
    {
      ...report,
      reportId: 'fr-pa-a64-2',
      sourceId: 'ICI Béarn Bigorre',
      canonicalUrl: 'https://www.francebleu.fr/pa-a64',
      title: "Carambolage sur l'A64 dans les Pyrénées-Atlantiques : quatre blessés graves, l'autoroute coupée",
      sourcePublishedAt: now - 20 * 60_000,
      ingestedAt: now - 20 * 60_000,
    },
  ], null, [], { sources: ['Sud Ouest', 'ICI Béarn Bigorre'] }), now);
  assert.equal(a64Corroborated.incidents.length, 1, 'same A64 crash in Pyrénées-Atlantiques corroborates');
  assert.deepEqual(a64Corroborated.incidents[0].sources.map(s => s.source).sort(), ['ICI Béarn Bigorre', 'Sud Ouest']);
  assert.equal(a64Corroborated.incidents[0].corroboration.independentFamilyCount, 2);
});

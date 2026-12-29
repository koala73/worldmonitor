import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  fetchNaturalEvents,
  naturalEventsAfterPublish,
  naturalEventsPublishTransform,
} from '../scripts/seed-natural-events.mjs';
import { __testing__ as health } from '../api/health.js';

const prevRetryDelay = process.env.WM_SEED_RETRY_DELAY_MS;
before(() => { process.env.WM_SEED_RETRY_DELAY_MS = '0'; });
after(() => {
  if (prevRetryDelay === undefined) delete process.env.WM_SEED_RETRY_DELAY_MS;
  else process.env.WM_SEED_RETRY_DELAY_MS = prevRetryDelay;
});

const NOW = Date.parse('2026-09-17T06:00:00Z');
const HOUR = 3_600_000;

test('EONET survives nine-hour freshness with a fixed eighteen-hour expiry independently of GDACS', async () => {
  const first = await run();
  assert.equal(first._sourceSnapshots.eonet.retainedUntil, NOW + 18 * HOUR);
  assert.equal(first._sourceSnapshots['gdacs:FL'].retainedUntil, NOW + 9 * HOUR);
  const retained = await run({ previousSources: first._sourceSnapshots, now: NOW + 10 * HOUR, failures: ['eonet'], types: { EQ: [feature('EQ', 2)] } });
  assert.ok(retained.events.some(event => event.id === 'eonet-volcano'));
  assert.ok(retained.events.some(event => event.id === 'gdacs-EQ-2'));
  assert.equal(retained.fetchedAt, NOW);
  const repeated = await run({ previousSources: retained._sourceSnapshots, now: NOW + 17 * HOUR, failures: ['eonet'] });
  // Failures advance only the failure clock; success, retention and records stay fixed.
  const { consecutiveFailures, firstFailureAt, lastAttemptAt, ...retainedClock } = repeated._sourceSnapshots.eonet;
  const { consecutiveFailures: _c, firstFailureAt: _f, lastAttemptAt: _l, ...originalClock } = first._sourceSnapshots.eonet;
  assert.deepEqual(retainedClock, originalClock);
  assert.deepEqual({ consecutiveFailures, firstFailureAt, lastAttemptAt },
    { consecutiveFailures: 2, firstFailureAt: NOW + 10 * HOUR, lastAttemptAt: NOW + 17 * HOUR });
  const expired = await run({ previousSources: repeated._sourceSnapshots, now: NOW + 18 * HOUR, failures: ['eonet'] });
  assert.equal(expired._sourceSnapshots.eonet, null);
  assert.ok(!expired.events.some(event => event.id === 'eonet-volcano'));
});
const eonet = [{
  id: 'eonet-volcano', title: 'Volcano', categories: [{ id: 'volcanoes' }],
  geometry: [{ type: 'Point', coordinates: [10, 20], date: new Date(NOW).toISOString() }],
  sources: [], closed: null,
}];
const feature = (type, id = 1) => ({
  type: 'Feature', geometry: { type: 'Point', coordinates: [id % 180, 40] },
  properties: { eventtype: type, eventid: id, alertlevel: 'Orange', name: type, fromdate: new Date(NOW).toISOString(), iscurrent: 'false' },
});

async function run({ previousSources, now = NOW, failures = [], eonetBody = { events: eonet }, types = { FL: [feature('FL')] }, requests = [], gdacsEmpty } = {}) {
  return fetchNaturalEvents({
    now, previousSources,
    fetchHkoWarningsFn: async () => ({ warnings: [], dataAvailable: true, sourceDecision: { status: 'used' } }),
    fetchFn: async (input) => {
      const url = new URL(input);
      requests.push(url);
      const type = url.searchParams.get('eventtype') || url.searchParams.get('eventlist');
      const source = url.hostname.includes('eonet') ? 'eonet' : `gdacs:${type}`;
      if (failures.includes(source)) return new Response('', { status: 503 });
      if (url.hostname.includes('eonet')) return Response.json(eonetBody);
      if (url.hostname === 'www.gdacs.org') {
        // The real VO MAP route is unavailable; it must not be treated as empty.
        if (type === 'VO' && url.pathname.endsWith('/MAP')) return new Response('', { status: 404 });
        const empty = !types[type]?.length && gdacsEmpty?.(url);
        if (empty) return empty;
        return Response.json({ type: 'FeatureCollection', features: types[type] || [] });
      }
      if (url.hostname === 'mapservices.weather.noaa.gov') return Response.json({ type: 'FeatureCollection', features: [] });
      throw new Error(`Unexpected request: ${url}`);
    },
  });
}

test('VO uses bounded SEARCH, not the unavailable MAP route', async () => {
  const requests = [];
  const data = await run({ requests, types: { VO: [feature('VO', 1000148)] } });
  assert.ok(data.events.some(event => event.id === 'gdacs-VO-1000148'));
  assert.deepEqual(data._gdacsFailedTypes, []);
  const vo = requests.find(url => url.searchParams.get('eventlist') === 'VO');
  assert.equal(vo.pathname.split('/').at(-1), 'SEARCH');
  assert.equal(vo.searchParams.get('fromDate'), '2026-08-18');
  assert.equal(vo.searchParams.get('toDate'), '2026-09-17');
  assert.equal(vo.searchParams.get('pageSize'), '100');
  assert.equal(requests.filter(url => url.hostname === 'www.gdacs.org').length, 6);
});

// GDACS MAP sends 0.87 MB for TC (impact polygons and tracks) and failed on 103
// of ~336 Railway ticks in the week to 2026-12-14 (#12547). SEARCH returns the
// same current storms as points in about 10 KB. Without `alertlevel` it answers
// Orange and Red only, so a Green-only season reads as a 204 empty window.
test('TC uses bounded SEARCH across every alert level, not the heavy MAP route', async () => {
  const requests = [];
  const storm = feature('TC', 1001353);
  storm.properties.iscurrent = 'true';
  const data = await run({ requests, types: { TC: [storm] } });
  assert.deepEqual(data._gdacsFailedTypes, []);
  assert.ok(data.events.some(event => event.id === 'gdacs-TC-1001353'));
  const tc = requests.find(url => url.searchParams.get('eventlist') === 'TC');
  assert.equal(tc.pathname.split('/').at(-1), 'SEARCH');
  assert.equal(tc.searchParams.get('alertlevel'), 'Green;Orange;Red');
  assert.equal(tc.searchParams.get('fromDate'), '2026-08-18');
  assert.equal(tc.searchParams.get('toDate'), '2026-09-17');
  assert.equal(tc.searchParams.get('pageSize'), '100');
  assert.ok(!requests.some(url => url.pathname.endsWith('/MAP') && url.searchParams.get('eventtype') === 'TC'));
});

test('TC SEARCH keeps only current storms, as MAP did', async () => {
  const current = feature('TC', 1001353);
  current.properties.iscurrent = true;
  const ended = feature('TC', 1001354);
  const data = await run({ types: { TC: [current, ended] } });
  assert.deepEqual(data._gdacsFailedTypes, []);
  assert.deepEqual(data.events.filter(event => event.id.startsWith('gdacs-TC-')).map(event => event.id), ['gdacs-TC-1001353']);
  assert.deepEqual(data._sourceSnapshots['gdacs:TC'].records.map(record => record.properties.eventid), [1001353]);
});

test('TC SEARCH 204 No Content is a verified empty window, not a source failure', async () => {
  const data = await run({ gdacsEmpty: () => new Response(null, { status: 204 }) });
  assert.ok(!data._gdacsFailedTypes.includes('TC'));
  assert.equal(data._sourceSnapshots['gdacs:TC'].fetchedAt, NOW);
});

test('TC SEARCH with missing current state or a full page fails instead of guessing', async () => {
  const unknown = feature('TC', 1001353);
  delete unknown.properties.iscurrent;
  const full = Array.from({ length: 100 }, (_, i) => feature('TC', 1001000 + i));
  for (const storms of [[unknown], full]) {
    const data = await run({ types: { TC: storms } });
    assert.deepEqual(data._gdacsFailedTypes, ['TC']);
  }
});

test('VO SEARCH 204 No Content is a verified empty window, not a source failure', async () => {
  // GDACS SEARCH answers an event-free date range with 204 and no body.
  const data = await run({ gdacsEmpty: url => url.pathname.endsWith('/SEARCH') ? new Response(null, { status: 204 }) : null });
  assert.deepEqual(data._gdacsFailedTypes, []);
  assert.equal(data._sourceSnapshots['gdacs:VO'].fetchedAt, NOW);
  assert.ok(!data.events.some(event => event.id.startsWith('gdacs-VO-')));
});

test('a 204 from a GDACS MAP route stays a source failure', async () => {
  const data = await run({ gdacsEmpty: url => url.pathname.endsWith('/MAP') ? new Response(null, { status: 204 }) : null });
  assert.ok(data._gdacsFailedTypes.includes('EQ'));
  assert.ok(!data._gdacsFailedTypes.includes('VO'));
});

test('VO closure follows SEARCH current state, including during retention and recovery', async () => {
  for (const [iscurrent, closed] of [['false', true], [false, true], ['true', false], [true, false]]) {
    const volcano = feature('VO', 1000148);
    volcano.properties.iscurrent = iscurrent;
    const first = await run({ types: { VO: [volcano] } });
    const second = await run({ previousSources: first._sourceSnapshots, now: NOW + HOUR, failures: ['gdacs:VO'] });
    for (const data of [first, second]) {
      assert.equal(naturalEventsPublishTransform(data).events.find(event => event.id === 'gdacs-VO-1000148').closed, closed);
    }
    volcano.properties.iscurrent = closed ? 'true' : 'false';
    const recovered = await run({ previousSources: second._sourceSnapshots, now: NOW + 2 * HOUR, types: { VO: [volcano] } });
    assert.equal(recovered.events.find(event => event.id === 'gdacs-VO-1000148').closed, !closed);
  }
});

test('VO with missing or malformed current state retains validated coverage instead of claiming activity', async () => {
  const first = await run({ types: { VO: [feature('VO', 1000148)] } });
  for (const iscurrent of [undefined, null, '', 'unknown', 0]) {
    const volcano = feature('VO', 1000148);
    volcano.properties.iscurrent = iscurrent;
    const data = await run({ previousSources: first._sourceSnapshots, now: NOW + HOUR, types: { VO: [volcano] } });
    assert.deepEqual(data._gdacsFailedTypes, ['VO']);
    assert.equal(data._sourceSnapshots['gdacs:VO'].fetchedAt, NOW);
    assert.equal(data.events.find(event => event.id === 'gdacs-VO-1000148').closed, true);
  }
});

test('source failure preserves pre-merge data while healthy companions update, without resetting clocks', async () => {
  const first = await run();
  const second = await run({ previousSources: first._sourceSnapshots, now: NOW + HOUR, failures: ['eonet', 'gdacs:FL'], types: { EQ: [feature('EQ', 2)] } });
  assert.deepEqual(second.events.map(event => event.id).sort(), ['eonet-volcano', 'gdacs-EQ-2', 'gdacs-FL-1']);
  assert.equal(second.fetchedAt, NOW);
  for (const source of ['eonet', 'gdacs:FL']) {
    assert.equal(second._sourceSnapshots[source].fetchedAt, NOW);
    assert.equal(second._sourceSnapshots[source].retainedUntil, NOW + (source === 'eonet' ? 18 : 9) * HOUR);
    const health = naturalEventsAfterPublish(second).freshnessMetaPatch.sourceHealth[source];
    assert.equal(health.status, 'retained');
    assert.equal(health.lastSuccessAt, NOW);
    assert.equal(health.lastAttemptAt, NOW + HOUR);
  }
  assert.deepEqual(naturalEventsAfterPublish(second).freshnessMetaPatch.failedSources, ['gdacs:FL', 'eonet']);
  const third = await run({ previousSources: second._sourceSnapshots, now: NOW + 8 * HOUR, failures: ['eonet', 'gdacs:FL'] });
  assert.equal(third._sourceSnapshots.eonet.retainedUntil, NOW + 18 * HOUR);
  assert.equal(naturalEventsPublishTransform(third)._sourceSnapshots, undefined);
});

test('a valid empty response clears retained records and restores source health', async () => {
  const first = await run();
  const second = await run({ previousSources: first._sourceSnapshots, now: NOW + HOUR, eonetBody: { events: [] }, types: {} });
  assert.deepEqual(second.events, []);
  assert.equal(second._sourceSnapshots.eonet.fetchedAt, NOW + HOUR);
  assert.equal(naturalEventsAfterPublish(second).freshnessMetaPatch.sourceState, 'ok');
});

test('validated empty source observations are retained, but never renewed by failures', async () => {
  const first = await run({ eonetBody: { events: [] }, types: {} });
  const second = await run({ previousSources: first._sourceSnapshots, now: NOW + HOUR, failures: ['eonet', 'gdacs:VO'], types: {} });
  assert.deepEqual(second.events, []);
  assert.equal(second.fetchedAt, NOW);
  assert.equal(naturalEventsAfterPublish(second).freshnessMetaPatch.sourceHealth.eonet.status, 'retained');
  await assert.rejects(run({ previousSources: second._sourceSnapshots, now: NOW + 9 * HOUR, failures: ['eonet', 'gdacs:VO'], types: {} }), /cannot prove complete empty coverage/);
});

test('expired, future or malformed source snapshots cannot be reused', async () => {
  const first = await run();
  const variants = [
    [first._sourceSnapshots, NOW + 18 * HOUR],
    [{ ...first._sourceSnapshots, eonet: { ...first._sourceSnapshots?.eonet, fetchedAt: NOW + HOUR } }, NOW],
    [{ ...first._sourceSnapshots, eonet: { ...first._sourceSnapshots?.eonet, records: [{}] } }, NOW],
  ];
  for (const [previousSources, now] of variants) {
    const data = await run({ previousSources, now, failures: ['eonet'], types: { EQ: [feature('EQ', 2)] } });
    assert.equal(data.events.some(event => event.id === 'eonet-volcano'), false);
    assert.equal(naturalEventsAfterPublish(data).freshnessMetaPatch.sourceHealth.eonet.status, 'unavailable');
  }
});

test('malformed success and full VO search pages retain coverage instead of accepting false success', async () => {
  const first = await run({ types: { VO: [feature('VO', 3)] } });
  const second = await run({
    previousSources: first._sourceSnapshots, now: NOW + HOUR,
    eonetBody: { events: [{ ...eonet[0], geometry: [{ type: 'Point', coordinates: [null, 20], date: 'invalid' }] }] },
    types: { VO: Array.from({ length: 100 }, (_, id) => feature('VO', id)) },
  });
  assert.deepEqual(second.events.map(event => event.id).sort(), ['eonet-volcano', 'gdacs-VO-3']);
  assert.equal(naturalEventsAfterPublish(second).freshnessMetaPatch.sourceHealth.eonet.status, 'retained');
  assert.deepEqual(second._gdacsFailedTypes, ['VO']);
});

test('an EONET event with missing geometry cannot replace last-good data as a valid empty source', async () => {
  const first = await run();
  const second = await run({ previousSources: first._sourceSnapshots, now: NOW + HOUR, eonetBody: { events: [{ ...eonet[0], geometry: [] }] } });
  assert.ok(second.events.some(event => event.id === 'eonet-volcano'));
  assert.equal(naturalEventsAfterPublish(second).freshnessMetaPatch.sourceHealth.eonet.status, 'retained');
});

test('GDACS impact polygons and tracks do not invalidate Point coverage or enter retained snapshots', async () => {
  // DR still comes from MAP, which mixes these shapes in with the points.
  const point = feature('DR');
  const data = await run({ types: { DR: [point,
    { ...point, geometry: { type: 'Polygon', coordinates: [[[1, 2], [2, 3], [1, 2]]] } },
    { ...point, geometry: { type: 'MultiPolygon', coordinates: [] } },
    { ...point, geometry: { type: 'LineString', coordinates: [[1, 2], [2, 3]] } },
  ] } });
  assert.deepEqual(data._gdacsFailedTypes, []);
  assert.deepEqual(data._sourceSnapshots['gdacs:DR'].records, [point]);
});

test('retention uses source records hidden by the previous aggregate deduplication', async () => {
  const duplicate = { ...eonet[0], categories: [{ id: 'floods' }], geometry: [{ type: 'Point', coordinates: [1, 40], date: new Date(NOW).toISOString() }] };
  const first = await run({ eonetBody: { events: [duplicate] } });
  assert.deepEqual(first.events.map(event => event.id), ['gdacs-FL-1']);
  const second = await run({ previousSources: first._sourceSnapshots, now: NOW + HOUR, failures: ['eonet'], types: {} });
  assert.deepEqual(second.events.map(event => event.id), ['eonet-volcano']);
});

test('all GDACS type requests can fail without discarding valid uncapped last-good sources', async () => {
  const types = { EQ: Array.from({ length: 101 }, (_, id) => feature('EQ', id)) };
  const first = await run({ types });
  assert.equal(first._sourceSnapshots['gdacs:EQ'].records.length, 101);
  const failures = ['EQ', 'FL', 'TC', 'VO', 'WF', 'DR'].map(type => `gdacs:${type}`);
  const second = await run({ previousSources: first._sourceSnapshots, now: NOW + HOUR, failures });
  assert.equal(second.events.filter(event => event.sourceName === 'GDACS').length, 100);
  assert.equal(second._sourceSnapshots['gdacs:EQ'].records.length, 101);
  assert.equal(naturalEventsAfterPublish(second).freshnessMetaPatch.failedSources.length, 6);
});

test('failure logs report fixed retention clocks without changing published health', async (t) => {
  const first = await run();
  const retained = await run({ previousSources: first._sourceSnapshots, now: NOW + HOUR, failures: ['eonet'] });
  const expired = await run({ previousSources: first._sourceSnapshots, now: NOW + 18 * HOUR, failures: ['eonet'] });
  const warnings = [];
  t.mock.method(console, 'warn', message => warnings.push(message));
  const before = structuredClone(retained);
  const result = naturalEventsAfterPublish(retained);
  const prefix = '[natural-events] failed source health=';
  const logged = JSON.parse(warnings.find(message => message.startsWith(prefix)).slice(prefix.length));
  assert.deepEqual(Object.keys(logged), ['eonet']);
  assert.deepEqual(logged.eonet, { ...result.freshnessMetaPatch.sourceHealth.eonet, remainingRetentionMs: 17 * HOUR });
  assert.deepEqual(retained, before);
  assert.equal('remainingRetentionMs' in result.freshnessMetaPatch.sourceHealth.eonet, false);
  warnings.length = 0;
  naturalEventsAfterPublish(expired);
  const unavailable = JSON.parse(warnings.find(message => message.startsWith(prefix)).slice(prefix.length));
  assert.equal(unavailable.eonet.status, 'unavailable');
  assert.equal(unavailable.eonet.lastSuccessAt, null);
  assert.equal(unavailable.eonet.remainingRetentionMs, null);
  warnings.length = 0;
  naturalEventsAfterPublish(first);
  assert.deepEqual(warnings, []);
});

test('publication receipts preserve successful, retained and expired source clocks without event payloads', async () => {
  const first = await run();
  const retained = await run({ previousSources: first._sourceSnapshots, now: NOW + HOUR, failures: ['gdacs:FL'] });
  const expired = await run({ previousSources: first._sourceSnapshots, now: NOW + 9 * HOUR, failures: ['gdacs:FL'] });
  const logs = [];
  const original = console.info;
  console.info = line => logs.push(JSON.parse(line));
  try {
    for (const data of [first, retained, expired]) {
      const result = naturalEventsAfterPublish(data, { runId: 'fixture-run', canonicalKey: 'natural:events:v1', recordCount: data.events.length });
      const receipt = logs.at(-1);
      assert.equal(receipt.event, 'natural_source_receipt');
      assert.equal(receipt.runId, 'fixture-run');
      assert.equal(receipt.recordCount, data.events.length);
      assert.equal(receipt.sourceFetchedAt, data.fetchedAt);
      assert.deepEqual(receipt.sourceHealth, result.freshnessMetaPatch.sourceHealth);
      assert.deepEqual(receipt.failedSources, result.freshnessMetaPatch.failedSources);
      assert.equal(receipt.sourceState, result.freshnessMetaPatch.sourceState);
      assert.doesNotMatch(JSON.stringify(receipt), /eonet-volcano|coordinates|sourceUrl/);
    }
    assert.equal(logs.length, 3);
    assert.equal(logs[1].sourceHealth['gdacs:FL'].retainedUntil, NOW + 9 * HOUR);
    assert.equal(logs[2].sourceHealth['gdacs:FL'].status, 'unavailable');
    assert.equal(logs[2].sourceHealth['gdacs:FL'].lastSuccessAt, null);
  } finally { console.info = original; }
});

test('publication receipts identify the publisher and deployment with bounded identity fields', async () => {
  const names = ['RAILWAY_SERVICE_NAME', 'RAILWAY_DEPLOYMENT_ID', 'RAILWAY_GIT_COMMIT_SHA'];
  const previous = names.map(name => process.env[name]);
  const original = console.info;
  let receipt;
  console.info = line => { receipt = JSON.parse(line); };
  try {
    process.env.RAILWAY_SERVICE_NAME = 'seed-bundle-climate';
    process.env.RAILWAY_DEPLOYMENT_ID = 'deployment-123';
    process.env.RAILWAY_GIT_COMMIT_SHA = 'a'.repeat(40);
    const data = await run();
    naturalEventsAfterPublish(data, { runId: 'run-123', canonicalKey: 'natural:events:v1', recordCount: data.events.length });
    assert.equal(receipt.publisher, 'seed-bundle-climate');
    assert.equal(receipt.deploymentId, 'deployment-123');
    assert.equal(receipt.revision, 'a'.repeat(40));
    assert.ok(JSON.stringify(receipt).length < 4096);
    process.env.RAILWAY_SERVICE_NAME = 'private\nvalue';
    process.env.RAILWAY_DEPLOYMENT_ID = 'x'.repeat(129);
    delete process.env.RAILWAY_GIT_COMMIT_SHA;
    naturalEventsAfterPublish(data, { runId: 'run-456', recordCount: data.events.length });
    assert.equal(receipt.publisher, null);
    assert.equal(receipt.deploymentId, null);
    assert.equal(receipt.revision, null);
  } finally {
    console.info = original;
    names.forEach((name, i) => { if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i]; });
  }
});

// Sentry WORLDMONITOR-1AG: transient GDACS or EONET misses and single
// deploy-killed runs opened health incidents while validated records were still
// retained (9h / 18h). Health holds retained misses as pending until 4
// consecutive misses, 6h of remaining retention, or the bounded pending window.
function classify(data, now, metaOverride = {}) {
  const key = health.BOOTSTRAP_KEYS.naturalEvents;
  const patch = naturalEventsAfterPublish(data).freshnessMetaPatch;
  const meta = {
    fetchedAt: patch.lastSourceAttemptAt ?? data.fetchedAt,
    recordCount: data.events.length,
    ...patch,
    ...metaOverride,
  };
  return health.classifyKey('naturalEvents', key, { allowOnDemand: false }, {
    keyStrens: new Map([[key, 1000]]), keyErrors: new Map(), keyMetaErrors: new Map(),
    keyMetaValues: new Map([[health.SEED_META.naturalEvents.key, JSON.stringify(meta)]]), now,
  });
}
const isIncident = (entry, now) => health.collectFailureLogProblems({ naturalEvents: entry }, now).problemKeys.length > 0;
const failureClock = ({ fetchedAt, consecutiveFailures, firstFailureAt, lastAttemptAt }) => ({ fetchedAt, consecutiveFailures, firstFailureAt, lastAttemptAt });

test('retained sources count consecutive failures from the first miss and reset on success', async () => {
  const first = await run();
  assert.equal(first._sourceSnapshots['gdacs:FL'].consecutiveFailures, 0);
  assert.equal(first._sourceSnapshots['gdacs:FL'].firstFailureAt, null);
  const second = await run({ previousSources: first._sourceSnapshots, now: NOW + HOUR, failures: ['gdacs:FL'] });
  assert.deepEqual(failureClock(second._sourceSnapshots['gdacs:FL']),
    { fetchedAt: NOW, consecutiveFailures: 1, firstFailureAt: NOW + HOUR, lastAttemptAt: NOW + HOUR });
  const third = await run({ previousSources: second._sourceSnapshots, now: NOW + 2 * HOUR, failures: ['gdacs:FL'] });
  assert.deepEqual(failureClock(third._sourceSnapshots['gdacs:FL']),
    { fetchedAt: NOW, consecutiveFailures: 2, firstFailureAt: NOW + HOUR, lastAttemptAt: NOW + 2 * HOUR });
  const patch = naturalEventsAfterPublish(third).freshnessMetaPatch;
  assert.equal(patch.sourceHealth['gdacs:FL'].consecutiveFailures, 2);
  assert.equal(patch.sourceHealth['gdacs:FL'].firstFailureAt, NOW + HOUR);
  assert.equal(patch.lastSourceAttemptAt, NOW + 2 * HOUR);
  const recovered = await run({ previousSources: third._sourceSnapshots, now: NOW + 3 * HOUR });
  assert.equal(recovered._sourceSnapshots['gdacs:FL'].consecutiveFailures, 0);
  assert.equal(recovered._sourceSnapshots['gdacs:FL'].firstFailureAt, null);
});

test('retained GDACS or EONET misses stay pending through 3 runs and alarm SEED_ERROR on the 4th', async () => {
  const RUN = 30 * 60_000;
  for (const source of ['gdacs:FL', 'eonet']) {
    let prev = (await run())._sourceSnapshots;
    for (let miss = 1; miss <= 3; miss++) {
      const at = NOW + miss * RUN;
      const data = await run({ previousSources: prev, now: at, failures: [source] });
      const pending = classify(data, at);
      assert.equal(typeof pending.sourceFailurePendingUntil, 'string', `${source} miss ${miss}`);
      assert.equal(health.healthStatusBucket(pending, at), 'ok', `${source} miss ${miss}`);
      assert.equal(isIncident(pending, at), false, `${source} miss ${miss}`);
      prev = data._sourceSnapshots;
    }
    const fourthAt = NOW + 4 * RUN;
    const fourth = await run({ previousSources: prev, now: fourthAt, failures: [source] });
    const alarm = classify(fourth, fourthAt);
    assert.equal(alarm.status, 'SEED_ERROR', source);
    assert.equal(alarm.sourceFailurePendingUntil, undefined, source);
    assert.equal(isIncident(alarm, fourthAt), true, source);
  }
});

test('a retained source alarms SEED_ERROR once remaining retention drops to 6h or below', async () => {
  const MIN = 60_000;
  const first = await run();

  const gdacsMiss = await run({ previousSources: first._sourceSnapshots, now: NOW + 2 * HOUR, failures: ['gdacs:FL'] });
  const aboveFloor = NOW + 3 * HOUR - MIN;
  const pendingGdacs = classify(gdacsMiss, aboveFloor);
  assert.equal(typeof pendingGdacs.sourceFailurePendingUntil, 'string');
  assert.equal(isIncident(pendingGdacs, aboveFloor), false);

  for (const at of [NOW + 3 * HOUR, NOW + 3 * HOUR + MIN]) {
    const alarm = classify(gdacsMiss, at, { fetchedAt: at });
    assert.equal(alarm.status, 'SEED_ERROR');
    assert.equal(alarm.sourceFailurePendingUntil, undefined);
    assert.equal(isIncident(alarm, at), true);
  }

  const eonetMiss = await run({ previousSources: first._sourceSnapshots, now: NOW + 11 * HOUR + 30 * MIN, failures: ['eonet'] });
  assert.equal(isIncident(classify(eonetMiss, NOW + 11 * HOUR + 30 * MIN), NOW + 11 * HOUR + 30 * MIN), false);
  const eonetAtFloor = classify(eonetMiss, NOW + 12 * HOUR, { fetchedAt: NOW + 12 * HOUR });
  assert.equal(eonetAtFloor.status, 'SEED_ERROR');
  assert.equal(eonetAtFloor.sourceFailurePendingUntil, undefined);
  assert.equal(isIncident(eonetAtFloor, NOW + 12 * HOUR), true);
});

test('retained misses stay pending across one deploy-killed run and alarm if the producer stops', async () => {
  const RUN = 30 * 60_000;
  const MIN = 60_000;
  const first = await run();

  const miss1At = NOW + RUN;
  const miss1 = await run({ previousSources: first._sourceSnapshots, now: miss1At, failures: ['gdacs:FL'] });
  const afterKilledRun = miss1At + 2 * RUN + 4 * MIN;
  const waiting1 = classify(miss1, afterKilledRun);
  assert.equal(typeof waiting1.sourceFailurePendingUntil, 'string');
  assert.equal(isIncident(waiting1, afterKilledRun), false);

  const miss2 = await run({ previousSources: miss1._sourceSnapshots, now: NOW + 2 * RUN, failures: ['gdacs:FL'] });
  const miss3At = NOW + 3 * RUN;
  const miss3 = await run({ previousSources: miss2._sourceSnapshots, now: miss3At, failures: ['gdacs:FL'] });
  const afterThirdAndKilled = miss3At + 2 * RUN + 4 * MIN;
  const waiting3 = classify(miss3, afterThirdAndKilled);
  assert.equal(typeof waiting3.sourceFailurePendingUntil, 'string');
  assert.equal(isIncident(waiting3, afterThirdAndKilled), false);

  const staleAt = miss1At + 121 * MIN;
  assert.equal(isIncident(classify(miss1, staleAt), staleAt), true);

  const windowClosedAt = miss1At + 150 * MIN;
  const closed = classify(miss1, windowClosedAt, { fetchedAt: windowClosedAt });
  assert.equal(closed.status, 'SEED_ERROR');
  assert.equal(closed.sourceFailurePendingUntil, undefined);
  assert.equal(isIncident(closed, windowClosedAt), true);
});

test('a failed source with no retained records alarms on the first miss', async () => {
  const data = await run({ failures: ['gdacs:FL'], types: { EQ: [feature('EQ', 2)] } });
  const entry = classify(data, NOW);
  assert.equal(entry.sourceFailurePendingUntil, undefined);
  assert.equal(isIncident(entry, NOW), true);
});

test('a single recorded miss alarms once the bounded pending window has closed', async () => {
  const first = await run();
  const second = await run({ previousSources: first._sourceSnapshots, now: NOW + HOUR, failures: ['gdacs:FL'] });
  const late = classify(second, NOW + 5 * HOUR);
  assert.equal(late.sourceFailurePendingUntil, undefined);
  assert.equal(isIncident(late, NOW + 5 * HOUR), true);
});

test('multi-geometry EONET events carry earliest geometry date as startedAt and keep latest date for display', async () => {
  const day1 = NOW - 3 * 24 * HOUR;
  const day2 = NOW - 2 * 24 * HOUR;
  const day4 = NOW - HOUR;
  const multiGeoFire = {
    id: 'EONET_MULTI_FIRE',
    title: 'Multi-day Wildfire',
    categories: [{ id: 'wildfires', title: 'Wildfires' }],
    geometry: [
      { type: 'Point', coordinates: [-120.1, 38.1], date: new Date(day1).toISOString() },
      { type: 'Point', coordinates: [-120.2, 38.2], date: new Date(day2).toISOString() },
      { type: 'Point', coordinates: [-120.3, 38.3], date: new Date(day4).toISOString() },
    ],
    sources: [{ id: 'IRWIN', url: 'https://example.com/fire' }],
    closed: null,
  };
  const data = await run({ eonetBody: { events: [multiGeoFire] } });
  const fire = data.events.find((event) => event.id === 'EONET_MULTI_FIRE');
  assert.ok(fire);
  assert.equal(fire.date, day4);
  assert.equal(fire.startedAt, day1);
});

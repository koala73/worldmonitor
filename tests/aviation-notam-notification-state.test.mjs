// #12806 — NOTAM/aviation closure alerts must not be marked as already sent
// when the queue write fails, or when they sit past the per-run cap of 3.
//
// publishNotificationEvent used to return false for both a dedup hit and a
// failed push, so saving prev-state from that boolean either retried already-
// queued closures after the 6h dedup key expired, or dropped failed ones.
import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';

process.env.UPSTASH_REDIS_REST_URL ??= 'https://seed-test.invalid';
process.env.UPSTASH_REDIS_REST_TOKEN ??= 'fixture-token';

const {
  AVIATION_NOTIFY_SOURCES,
  AVIATION_PREV_ALERTED_KEY,
  NOTAM_PREV_CLOSED_KEY,
  dispatchAviationNotifications,
  dispatchNotamNotifications,
  publishNotificationEvent,
} = await import('../scripts/seed-aviation.mjs');

const NOTAM_EVENT = {
  eventType: 'notam_closure',
  payload: {
    title: 'NOTAM: KJFK — AD CLSD',
    source: 'ICAO NOTAM',
    coalesceKey: 'notam:closure:KJFK',
  },
  severity: 'high',
  variant: undefined,
  dedupTtl: 21_600,
};

function readJson(values, key) {
  const raw = values.get(key);
  return raw == null ? null : JSON.parse(raw);
}

function installRedis({ seed = {}, failLpush = () => false } = {}) {
  const values = new Map(Object.entries(seed));
  const pushes = [];
  mock.method(globalThis, 'fetch', async (_url, options = {}) => {
    const command = JSON.parse(options.body);
    const [verb, key, value, ...args] = command;
    if (verb === 'GET') return Response.json({ result: values.get(key) ?? null });
    if (verb === 'SET') {
      if (args.includes('NX') && values.has(key)) return Response.json({ result: null });
      values.set(key, value);
      return Response.json({ result: 'OK' });
    }
    if (verb === 'LPUSH') {
      const parsed = JSON.parse(value);
      if (failLpush(parsed)) return Response.json({ result: 0 });
      pushes.push(parsed);
      return Response.json({ result: 1 });
    }
    if (verb === 'DEL') {
      const had = values.delete(key);
      return Response.json({ result: had ? 1 : 0 });
    }
    throw new Error(`unexpected Redis command ${verb}`);
  });
  return { values, pushes };
}

function severeAlert(iata) {
  return {
    iata,
    city: iata,
    country: 'USA',
    reason: 'Severe delays',
    severity: 'FLIGHT_DELAY_SEVERITY_SEVERE',
    lat: 40.6413,
    lon: -73.7781,
  };
}

afterEach(() => {
  mock.restoreAll();
});

describe('publishNotificationEvent — queued vs deduped vs failed', () => {
  it('reports a successful queue write as enqueued, not a dedup hit', async () => {
    installRedis();
    const outcome = await publishNotificationEvent(NOTAM_EVENT);
    assert.equal(outcome.enqueued, true);
    assert.equal(outcome.dedupHit, false);
  });

  it('reports an existing dedup key as already queued, not as a failed push', async () => {
    const redis = installRedis();
    const first = await publishNotificationEvent(NOTAM_EVENT);
    assert.equal(first.enqueued, true);
    const second = await publishNotificationEvent(NOTAM_EVENT);
    assert.equal(second.enqueued, false);
    assert.equal(second.dedupHit, true);
    assert.equal(redis.pushes.length, 1);
  });

  it('reports an LPUSH failure as failed, not as already queued', async () => {
    const redis = installRedis({ failLpush: () => true });
    const outcome = await publishNotificationEvent(NOTAM_EVENT);
    assert.equal(outcome.enqueued, false);
    assert.equal(outcome.dedupHit, false);
    assert.equal(redis.pushes.length, 0);
  });
});

describe('dispatchNotamNotifications — prev-state after publish', () => {
  const reasons = {
    KJFK: 'AD CLSD',
    KLAX: 'AD CLSD',
    KORD: 'AD CLSD',
    KATL: 'AD CLSD',
  };

  it('retries a failed queue write on the next run', async () => {
    const redis = installRedis({ failLpush: () => true });
    await dispatchNotamNotifications(['KJFK'], { KJFK: 'AD CLSD' });
    assert.equal(redis.pushes.length, 0);
    assert.equal(
      (readJson(redis.values, NOTAM_PREV_CLOSED_KEY) ?? []).includes('KJFK'),
      false,
      'a failed push must not be saved as already alerted',
    );

    mock.restoreAll();
    const retry = installRedis({ seed: Object.fromEntries(redis.values) });
    await dispatchNotamNotifications(['KJFK'], { KJFK: 'AD CLSD' });
    assert.equal(retry.pushes.length, 1, 'the next run must retry the failed closure');
    assert.equal(retry.pushes[0].payload.coalesceKey, 'notam:closure:KJFK');
    assert.ok(readJson(retry.values, NOTAM_PREV_CLOSED_KEY).includes('KJFK'));
  });

  it('keeps a deduped closure marked as alerted while leaving a failed push unalerted', async () => {
    const planted = installRedis();
    const queued = await publishNotificationEvent({
      ...NOTAM_EVENT,
      payload: { ...NOTAM_EVENT.payload, title: 'NOTAM: KLAX — AD CLSD', coalesceKey: 'notam:closure:KLAX' },
    });
    assert.equal(queued.enqueued, true);
    planted.pushes.length = 0;
    mock.restoreAll();

    const redis = installRedis({
      seed: Object.fromEntries(planted.values),
      failLpush: (msg) => msg.payload?.coalesceKey === 'notam:closure:KJFK',
    });
    await dispatchNotamNotifications(['KJFK', 'KLAX'], reasons);
    const saved = readJson(redis.values, NOTAM_PREV_CLOSED_KEY) ?? [];
    assert.ok(saved.includes('KLAX'), 'already-queued closures stay marked so they do not re-alert after dedup expiry');
    assert.equal(saved.includes('KJFK'), false, 'failed pushes stay out of the set so the next run retries them');
    assert.equal(redis.pushes.length, 0);
  });

  it('does not mark closures past the per-run cap of 3 as already alerted', async () => {
    const icaos = ['KJFK', 'KLAX', 'KORD', 'KATL'];
    const redis = installRedis();
    await dispatchNotamNotifications(icaos, reasons);
    assert.equal(redis.pushes.length, 3);
    const firstSaved = readJson(redis.values, NOTAM_PREV_CLOSED_KEY);
    assert.deepEqual(firstSaved, ['KJFK', 'KLAX', 'KORD']);
    assert.equal(firstSaved.includes('KATL'), false);

    mock.restoreAll();
    const retry = installRedis({ seed: Object.fromEntries(redis.values) });
    await dispatchNotamNotifications(icaos, reasons);
    assert.equal(retry.pushes.length, 1, 'the overflow closure must alert on the next run');
    assert.equal(retry.pushes[0].payload.coalesceKey, 'notam:closure:KATL');
    assert.deepEqual(readJson(retry.values, NOTAM_PREV_CLOSED_KEY).sort(), icaos.slice().sort());
  });
});

describe('dispatchAviationNotifications — same cap + outcome save', () => {
  it('does not mark disruptions past the per-run cap of 3 as already alerted', async () => {
    const alerts = ['JFK', 'LAX', 'ORD', 'ATL'].map(severeAlert);
    const redis = installRedis();
    await dispatchAviationNotifications(alerts, AVIATION_NOTIFY_SOURCES.intl);
    assert.equal(redis.pushes.length, 3);
    const firstSaved = readJson(redis.values, AVIATION_PREV_ALERTED_KEY);
    assert.equal(firstSaved.length, 3);
    assert.equal(firstSaved.some((key) => key.startsWith('ATL:')), false);

    mock.restoreAll();
    const retry = installRedis({ seed: Object.fromEntries(redis.values) });
    await dispatchAviationNotifications(alerts, AVIATION_NOTIFY_SOURCES.intl);
    assert.equal(retry.pushes.length, 1, 'the overflow disruption must alert on the next run');
    assert.match(retry.pushes[0].payload.coalesceKey, /^aviation:closure:ATL:/);
    assert.equal(readJson(retry.values, AVIATION_PREV_ALERTED_KEY).length, 4);
  });

  it('keeps a deduped disruption marked as alerted while retrying a failed push', async () => {
    const planted = installRedis();
    const jfk = severeAlert('JFK');
    const queued = await publishNotificationEvent({
      eventType: 'aviation_closure',
      payload: {
        title: 'JFK: Severe delays',
        source: 'AviationStack',
        coalesceKey: 'aviation:closure:JFK:critical',
      },
      severity: 'critical',
      variant: undefined,
      dedupTtl: 14_400,
    });
    assert.equal(queued.enqueued, true);
    planted.pushes.length = 0;
    mock.restoreAll();

    const redis = installRedis({
      seed: Object.fromEntries(planted.values),
      failLpush: (msg) => msg.payload?.coalesceKey === 'aviation:closure:LAX:critical',
    });
    await dispatchAviationNotifications([jfk, severeAlert('LAX')], AVIATION_NOTIFY_SOURCES.intl);
    const saved = readJson(redis.values, AVIATION_PREV_ALERTED_KEY) ?? [];
    assert.ok(saved.includes('JFK:critical'), 'already-queued disruptions stay marked as alerted');
    assert.equal(saved.includes('LAX:critical'), false, 'failed pushes stay out of the set');
  });
});

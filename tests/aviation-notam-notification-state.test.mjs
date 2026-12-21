// #12806 — NOTAM/aviation closure alerts must not be marked as already sent
// when the queue write fails, or when they sit past the per-run cap of 3, and a
// closure that did alert must not alert again once its dedup key expires.
import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';

import notificationDedup from '../scripts/shared/notification-dedup.cjs';

process.env.UPSTASH_REDIS_REST_URL = 'https://seed-test.invalid';
process.env.UPSTASH_REDIS_REST_TOKEN = 'fixture-token';
delete process.env.RELAY_NOTIFICATIONS_ENABLED;

const {
  AVIATION_NOTIFY_SOURCES,
  AVIATION_PREV_ALERTED_KEY,
  NOTAM_PREV_CLOSED_KEY,
  afterPublishIntl,
  dispatchAviationNotifications,
  dispatchNotamNotifications,
} = await import('../scripts/seed-aviation.mjs');

const QUEUE = 'wm:events:queue';

// A Redis that outlives several seeder runs. Assign a hook to break one command:
// `fail` drops the request before it runs, `loseReply` runs it and drops the
// answer (`answer500` replaces it with HTTP 500), `refuse` answers HTTP 500, as an older redis-rest image does to a script
// it does not know.
function installRedis() {
  const redis = { values: new Map(), queue: [], commands: [], fail: () => false, loseReply: () => false, answer500: () => false, refuse: () => false };
  const push = (key, message) => {
    assert.equal(key, QUEUE);
    redis.queue.push(JSON.parse(message));
    return redis.queue.length;
  };
  const run = ([verb, key, ...args]) => {
    if (verb === 'GET') return redis.values.get(key) ?? null;
    if (verb === 'SET') {
      if (args.includes('NX') && redis.values.has(key)) return null;
      redis.values.set(key, args[0]);
      return 'OK';
    }
    if (verb === 'DEL') return redis.values.delete(key) ? 1 : 0;
    if (verb === 'LPUSH') return push(key, args[0]);
    if (verb === 'EVAL') {
      assert.equal(key, notificationDedup.CLAIM_AND_PUSH_NOTIFICATION_SCRIPT);
      const [, dedupKey, queueKey, message, , token] = args;
      const held = redis.values.get(dedupKey);
      if (held === token) return 'OK';
      if (held) return 'DUP';
      push(queueKey, message);
      redis.values.set(dedupKey, token);
      return 'OK';
    }
    throw new Error(`unexpected Redis command ${verb}`);
  };
  mock.method(globalThis, 'fetch', async (_url, options = {}) => {
    const command = JSON.parse(options.body);
    redis.commands.push(command);
    if (redis.fail(command)) throw new Error('fixture: connection refused');
    if (redis.refuse(command)) return Response.json({ error: 'Command not allowed: EVAL (script not in the pinned allowlist)' }, { status: 500 });
    const result = run(command);
    if (redis.loseReply(command)) throw new Error('fixture: reply lost');
    if (redis.answer500(command)) return Response.json({ error: 'fixture: connection closed' }, { status: 500 });
    return Response.json({ result });
  });
  redis.heal = () => { redis.fail = () => false; redis.loseReply = () => false; redis.answer500 = () => false; redis.refuse = () => false; };
  redis.expireDedupKeys = () => {
    for (const key of [...redis.values.keys()]) if (key.startsWith('wm:notif:scan-dedup:')) redis.values.delete(key);
  };
  // The seeder is a cron job: a new process has no in-memory fallback dedup.
  redis.newProcess = () => {
    for (const [verb, , , dedupKey] of redis.commands) if (verb === 'EVAL') notificationDedup.releaseFailOpenFallback(dedupKey);
  };
  redis.queued = () => redis.queue.map(event => event.payload.coalesceKey);
  return redis;
}

const isWrite = verb => ['EVAL', 'LPUSH'].includes(verb);

// Both dispatchers follow the same rules, so both run the same cases.
const DISPATCHERS = {
  notam: {
    stateKey: NOTAM_PREV_CLOSED_KEY,
    airports: ['KJFK', 'KLAX', 'KORD', 'KATL', 'KDFW'],
    coalesceKey: icao => `notam:closure:${icao}`,
    dispatch: (icaos, unanswered = []) => dispatchNotamNotifications(
      icaos, Object.fromEntries(icaos.map(icao => [icao, 'AD CLSD'])), {}, icao => unanswered.includes(icao),
    ),
  },
  aviation: {
    stateKey: AVIATION_PREV_ALERTED_KEY,
    airports: ['JFK', 'LAX', 'ORD', 'ATL', 'DFW'],
    coalesceKey: iata => `aviation:closure:${iata}:critical`,
    dispatch: (iatas, unanswered = []) => dispatchAviationNotifications(iatas.map(iata => ({
      iata, city: iata, country: 'USA', reason: 'Severe delays', severity: 'FLIGHT_DELAY_SEVERITY_SEVERE', lat: 40.6, lon: -73.7,
    })), AVIATION_NOTIFY_SOURCES.intl, unanswered.map((iata, i) => ({ iata, status: i % 2 ? 'omitted' : 'failed' }))),
  },
};

afterEach(() => mock.restoreAll());

for (const [name, { stateKey, airports, coalesceKey, dispatch }] of Object.entries(DISPATCHERS)) {
  const [first, second] = airports;

  describe(`${name} closure alerts`, () => {
    it('retries on the next run when the queue write failed', async () => {
      const redis = installRedis();
      redis.fail = ([verb]) => isWrite(verb);
      await dispatch([first]);
      assert.deepEqual(redis.queued(), []);
      redis.heal();
      await dispatch([first]);
      assert.deepEqual(redis.queued(), [coalesceKey(first)]);
    });

    it('still retries on the next run when every write failed, clean-up included', async () => {
      const redis = installRedis();
      redis.fail = ([verb]) => isWrite(verb) || verb === 'DEL';
      await dispatch([first]);
      redis.heal();
      await dispatch([first]);
      assert.deepEqual(redis.queued(), [coalesceKey(first)], 'no leftover dedup key may pass for a queued alert');
    });

    it('retries only the closure whose write failed', async () => {
      const redis = installRedis();
      redis.fail = command => isWrite(command[0]) && command.some(arg => arg.includes(coalesceKey(first)));
      await dispatch([first, second]);
      assert.deepEqual(redis.queued(), [coalesceKey(second)]);
      redis.heal();
      redis.expireDedupKeys();
      await dispatch([first, second]);
      assert.deepEqual(redis.queued(), [coalesceKey(second), coalesceKey(first)]);
    });

    it('queues one alert when Redis ran the write but the reply was lost', async () => {
      const redis = installRedis();
      let lost = 0;
      redis.loseReply = ([verb]) => isWrite(verb) && lost++ === 0;
      await dispatch([first]);
      redis.heal();
      await dispatch([first]);
      assert.equal(lost, 2, 'the lost reply was asked for again');
      assert.deepEqual(redis.queued(), [coalesceKey(first)]);
    });

    it('queues one alert when Redis ran the write but no reply ever arrived', async () => {
      const redis = installRedis();
      redis.loseReply = ([verb]) => verb === 'EVAL';
      await dispatch([first]);
      redis.heal();
      await dispatch([first]);
      redis.expireDedupKeys();
      await dispatch([first]);
      assert.deepEqual(redis.queued(), [coalesceKey(first)]);
    });

    it('queues the alert at once when Redis refuses the script', async () => {
      const redis = installRedis();
      redis.refuse = ([verb]) => verb === 'EVAL';
      await dispatch([first]);
      redis.newProcess();
      await dispatch([first]);
      redis.newProcess();
      assert.deepEqual(redis.queued(), [coalesceKey(first)]);
    });

    it('queues one alert when Redis ran the script but both answers were HTTP 500', async () => {
      const redis = installRedis();
      redis.answer500 = ([verb]) => verb === 'EVAL';
      await dispatch([first]);
      redis.newProcess();
      assert.deepEqual(redis.queued(), [coalesceKey(first)]);
    });

    it('waits for the next run when the script is refused and the claim cannot be read', async () => {
      const redis = installRedis();
      redis.refuse = ([verb]) => verb === 'EVAL';
      redis.fail = ([verb, key]) => verb === 'GET' && key.startsWith('wm:notif:scan-dedup:');
      await dispatch([first]);
      redis.newProcess();
      assert.deepEqual(redis.queued(), []);
      redis.heal();
      await dispatch([first]);
      assert.deepEqual(redis.queued(), [coalesceKey(first)]);
    });

    it('keeps the quiet window when Redis refuses the script', async () => {
      const redis = installRedis();
      redis.refuse = ([verb]) => verb === 'EVAL';
      await dispatch([first]);
      redis.newProcess();
      await dispatch([]);
      await dispatch([first]);
      redis.newProcess();
      assert.deepEqual(redis.queued(), [coalesceKey(first)], 'a return inside the window stays quiet');
      redis.expireDedupKeys();
      await dispatch([first]);
      redis.newProcess();
      assert.equal(redis.queue.length, 2, 'the return alerts once the key expires');
    });

    it('does not repeat a returned closure after one failed write of the saved state', async () => {
      const redis = installRedis();
      await dispatch([first]);
      await dispatch([]);
      redis.expireDedupKeys();
      let failed = 0;
      redis.fail = ([verb, key]) => verb === 'SET' && key === stateKey && failed++ === 0;
      await dispatch([first]);
      redis.heal();
      redis.expireDedupKeys();
      await dispatch([first]);
      assert.equal(redis.queue.length, 2);
    });

    it('alerts closures past the first three on the next run, each once', async () => {
      const redis = installRedis();
      await dispatch(airports);
      assert.deepEqual(redis.queued(), airports.slice(0, 3).map(coalesceKey));
      await dispatch(airports);
      assert.deepEqual(redis.queued(), airports.map(coalesceKey));
      redis.expireDedupKeys();
      await dispatch(airports);
      assert.equal(redis.queue.length, airports.length);
    });

    it('does not alert twice after the saved state is not written', async () => {
      const redis = installRedis();
      redis.fail = ([verb, key]) => verb === 'SET' && key === stateKey;
      await dispatch([first]);
      redis.heal();
      await dispatch([first]);
      redis.expireDedupKeys();
      await dispatch([first]);
      assert.deepEqual(redis.queued(), [coalesceKey(first)]);
    });

    it('does not repeat alerts after a run that cannot read the saved state', async () => {
      const redis = installRedis();
      await dispatch(airports);
      await dispatch(airports);
      redis.expireDedupKeys();
      redis.fail = ([verb, key]) => verb === 'GET' && key === stateKey;
      await dispatch(airports);
      redis.heal();
      await dispatch(airports);
      assert.deepEqual(redis.queued(), airports.map(coalesceKey));
    });

    it('alerts again when an ended closure returns', async () => {
      const redis = installRedis();
      await dispatch([first]);
      await dispatch([]);
      redis.expireDedupKeys();
      await dispatch([first]);
      assert.equal(redis.queue.length, 2);
    });

    it('does not repeat an open closure after a run in which its source did not answer', async () => {
      const redis = installRedis();
      await dispatch([first, second]);
      await dispatch([], [first, second]);
      redis.expireDedupKeys();
      await dispatch([first, second]);
      assert.deepEqual(redis.queued(), [first, second].map(coalesceKey));
    });

    it('alerts a closure that returned within its dedup window once the key expires', async () => {
      const redis = installRedis();
      await dispatch([first]);
      await dispatch([]);
      await dispatch([first]);
      await dispatch([first]);
      assert.equal(redis.queue.length, 1, 'the held key keeps a flapping closure quiet');
      redis.expireDedupKeys();
      await dispatch([first]);
      redis.expireDedupKeys();
      await dispatch([first]);
      assert.equal(redis.queue.length, 2, 'the return alerts once');
    });

    it('closures waiting on a held key do not use up the per-run cap', async () => {
      const redis = installRedis();
      await dispatch(airports.slice(0, 3));
      await dispatch([]);
      await dispatch(airports);
      assert.deepEqual(redis.queued(), airports.map(coalesceKey));
    });
  });
}

it('the AviationStack stage tells the dispatcher which hubs did not answer', async () => {
  const redis = installRedis();
  redis.values.set(AVIATION_PREV_ALERTED_KEY, JSON.stringify(['JFK:critical', 'LAX:critical']));
  await afterPublishIntl({
    alerts: [],
    coverage: [{ iata: 'JFK', status: 'omitted' }, { iata: 'LAX', status: 'normal' }],
  });
  assert.deepEqual(JSON.parse(redis.values.get(AVIATION_PREV_ALERTED_KEY)), ['JFK:critical', 'ended:LAX:critical']);
});

it('an airport that worsens from major to severe alerts again (PR #4985)', async () => {
  const redis = installRedis();
  const at = severity => [{ iata: 'JFK', city: 'New York', country: 'USA', reason: 'Delays', severity, lat: 40.6, lon: -73.7 }];
  await dispatchAviationNotifications(at('FLIGHT_DELAY_SEVERITY_MAJOR'), AVIATION_NOTIFY_SOURCES.intl);
  await dispatchAviationNotifications(at('FLIGHT_DELAY_SEVERITY_SEVERE'), AVIATION_NOTIFY_SOURCES.intl);
  assert.deepEqual(redis.queued(), ['aviation:closure:JFK:high', 'aviation:closure:JFK:critical']);
});

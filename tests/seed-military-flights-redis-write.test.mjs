import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';

import {
  preserveMilitaryPublicationTtls,
  publishStaleFlightSnapshot,
  redisDel,
  redisGet,
  redisSet,
  verifyLiveFlights,
} from '../scripts/seed-military-flights.mjs';

const originalFetch = globalThis.fetch;
const originalSetTimeout = globalThis.setTimeout;
const originalRedisUrl = process.env.UPSTASH_REDIS_REST_URL;
const originalRedisToken = process.env.UPSTASH_REDIS_REST_TOKEN;
const redisUrl = 'https://redis.test';
const redisToken = 'test-token';

beforeEach(() => {
  process.env.UPSTASH_REDIS_REST_URL = redisUrl;
  process.env.UPSTASH_REDIS_REST_TOKEN = redisToken;
  globalThis.setTimeout = (callback, _delay, ...args) => {
    queueMicrotask(() => callback(...args));
    return 0;
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.setTimeout = originalSetTimeout;
  if (originalRedisUrl == null) delete process.env.UPSTASH_REDIS_REST_URL;
  else process.env.UPSTASH_REDIS_REST_URL = originalRedisUrl;
  if (originalRedisToken == null) delete process.env.UPSTASH_REDIS_REST_TOKEN;
  else process.env.UPSTASH_REDIS_REST_TOKEN = originalRedisToken;
});

test('redisSet rejects an Upstash command error returned with HTTP 200', async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({
      error: 'WRONGTYPE Operation against a key holding the wrong kind of value',
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  await assert.rejects(
    redisSet('https://redis.test', 'test-token', 'military:flights:v1', { flights: [] }, 600),
    /Redis SET military:flights:v1 rejected by Upstash: WRONGTYPE/,
  );
  assert.equal(calls, 3, 'command-level failures use the bounded Redis retry contract');
});

test('redisSet accepts a successful response with a null error field', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ result: 'OK', error: null }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

  await redisSet('https://redis.test', 'test-token', 'military:flights:v1', { flights: [] }, 600);
});

test('redisSet wraps a non-JSON HTTP 200 response with the key context', async () => {
  globalThis.fetch = async () => new Response('temporarily unavailable', { status: 200 });

  await assert.rejects(
    redisSet('https://redis.test', 'test-token', 'military:flights:v1', { flights: [] }, 600),
    /Redis SET military:flights:v1 returned invalid JSON \(HTTP 200\)/,
  );
});

test('redisSet retains an HTTP failure response body in the error', async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response('request payload exceeds the database limit', { status: 413 });
  };

  await assert.rejects(
    redisSet('https://redis.test', 'test-token', 'military:flights:v1', { flights: [] }, 600),
    /Redis SET military:flights:v1 failed: HTTP 413 — request payload exceeds the database limit/,
  );
  assert.equal(calls, 1, 'payload-too-large responses are permanent request failures');
});

test('redisSet retries a transient HTTP failure before succeeding', async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) return new Response('overloaded', { status: 503 });
    return new Response(JSON.stringify({ result: 'OK' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  await redisSet('https://redis.test', 'test-token', 'military:flights:v1', { flights: [] }, 600);
  assert.equal(calls, 2);
});

test('live verification uses the UTF-8 bytes of the exact SET value and skips GET on a match', async () => {
  const key = 'military:flights:v1';
  const commands = [];
  const payload = { flights: [{ callsign: 'ÉCHO "一"' }], coverage: 'global', fetchedAt: 123 };
  const stored = JSON.stringify(payload);
  const bytes = Buffer.byteLength(stored, 'utf8');
  globalThis.fetch = async (_url, init) => {
    const command = JSON.parse(init.body);
    commands.push(command);
    return Response.json({ result: command[0] === 'SET' ? 'OK' : bytes });
  };

  const size = await redisSet(redisUrl, redisToken, key, payload, 600);
  assert.equal(size, bytes);
  assert.equal(await verifyLiveFlights(redisUrl, redisToken, size), true);
  assert.deepEqual(commands, [['SET', key, stored, 'EX', 600], ['STRLEN', key]]);
});

for (const [reason, probe] of [
  ['different length', () => Response.json({ result: 41 })],
  ['numeric string', () => Response.json({ result: '42' })],
  ['null length', () => Response.json({ result: null })],
  ['Upstash error', () => Response.json({ error: 'WRONGTYPE' })],
  ['HTTP failure', () => new Response('unavailable', { status: 503 })],
  ['transport failure', () => { throw new Error('fetch failed'); }],
]) {
  test(`live verification falls back to a full GET after one STRLEN attempt on ${reason}`, async () => {
    const requests = [];
    const replacement = { flights: [{ id: 'new' }] };
    globalThis.fetch = async (target, init) => {
      requests.push(init.body ? JSON.parse(init.body) : target);
      return init.body ? probe() : Response.json({ result: JSON.stringify(replacement) });
    };

    assert.deepEqual(await verifyLiveFlights(redisUrl, redisToken, 42), replacement);
    assert.deepEqual(requests, [['STRLEN', 'military:flights:v1'], redisUrl + '/get/military%3Aflights%3Av1']);
  });
}

test('live verification preserves a missing key and propagates a failed fallback read', async () => {
  globalThis.fetch = async (_target, init) => Response.json({ result: init.body ? 0 : null });
  assert.equal(await verifyLiveFlights(redisUrl, redisToken, 42), null);

  globalThis.fetch = async (_target, init) => {
    if (init.body) return Response.json({ result: 0 });
    throw new Error('fallback GET failed');
  };
  await assert.rejects(verifyLiveFlights(redisUrl, redisToken, 42), /fallback GET failed/);
});

test('redisGet distinguishes an Upstash rejection from a missing history key', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ error: 'ERR injected read failure' }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

  await assert.rejects(
    redisGet('https://redis.test', 'test-token', 'military:surges:history:v1'),
    /Redis GET military:surges:history:v1 rejected by Upstash/,
  );

  globalThis.fetch = async () => new Response(JSON.stringify({ result: null }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
  assert.equal(await redisGet('https://redis.test', 'test-token', 'military:surges:history:v1'), null);
});

test('redisDel surfaces a command rejection while clearing the OpenSky cooldown', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ error: 'ERR injected delete failure' }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

  await assert.rejects(
    redisDel('https://redis.test', 'test-token', 'opensky:quota-cooldown:v1'),
    /Redis DEL opensky:quota-cooldown:v1 rejected by Upstash/,
  );
});

test('publish-failure preservation extends every military publication key at its recovery TTL', async () => {
  const ttlByKey = new Map();
  globalThis.fetch = async (_url, init) => {
    const pipeline = JSON.parse(init.body);
    for (const command of pipeline) ttlByKey.set(command[1], command[2]);
    return new Response(JSON.stringify(pipeline.map(() => ({ result: 1 }))), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  assert.equal(await preserveMilitaryPublicationTtls(), true);
  assert.equal(ttlByKey.size, 12);
  // Theater posture belongs to the relay now; a seeder publish failure must not keep its keys alive.
  for (const key of ['theater-posture:sebuf:v1', 'theater_posture:sebuf:stale:v1', 'theater-posture:sebuf:backup:v1', 'seed-meta:theater-posture']) {
    assert.equal(ttlByKey.has(key), false, key);
  }
  assert.equal(ttlByKey.get('military:flights:v1'), 600);
  assert.equal(ttlByKey.get('military:flights:stale:v1'), 86400);
  assert.equal(ttlByKey.get('military:surges:v1'), 900);
  assert.equal(ttlByKey.get('military:surges:history:v1'), 604800);
  assert.equal(ttlByKey.get('seed-meta:military-surges'), 86400);
});

function staleRedisStub(existing, { getFails = false } = {}) {
  const sets = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/get/')) {
      if (getFails) return new Response(JSON.stringify({ error: 'ERR injected read failure' }), { status: 200 });
      return new Response(JSON.stringify({ result: existing == null ? null : JSON.stringify(existing) }), { status: 200 });
    }
    sets.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ result: 'OK' }), { status: 200 });
  };
  return sets;
}

const regionalPayload = { flights: [{ id: 'EU1' }], fetchedAt: 2, coverage: 'regional' };
const globalPayload = { flights: [{ id: 'G2' }], fetchedAt: 2, coverage: 'global' };
const priorGlobal = { flights: [{ id: 'G1' }], fetchedAt: 1, coverage: 'global' };

test('a regional fallback tick keeps the global last-good stale snapshot', async () => {
  // 2026-10-19: one adsb.lol "fetch failed" tick overwrote the stale key with a
  // Wingbits-only regional payload, so country flight pages outside Europe and
  // East Asia lost their fallback and answered HTTP 500.
  const sets = staleRedisStub(priorGlobal);
  assert.equal(await publishStaleFlightSnapshot('https://redis.test', 'test-token', regionalPayload), 'kept');
  assert.deepEqual(sets, []);
});

test('stale snapshot is replaced by a global payload or when no global snapshot exists', async () => {
  for (const [existing, payload] of [
    [priorGlobal, globalPayload],
    [{ ...priorGlobal, coverage: 'regional' }, regionalPayload],
    [{ flights: [{ id: 'old' }], fetchedAt: 1 }, regionalPayload],
    [null, regionalPayload],
  ]) {
    const sets = staleRedisStub(existing);
    assert.equal(await publishStaleFlightSnapshot('https://redis.test', 'test-token', payload), 'written');
    assert.deepEqual(sets, [['SET', 'military:flights:stale:v1', JSON.stringify(payload), 'EX', 86400]]);
  }
});

test('an unreadable stale snapshot does not block publishing a regional payload', async () => {
  const sets = staleRedisStub(null, { getFails: true });
  assert.equal(await publishStaleFlightSnapshot('https://redis.test', 'test-token', regionalPayload), 'written');
  assert.equal(sets.length, 1);
});

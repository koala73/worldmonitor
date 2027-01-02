import { decodeHealthPipeline } from './helpers/health-pipeline-fixture.mjs';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env.UPSTASH_REDIS_REST_URL = 'https://mock-upstash.test';
process.env.UPSTASH_REDIS_REST_TOKEN = 'mock-token';
process.env.WORLDMONITOR_VALID_KEYS = 'test-health-admin-key';

const { default: handler, handleHealth, __testing__ } = await import('../api/health.js');
const { nextChinaDecisionCoverageFailure } = await import('../scripts/seed-china-decision-signals.mjs');
const { canadianWildfireAfterPublish } = await import('../scripts/wildfire/bc-fire-points.mjs');

const {
  HEALTH_VERDICT_SNAPSHOT_KEY: HEALTH_SNAPSHOT_KEY,
  HEALTH_VERDICT_COMPACT_SNAPSHOT_KEY: HEALTH_COMPACT_SNAPSHOT_KEY,
  buildCompactVerdictSnapshot,
  HEALTH_VERDICT_SNAPSHOT_TTL_SECONDS,
  HEALTH_VERDICT_REFRESH_LOCK_KEY: HEALTH_REFRESH_LOCK_KEY,
  HEALTH_VERDICT_REFRESH_WAIT_MS,
  hasExpiredActivationGrace,
  snapshotTtlSeconds,
  CHINA_COVERAGE_SUMMARY_KEY,
  CHINA_DECISION_SIGNALS_PENDING_MS,
} = __testing__;
const realFetch = globalThis.fetch;
const realSetTimeout = globalThis.setTimeout;
const realDateNow = Date.now;
const INCIDENT_ENV_KEYS = ['VERCEL', 'VERCEL_ENV'];
const savedIncidentEnv = Object.fromEntries(INCIDENT_ENV_KEYS.map((key) => [key, process.env[key]]));

afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.setTimeout = realSetTimeout;
  Date.now = realDateNow;
  for (const key of INCIDENT_ENV_KEYS) {
    if (savedIncidentEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedIncidentEnv[key];
  }
});


function healthySnapshot(checkedAt = new Date().toISOString()) {
  return {
    status: 'HEALTHY',
    summary: { total: 1, ok: 1, warn: 0, containedWarn: 0, onDemandWarn: 0, staleContent: 0, crit: 0 },
    checkedAt,
    checks: { example: { status: 'OK', records: 1 } },
  };
}

test('scopes health verdict Redis keys to non-production deployments', () => {
  const baseKey = 'health:verdict:v2';
  const lockBaseKey = `${baseKey}:refresh-lock`;

  assert.equal(__testing__.healthVerdictRedisKey(baseKey, undefined, undefined), baseKey);
  assert.equal(
    __testing__.healthVerdictRedisKey(baseKey, 'production', '1234567890abcdef'),
    baseKey,
  );
  assert.equal(
    __testing__.healthVerdictRedisKey(baseKey, 'preview', '1234567890abcdef'),
    'preview:12345678:health:verdict:v2',
  );
  assert.equal(
    __testing__.healthVerdictRedisKey(lockBaseKey, 'preview', undefined),
    'preview:dev:health:verdict:v2:refresh-lock',
  );
});

test('one sweep serves both callers, each from its own snapshot', async () => {
  // #5300: one sweep writes TWO snapshots — the full check map (operator reads) and
  // the compact body (?compact=1, the browser poll). Mock both.
  const snapshotStore = { [HEALTH_SNAPSHOT_KEY]: null, [HEALTH_COMPACT_SNAPSHOT_KEY]: null };
  const pipelineCalls = [];

  globalThis.fetch = async (_url, init) => {
    const { commands, encodeResults } = decodeHealthPipeline(init.body);
    pipelineCalls.push(commands);

    const results = commands.map(([op, key, value]) => {
      if (op === 'GET' && key in snapshotStore) {
        return { result: snapshotStore[key] };
      }
      if (op === 'STRLEN') return { result: 100 };
      if (op === 'LLEN') return { result: 1 };
      if (op === 'GET') {
        return { result: JSON.stringify({ fetchedAt: Date.now(), recordCount: 1 }) };
      }
      if (op === 'EXISTS') return { result: 0 };
      if (op === 'SET' && key in snapshotStore) {
        snapshotStore[key] = value;
        return { result: 'OK' };
      }
      return { result: 'OK' };
    });

    return new Response(JSON.stringify(encodeResults(results)), { status: 200 });
  };

  const compactResponse = await handler(
    new Request('https://api.worldmonitor.app/api/health?compact=1'),
  );
  const compactBody = await compactResponse.json();

  const detailedResponse = await handler(
    new Request('https://api.worldmonitor.app/api/health', {
      headers: { 'x-worldmonitor-key': 'test-health-admin-key' },
    }),
  );
  const detailedBody = await detailedResponse.json();

  const sweepCalls = pipelineCalls.filter((commands) =>
    commands.some(([op]) => op === 'STRLEN' || op === 'LLEN'));
  assert.equal(sweepCalls.length, 1, 'two callers inside the TTL must share one full health sweep');

  // Each caller reads ONLY the snapshot it will render. The browser poll
  // (?compact=1) must not drag the full ~20 KB check map out of Redis to show a
  // tenth of it — that was ~2.2 GB/day of wasted egress (#5300).
  const readsOf = (key) => pipelineCalls.filter((commands) =>
    commands.length === 1 && commands[0][0] === 'GET' && commands[0][1] === key);
  assert.equal(readsOf(HEALTH_COMPACT_SNAPSHOT_KEY).length, 1, 'the compact caller reads the compact snapshot');
  assert.equal(readsOf(HEALTH_SNAPSHOT_KEY).length, 1, 'the detailed caller reads the full snapshot');

  // ...and ONE sweep persists both, in a single pipeline, so they cannot disagree.
  const writesOf = (key) => pipelineCalls.flat().filter((command) => command[0] === 'SET' && command[1] === key);
  assert.equal(writesOf(HEALTH_SNAPSHOT_KEY).length, 1);
  assert.equal(writesOf(HEALTH_COMPACT_SNAPSHOT_KEY).length, 1);
  for (const key of [HEALTH_SNAPSHOT_KEY, HEALTH_COMPACT_SNAPSHOT_KEY]) {
    assert.deepEqual(writesOf(key)[0].slice(3), ['EX', String(HEALTH_VERDICT_SNAPSHOT_TTL_SECONDS)]);
  }
  const persistPipeline = pipelineCalls.find((commands) =>
    commands.some(([op, key]) => op === 'SET' && key === HEALTH_SNAPSHOT_KEY));
  assert.ok(
    persistPipeline.some(([op, key]) => op === 'SET' && key === HEALTH_COMPACT_SNAPSHOT_KEY),
    'both snapshots must be written by the same sweep, in one pipeline',
  );

  // The stored compact snapshot is a fraction of the full one — the whole point.
  const storedFull = writesOf(HEALTH_SNAPSHOT_KEY)[0][2];
  const storedCompact = writesOf(HEALTH_COMPACT_SNAPSHOT_KEY)[0][2];
  assert.ok(storedCompact.length < storedFull.length, 'the compact snapshot must be smaller than the full one');
  assert.equal(JSON.parse(storedCompact).checks, undefined, 'the compact snapshot must not carry the check map');

  assert.equal(compactResponse.headers.get('Cache-Control'), 'no-store, max-age=0');
  assert.equal(detailedResponse.headers.get('Cache-Control'), 'private, no-store, max-age=0');
  assert.equal(compactBody.checkedAt, detailedBody.checkedAt, 'snapshot hit must expose the original check time');
  assert.ok(!Object.hasOwn(compactBody, 'checks'), 'public compact shape stays compact');
  assert.ok(Object.hasOwn(detailedBody, 'checks'), 'authenticated detailed shape is derived from the same snapshot');
});

test('rejects malformed or older-than-TTL snapshots', () => {
  const now = Date.now();
  const validShape = {
    status: 'HEALTHY',
    summary: { total: 1, ok: 1, warn: 0, onDemandWarn: 0, staleContent: 0, crit: 0 },
    checkedAt: new Date(now - 30_000).toISOString(),
    checks: { example: { status: 'OK', records: 1 } },
  };

  assert.deepEqual(
    __testing__.parseHealthVerdictSnapshot(JSON.stringify(validShape), now),
    validShape,
  );
  assert.equal(
    __testing__.parseHealthVerdictSnapshot(JSON.stringify({
      ...validShape,
      checkedAt: new Date(now - (HEALTH_VERDICT_SNAPSHOT_TTL_SECONDS * 1_000 + 1)).toISOString(),
    }), now),
    null,
    'a lingering Redis key must not extend verdict staleness past the configured TTL',
  );
  assert.equal(__testing__.parseHealthVerdictSnapshot('{not-json', now), null);
});

test('coalesces concurrent cache misses into one full sweep', async () => {
  // #5300: one sweep writes TWO snapshots — the full check map (operator reads) and
  // the compact body (?compact=1, the browser poll). Mock both.
  const snapshotStore = { [HEALTH_SNAPSHOT_KEY]: null, [HEALTH_COMPACT_SNAPSHOT_KEY]: null };
  let refreshLocked = false;
  const pipelineCalls = [];

  globalThis.fetch = async (_url, init) => {
    const { commands, encodeResults } = decodeHealthPipeline(init.body);
    pipelineCalls.push(commands);

    if (commands.some(([op]) => op === 'STRLEN' || op === 'LLEN')) {
      // Longer than the old fixed 2s waiter window: followers must still wait
      // for the lock owner rather than falling through to a duplicate sweep.
      await new Promise((resolve) => setTimeout(resolve, 2_100));
    }

    const results = commands.map(([op, key, value]) => {
      if (op === 'GET' && key in snapshotStore) return { result: snapshotStore[key] };
      if (op === 'SET' && key === HEALTH_REFRESH_LOCK_KEY) {
        if (refreshLocked) return { result: null };
        refreshLocked = true;
        return { result: 'OK' };
      }
      if (op === 'STRLEN') return { result: 100 };
      if (op === 'LLEN') return { result: 1 };
      if (op === 'GET') {
        return { result: JSON.stringify({ fetchedAt: Date.now(), recordCount: 1 }) };
      }
      if (op === 'EXISTS') return { result: 0 };
      if (op === 'SET' && key in snapshotStore) {
        snapshotStore[key] = value;
        return { result: 'OK' };
      }
      return { result: 'OK' };
    });

    return new Response(JSON.stringify(encodeResults(results)), { status: 200 });
  };

  const [first, second] = await Promise.all([
    handler(new Request('https://api.worldmonitor.app/api/health?compact=1')),
    handler(new Request('https://api.worldmonitor.app/api/health?compact=1')),
  ]);
  const [firstBody, secondBody] = await Promise.all([first.json(), second.json()]);

  const sweepCalls = pipelineCalls.filter((commands) =>
    commands.some(([op]) => op === 'STRLEN' || op === 'LLEN'));
  assert.equal(sweepCalls.length, 1, 'a cold burst must elect one snapshot refresher');
  assert.equal(firstBody.checkedAt, secondBody.checkedAt);
});

test('serves HEALTHY with contained problems from a cached compact snapshot', async () => {
  const snapshot = {
    ...healthySnapshot(),
    status: 'HEALTHY',
    summary: { total: 3, ok: 2, warn: 1, containedWarn: 1, onDemandWarn: 0, staleContent: 0, crit: 0 },
    checks: {
      healthy: { status: 'OK', records: 1 },
      cascade: { status: 'OK_CASCADE', records: 1 },
      delayed: { status: 'STALE_SEED', records: 5, seedAgeMin: 30 },
    },
  };
  // The problems are now projected ONCE, at sweep time, into the compact snapshot —
  // so the browser poll reads ~1 KB instead of the full check map (#5300). A compact
  // caller must therefore read the compact key, and must never touch the full one.
  const compactSnapshot = buildCompactVerdictSnapshot(snapshot);
  globalThis.fetch = async (_url, init) => {
    const { commands, encodeResults } = decodeHealthPipeline(init.body);
    assert.deepEqual(commands, [['GET', HEALTH_COMPACT_SNAPSHOT_KEY]],
      'a ?compact=1 caller must read the compact snapshot, never the full check map');
    return new Response(JSON.stringify([{ result: JSON.stringify(compactSnapshot) }]), { status: 200 });
  };

  const response = await handler(new Request('https://api.worldmonitor.app/api/health?compact=1'));
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.status, 'HEALTHY');
  assert.equal(body.summary.warn, 1);
  assert.equal(body.summary.containedWarn, 1);
  assert.deepEqual(body.problems, { delayed: snapshot.checks.delayed });
  assert.ok(!Object.hasOwn(body, 'checks'));
  assert.equal(body.checkedAt, snapshot.checkedAt);
  // The stored form carries only the problems, not all three checks.
  assert.equal(compactSnapshot.checks, undefined);
  assert.deepEqual(Object.keys(compactSnapshot.problems), ['delayed']);
});

test('takes over refresh after the prior lock owner disappears', async () => {
  let lockAttempts = 0;
  let sweepCount = 0;
  globalThis.setTimeout = (resolve) => {
    resolve();
    return 0;
  };
  globalThis.fetch = async (_url, init) => {
    const { commands, encodeResults } = decodeHealthPipeline(init.body);
    if (commands.some(([op]) => op === 'STRLEN' || op === 'LLEN')) sweepCount++;
    const results = commands.map(([op, key]) => {
      if (op === 'GET' && key === HEALTH_SNAPSHOT_KEY) return { result: null };
      if (op === 'SET' && key === HEALTH_REFRESH_LOCK_KEY) {
        lockAttempts++;
        return { result: lockAttempts === 1 ? null : 'OK' };
      }
      if (op === 'STRLEN') return { result: 100 };
      if (op === 'LLEN') return { result: 1 };
      if (op === 'GET') return { result: JSON.stringify({ fetchedAt: Date.now(), recordCount: 1 }) };
      if (op === 'EXISTS') return { result: 0 };
      return { result: 'OK' };
    });
    return new Response(JSON.stringify(encodeResults(results)), { status: 200 });
  };

  const response = await handler(new Request('https://api.worldmonitor.app/api/health?compact=1'));

  assert.equal(response.status, 200);
  assert.equal(lockAttempts, 2);
  assert.equal(sweepCount, 1);
});

test('does not report REDIS_DOWN when a healthy Redis lock stays contended', async () => {
  let sweepCount = 0;
  globalThis.setTimeout = (resolve) => {
    resolve();
    return 0;
  };
  globalThis.fetch = async (_url, init) => {
    const { commands, encodeResults } = decodeHealthPipeline(init.body);
    if (commands.some(([op]) => op === 'STRLEN' || op === 'LLEN')) sweepCount++;
    const results = commands.map(([op, key]) => {
      if (op === 'GET' && key === HEALTH_SNAPSHOT_KEY) return { result: null };
      if (op === 'SET' && key === HEALTH_REFRESH_LOCK_KEY) return { result: null };
      if (op === 'STRLEN') return { result: 100 };
      if (op === 'LLEN') return { result: 1 };
      if (op === 'GET') return { result: JSON.stringify({ fetchedAt: Date.now(), recordCount: 1 }) };
      if (op === 'EXISTS') return { result: 0 };
      return { result: 'OK' };
    });
    return new Response(JSON.stringify(encodeResults(results)), { status: 200 });
  };

  const response = await handler(new Request('https://api.worldmonitor.app/api/health?compact=1'));
  const body = await response.json();

  assert.equal(response.status, 503);
  assert.equal(body.status, 'REFRESH_PENDING');
  assert.equal(response.headers.get('Retry-After'), '3');
  assert.equal(body.checkedAt, undefined);
  assert.notEqual(body.status, 'REDIS_DOWN');
  assert.equal(sweepCount, 0, 'a waiter must never sweep without the lease');
});

test('does not start a doomed Redis request at the contention deadline', async () => {
  let fakeNow = realDateNow();
  let snapshotReads = 0;
  let sweepCount = 0;
  Date.now = () => fakeNow;
  globalThis.setTimeout = (resolve) => {
    fakeNow += HEALTH_VERDICT_REFRESH_WAIT_MS - 1;
    resolve();
    return 0;
  };
  globalThis.fetch = async (_url, init) => {
    const { commands, encodeResults } = decodeHealthPipeline(init.body);
    if (commands.some(([op]) => op === 'STRLEN' || op === 'LLEN')) sweepCount++;
    if (commands.length === 1 && commands[0][0] === 'GET' && (commands[0][1] === HEALTH_SNAPSHOT_KEY || commands[0][1] === HEALTH_COMPACT_SNAPSHOT_KEY)) {
      snapshotReads++;
      if (snapshotReads > 1) {
        return new Response(null, { status: 504 });
      }
      return new Response(JSON.stringify([{ result: null }]), { status: 200 });
    }
    const results = commands.map(([op, key]) => {
      if (op === 'SET' && key === HEALTH_REFRESH_LOCK_KEY) return { result: null };
      if (op === 'STRLEN') return { result: 100 };
      if (op === 'LLEN') return { result: 1 };
      if (op === 'GET') return { result: JSON.stringify({ fetchedAt: Date.now(), recordCount: 1 }) };
      if (op === 'EXISTS') return { result: 0 };
      return { result: 'OK' };
    });
    return new Response(JSON.stringify(encodeResults(results)), { status: 200 });
  };

  const response = await handler(new Request('https://api.worldmonitor.app/api/health?compact=1'));
  const body = await response.json();

  assert.equal(response.status, 503);
  assert.equal(body.status, 'REFRESH_PENDING');
  assert.equal(response.headers.get('Retry-After'), '3');
  assert.equal(body.checkedAt, undefined);
  assert.notEqual(body.status, 'REDIS_DOWN');
  assert.equal(snapshotReads, 1, 'near-deadline contention must skip a doomed Redis HTTP request');
  assert.equal(sweepCount, 0, 'deadline exhaustion must not start an unowned sweep');
});

test('releases its refresh lock when snapshot persistence fails', async () => {
  // #5300: one sweep writes TWO snapshots — the full check map (operator reads) and
  // the compact body (?compact=1, the browser poll). Mock both.
  const snapshotStore = { [HEALTH_SNAPSHOT_KEY]: null, [HEALTH_COMPACT_SNAPSHOT_KEY]: null };
  let refreshLockToken = null;
  let snapshotWriteAttempts = 0;
  let sweepCount = 0;
  globalThis.fetch = async (_url, init) => {
    const { commands, encodeResults } = decodeHealthPipeline(init.body);
    if (commands.some(([op]) => op === 'STRLEN' || op === 'LLEN')) sweepCount++;

    // A sweep persists BOTH snapshots in one pipeline (#5300), so a failed
    // persistence attempt fails the pair. Failing only one would leave a usable
    // compact snapshot behind, and the next caller would rightly serve it instead
    // of re-sweeping — which is not the path this test is probing.
    const isSnapshotPersist = commands.some(([op, key]) => op === 'SET' && key === HEALTH_SNAPSHOT_KEY);
    let failThisWriteAttempt = false;
    if (isSnapshotPersist) {
      snapshotWriteAttempts++;
      failThisWriteAttempt = snapshotWriteAttempts === 1;
    }

    const results = commands.map(([op, key, value]) => {
      if (op === 'GET' && key in snapshotStore) return { result: snapshotStore[key] };
      if (op === 'SET' && key === HEALTH_REFRESH_LOCK_KEY) {
        if (refreshLockToken) return { result: null };
        refreshLockToken = value;
        return { result: 'OK' };
      }
      if (op === 'EVAL') {
        if (commands[0][4] === refreshLockToken) refreshLockToken = null;
        return { result: 1 };
      }
      if (op === 'SET' && key in snapshotStore) {
        if (failThisWriteAttempt) return { error: 'transient write failure' };
        snapshotStore[key] = value;
        return { result: 'OK' };
      }
      if (op === 'STRLEN') return { result: 100 };
      if (op === 'LLEN') return { result: 1 };
      if (op === 'GET') return { result: JSON.stringify({ fetchedAt: Date.now(), recordCount: 1 }) };
      if (op === 'EXISTS') return { result: 0 };
      return { result: 'OK' };
    });
    return new Response(JSON.stringify(encodeResults(results)), { status: 200 });
  };

  const first = await handler(new Request('https://api.worldmonitor.app/api/health?compact=1'));
  const second = await handler(new Request('https://api.worldmonitor.app/api/health?compact=1'));

  assert.equal(first.status, 200, 'a live verdict remains usable when only memoization fails');
  assert.equal(second.status, 200);
  assert.equal(snapshotWriteAttempts, 2, 'the next request retries immediately after lock release');
  assert.equal(sweepCount, 2);
});

test('validates snapshot age after the Redis read completes', async () => {
  let fakeNow = realDateNow();
  const almostExpired = healthySnapshot(new Date(fakeNow - 59_000).toISOString());
  let sweepCount = 0;
  Date.now = () => fakeNow;
  globalThis.fetch = async (_url, init) => {
    const { commands, encodeResults } = decodeHealthPipeline(init.body);
    if (commands.length === 1 && commands[0][0] === 'GET' && commands[0][1] === HEALTH_SNAPSHOT_KEY) {
      fakeNow += 2_000;
      return new Response(JSON.stringify([{ result: JSON.stringify(almostExpired) }]), { status: 200 });
    }
    if (commands.some(([op]) => op === 'STRLEN' || op === 'LLEN')) sweepCount++;
    const results = commands.map(([op]) => {
      if (op === 'STRLEN') return { result: 100 };
      if (op === 'LLEN') return { result: 1 };
      if (op === 'GET') return { result: JSON.stringify({ fetchedAt: Date.now(), recordCount: 1 }) };
      if (op === 'EXISTS') return { result: 0 };
      return { result: 'OK' };
    });
    return new Response(JSON.stringify(encodeResults(results)), { status: 200 });
  };

  const response = await handler(new Request('https://api.worldmonitor.app/api/health?compact=1'));
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(sweepCount, 1, 'a snapshot that expires in flight must be recomputed');
  assert.notEqual(body.checkedAt, almostExpired.checkedAt);
});

test('serves the auditable content-freshness deadline from full and compact snapshots', async () => {
  const now = Date.parse('2026-08-03T14:42:58.000Z');
  const checkedAt = new Date(now - 30_000).toISOString();
  const pendingUntil = '2026-08-04T06:00:00.000Z';
  const snapshot = {
    status: 'HEALTHY',
    summary: {
      total: 1,
      ok: 1,
      warn: 0,
      onDemandWarn: 0,
      staleContent: 0,
      crit: 0,
      contentFreshnessPendingUntil: { portwatchPortActivity: pendingUntil },
    },
    checkedAt,
    checks: {
      portwatchPortActivity: { status: 'OK', records: 174, contentFreshnessPendingUntil: pendingUntil },
    },
  };

  for (const [query, key, headers] of [
    ['?compact=1', HEALTH_COMPACT_SNAPSHOT_KEY, {}],
    ['', HEALTH_SNAPSHOT_KEY, { 'x-worldmonitor-key': 'test-health-admin-key' }],
  ]) {
    globalThis.fetch = async (_url, init) => {
      assert.deepEqual(decodeHealthPipeline(init.body).commands, [['GET', key]]);
      return new Response(JSON.stringify([{ result: JSON.stringify(
        query === '?compact=1' ? buildCompactVerdictSnapshot(snapshot) : snapshot,
      ) }]), { status: 200 });
    };

    const response = await handleHealth(new Request(`https://api.worldmonitor.app/api/health${query}`, { headers }), undefined, { now });
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(
      body.summary.contentFreshnessPendingUntil.portwatchPortActivity,
      pendingUntil,
    );
    if (query === '?compact=1') assert.equal(body.checks, undefined);
    else assert.equal(body.checks.portwatchPortActivity.contentFreshnessPendingUntil, pendingUntil);
  }
});

test('does not serve a full or compact snapshot after content-freshness grace expires', async () => {
  const now = Date.parse('2026-08-04T06:00:00.000Z');
  const pendingUntil = new Date(now).toISOString();
  const snapshot = {
    status: 'HEALTHY',
    summary: {
      total: 1,
      ok: 1,
      warn: 0,
      onDemandWarn: 0,
      staleContent: 0,
      crit: 0,
      contentFreshnessPendingUntil: { portwatchPortActivity: pendingUntil },
    },
    checkedAt: new Date(now - 30_000).toISOString(),
    checks: {
      portwatchPortActivity: { status: 'OK', contentFreshnessPendingUntil: pendingUntil },
    },
  };

  for (const [query, key, headers] of [
    ['?compact=1', HEALTH_COMPACT_SNAPSHOT_KEY, {}],
    ['', HEALTH_SNAPSHOT_KEY, { 'x-worldmonitor-key': 'test-health-admin-key' }],
  ]) {
    const calls = [];
    globalThis.fetch = async (_url, init) => {
      const { commands, encodeResults } = decodeHealthPipeline(init.body);
      calls.push(commands);
      if (commands.length === 1 && commands[0][0] === 'GET' && commands[0][1] === key) {
        const value = query === '?compact=1' ? buildCompactVerdictSnapshot(snapshot) : snapshot;
        return new Response(JSON.stringify([{ result: JSON.stringify(value) }]), { status: 200 });
      }
      if (commands.length === 1 && commands[0][0] === 'SET') {
        return new Response(JSON.stringify([{ result: 'OK' }]), { status: 200 });
      }
      throw new Error('stop after proving the expired snapshot was not served');
    };

    const response = await handleHealth(new Request(`https://api.worldmonitor.app/api/health${query}`, { headers }), undefined, { now });
    const body = await response.json();

    assert.equal(response.status, 503);
    assert.equal(body.status, 'REDIS_DOWN');
    assert.ok(calls.some((commands) => commands.length > 1), 'expired cache must fall through to a fresh sweep');
  }
});

// The verdict cache must never outlive a softening deadline it publishes.
// Reading is also guarded by hasExpiredActivationGrace; expiry avoids retaining
// snapshots that every reader must reject before electing a refresher.
test('snapshot TTL is the full 60s when no deadline is published', () => {
  const now = Date.parse('2026-08-03T12:00:00.000Z');
  assert.equal(snapshotTtlSeconds(healthySnapshot(new Date(now).toISOString()), now), 60);
  assert.equal(snapshotTtlSeconds({ summary: {}, checks: {} }, now), 60);
  // A non-ROLLOUT_PENDING entry carrying a stray rolloutPendingUntil is not a
  // published promise; only the pending status makes it one.
  assert.equal(
    snapshotTtlSeconds({ checks: { a: { status: 'OK', rolloutPendingUntil: new Date(now + 5_000).toISOString() } } }, now),
    60,
  );
});

test('snapshot TTL is clamped down to the nearest activation deadline', () => {
  const now = Date.parse('2026-08-03T12:00:00.000Z');
  const at = (ms) => new Date(now + ms).toISOString();

  // Content deadline on a per-check entry.
  assert.equal(snapshotTtlSeconds({ checks: { a: { status: 'OK', contentFreshnessPendingUntil: at(30_000) } } }, now), 30);
  assert.equal(snapshotTtlSeconds({ checks: { a: { status: 'STALE_CONTENT', staleContentGraceUntil: at(20_000) } } }, now), 20);
  assert.equal(snapshotTtlSeconds({ problems: {}, pending: { a: { status: 'STALE_CONTENT', staleContentGraceUntil: at(20_000) } } }, now), 20);
  assert.equal(snapshotTtlSeconds({ pending: { a: { status: 'COVERAGE_PARTIAL', chinaCoveragePendingUntil: at(12_000) } } }, now), 12);
  // Rollout deadline, which only counts on a ROLLOUT_PENDING entry.
  assert.equal(snapshotTtlSeconds({ checks: { a: { status: 'ROLLOUT_PENDING', rolloutPendingUntil: at(10_000) } } }, now), 10);
  // Compact shape: deadlines live under `summary`, because a graced check is OK
  // and therefore absent from `problems` entirely.
  assert.equal(snapshotTtlSeconds({ problems: {}, summary: { contentFreshnessPendingUntil: { a: at(25_000) } } }, now), 25);
  // The EARLIEST wins across shapes and sources.
  assert.equal(
    snapshotTtlSeconds({
      checks: { a: { status: 'ROLLOUT_PENDING', rolloutPendingUntil: at(40_000) }, b: { status: 'OK', contentFreshnessPendingUntil: at(15_000) } },
      summary: { contentFreshnessPendingUntil: { b: at(15_000), c: at(50_000) } },
    }, now),
    15,
  );
  // Beyond the base TTL the base TTL still caps it.
  assert.equal(snapshotTtlSeconds({ checks: { a: { status: 'OK', contentFreshnessPendingUntil: at(600_000) } } }, now), 60);
});

test('stale-content grace invalidates full and compact snapshots at the exact deadline', () => {
  const now = Date.parse('2026-09-03T12:00:00.000Z');
  const deadline = new Date(now).toISOString();
  const full = {
    checks: { temporalAnomalies: { status: 'STALE_CONTENT', staleContentGraceUntil: deadline } },
  };
  const compact = {
    problems: {},
    pending: { temporalAnomalies: { status: 'STALE_CONTENT', staleContentGraceUntil: deadline } },
  };

  assert.equal(hasExpiredActivationGrace(full, now - 1), false);
  assert.equal(hasExpiredActivationGrace(compact, now - 1), false);
  assert.equal(hasExpiredActivationGrace(full, now), true);
  assert.equal(hasExpiredActivationGrace(compact, now), true);
});

test('China decision pending invalidates full and compact snapshots at the exact deadline', () => {
  const now = Date.parse('2026-09-08T17:15:00.000Z');
  const deadline = new Date(now).toISOString();
  const full = {
    checks: { chinaDecisionSignals: { status: 'COVERAGE_PARTIAL', chinaCoveragePendingUntil: deadline } },
  };
  const compact = {
    problems: {},
    pending: { chinaDecisionSignals: { status: 'COVERAGE_PARTIAL', chinaCoveragePendingUntil: deadline } },
  };

  assert.equal(hasExpiredActivationGrace(full, now - 1), false);
  assert.equal(hasExpiredActivationGrace(compact, now - 1), false);
  assert.equal(hasExpiredActivationGrace(full, now), true);
  assert.equal(hasExpiredActivationGrace(compact, now), true);
});

test('snapshot TTL floors rather than rounds, so the key dies before the deadline', () => {
  const now = Date.parse('2026-08-03T12:00:00.000Z');
  // 30.9s away must be 30, never 31 — a key that outlives its own deadline is
  // the exact thing this is preventing.
  assert.equal(
    snapshotTtlSeconds({ checks: { a: { status: 'OK', contentFreshnessPendingUntil: new Date(now + 30_900).toISOString() } } }, now),
    30,
  );
});

test('a malformed or already-passed deadline collapses the TTL to its floor', () => {
  const now = Date.parse('2026-08-03T12:00:00.000Z');
  const cases = [
    ['unparseable', 'not-a-date'],
    ['non-string', 12345],
    ['null', null],
    ['already expired', new Date(now - 60_000).toISOString()],
  ];
  for (const [label, value] of cases) {
    assert.equal(
      snapshotTtlSeconds({ checks: { a: { status: 'OK', contentFreshnessPendingUntil: value } } }, now),
      1,
      `${label} must evict fast, not pin a snapshot every reader will refuse`,
    );
    assert.equal(
      snapshotTtlSeconds({ summary: { contentFreshnessPendingUntil: { a: value } } }, now),
      1,
      `${label} must behave identically on the compact shape`,
    );
    const pending = { pending: { a: { status: 'STALE_CONTENT', staleContentGraceUntil: value } }, problems: {} };
    assert.equal(snapshotTtlSeconds(pending, now), 1, `${label} must expire pending entries too`);
    assert.equal(hasExpiredActivationGrace(pending, now), true);
  }
});

// ── Stale-content grace, end to end through handleHealth (#7577 review) ──
//
// The grace helpers are unit-tested next door. These tests exist because those
// unit tests would ALL still pass if the wiring in handleHealth were deleted:
// nothing else proves the claim pipeline is issued, that its reply reaches the
// response, or that a failed claim falls back to a plain warning.

const GRACE_STATE_KEY = __testing__.STALE_CONTENT_GRACE_STATE_KEY;
const GRACE_MS = __testing__.STALE_CONTENT_GRACE_MS;
const TEMPORAL_META_KEY = 'seed-meta:temporal:anomalies';

// A registry sweep where exactly one source has fresh seeder metadata but no
// usable item timestamp — the undatable STALE_CONTENT shape.
function sweepFetch({
  graceStore = new Map(),
  onCommands = () => {},
  failGraceClaim = false,
  chinaCoverageSummary,
  chinaDecisionMeta,
  incidentAlerts = null,
  seedMeta = {},
} = {}) {
  return async (_url, init) => {
    const { commands, encodeResults } = decodeHealthPipeline(init.body);
    onCommands(commands);

    if (failGraceClaim && commands.some(([op]) => op === 'HSETNX')) {
      return new Response('upstream exploded', { status: 500 });
    }

    const results = commands.map((command) => {
      const [op, key, field, value] = command;
      if (op === 'STRLEN') return { result: 100 };
      if (op === 'LLEN') return { result: 1 };
      if (op === 'EXISTS') return { result: 0 };
      if (op === 'HSETNX') {
        if (graceStore.has(field)) return { result: 0 };
        graceStore.set(field, value);
        return { result: 1 };
      }
      if (op === 'HGET') return { result: graceStore.get(field) ?? null };
      if (op === 'HDEL') return { result: 1 };
      if (op === 'PEXPIRE') return { result: 1 };
      if (op === 'GET' && String(key).endsWith('health:failure-log-sig')) return { result: null };
      if (op === 'GET' && String(key).endsWith(__testing__.HEALTH_INCIDENT_ALERTS_KEY)) {
        return incidentAlerts === INCIDENT_ALERTS_UNREADABLE ? { error: 'ERR unreachable' } : { result: incidentAlerts };
      }
      if (op === 'GET' && Object.hasOwn(seedMeta, key)) return { result: JSON.stringify(seedMeta[key]) };
      if (op === 'GET' && key === TEMPORAL_META_KEY) {
        return {
          result: JSON.stringify({
            fetchedAt: Date.now() - 4 * 60 * 1000,
            recordCount: 12,
            newestItemAt: null,
            maxContentAgeMin: 2880,
          }),
        };
      }
      if (op === 'GET' && key === CHINA_COVERAGE_SUMMARY_KEY && chinaCoverageSummary) {
        return { result: JSON.stringify(chinaCoverageSummary) };
      }
      if (op === 'GET'
        && key === 'seed-meta:intelligence:china-decision-signals'
        && chinaDecisionMeta) {
        return { result: JSON.stringify(chinaDecisionMeta) };
      }
      if (op === 'GET') {
        return { result: JSON.stringify({ fetchedAt: Date.now(), recordCount: 1 }) };
      }
      return { result: 'OK' };
    });
    return new Response(JSON.stringify(encodeResults(results)), { status: 200 });
  };
}

const INCIDENT_ALERTS_UNREADABLE = Symbol('unreadable');

async function sweepCompactBody(fetchImpl) {
  globalThis.fetch = fetchImpl;
  const response = await handler(new Request('https://api.worldmonitor.app/api/health?compact=1'));
  return response.json();
}

function chinaCorporateCoverageSummary(now, degradedStreak) {
  const problems = [{
    id: 'market.china-corporate-disclosures',
    status: 'degraded',
    reasonCodes: ['CHINA_COVERAGE_PARTIAL'],
  }];
  return {
    schemaVersion: 1,
    countryCode: 'CN',
    status: 'degraded',
    evaluatedAt: new Date(now - 60_000).toISOString(),
    counts: {
      total: 1,
      launched: 1,
      planned: 0,
      blocked: 0,
      healthy: 0,
      degraded: 1,
      unavailable: 0,
    },
    entries: problems.map((problem) => ({ ...problem, launchStatus: 'launched' })),
    degradedStreak,
    degradedProblemKey: JSON.stringify(problems),
    lastHealthyAt: now - 16 * 60_000,
  };
}

function chinaCorporateDecisionMeta(now, withLastSuccess = false) {
  const unavailableGroups = [{
    id: 'corporate-disclosures',
    unavailableCause: 'upstream_unavailable',
  }];
  return {
    fetchedAt: now - 60_000,
    recordCount: 5,
    groupStates: {
      macro: 'available',
      'policy-enforcement': 'available',
      'cross-strait-activity': 'available',
      'corporate-disclosures': 'unavailable',
      'corridor-conditions': 'available',
      'activity-nowcast': 'available',
    },
    groupCounts: {
      populated: 5,
      partial: 0,
      stale: 0,
      unavailable: 1,
      healthyQuiet: 0,
      operationallyCovered: 5,
    },
    unavailableCauses: { 'corporate-disclosures': 'upstream_unavailable' },
    ...(withLastSuccess ? {
      lastDecisionCoverageSuccessAt: now - 16 * 60_000,
    } : {}),
  };
}

function chinaDecisionFailureSnapshot(generatedAt) {
  const groupIds = [
    'macro',
    'policy-enforcement',
    'cross-strait-activity',
    'corporate-disclosures',
    'corridor-conditions',
    'activity-nowcast',
  ];
  return {
    generatedAt: new Date(generatedAt).toISOString(),
    groups: groupIds.map((id) => ({
      id,
      state: id === 'corporate-disclosures' ? 'unavailable' : 'available',
      metadata: id === 'corporate-disclosures'
        ? { unavailableCause: 'upstream_unavailable' }
        : {},
    })),
  };
}

function chinaHealthyCoverageSummary(now) {
  return {
    schemaVersion: 1,
    countryCode: 'CN',
    status: 'healthy',
    evaluatedAt: new Date(now).toISOString(),
    counts: {
      total: 1,
      launched: 1,
      planned: 0,
      blocked: 0,
      healthy: 1,
      degraded: 0,
      unavailable: 0,
    },
    entries: [{
      id: 'market.china-corporate-disclosures',
      launchStatus: 'launched',
      status: 'healthy',
      reasonCodes: [],
    }],
    degradedStreak: 0,
    degradedProblemKey: null,
    lastHealthyAt: now,
  };
}

test('producer evidence stays non-blocking through health until the three-hour boundary', async () => {
  const lastSuccessAt = Date.parse('2026-09-08T12:00:00.000Z');
  const failureAt = lastSuccessAt + 15 * 60_000;
  const deadline = lastSuccessAt + CHINA_DECISION_SIGNALS_PENDING_MS;
  const failure = nextChinaDecisionCoverageFailure(
    chinaDecisionFailureSnapshot(failureAt),
    {
      fetchedAt: lastSuccessAt,
      recordCount: 6,
      groupStates: {
        macro: 'available',
        'policy-enforcement': 'available',
        'cross-strait-activity': 'available',
        'corporate-disclosures': 'available',
        'corridor-conditions': 'available',
        'activity-nowcast': 'available',
      },
      unavailableCauses: {},
    },
    failureAt,
  );
  const seedMeta = {
    ...chinaCorporateDecisionMeta(failureAt),
    fetchedAt: failureAt,
    ...failure,
  };

  Date.now = () => deadline - 1;
  const pendingBody = await sweepCompactBody(sweepFetch({
    chinaCoverageSummary: chinaHealthyCoverageSummary(deadline - 1),
    chinaDecisionMeta: seedMeta,
  }));
  assert.ok(pendingBody.pending?.chinaDecisionSignals);
  assert.equal(pendingBody.problems?.chinaDecisionSignals, undefined);

  Date.now = () => deadline;
  const warningBody = await sweepCompactBody(sweepFetch({
    chinaCoverageSummary: chinaHealthyCoverageSummary(deadline),
    chinaDecisionMeta: seedMeta,
  }));
  assert.equal(warningBody.problems?.chinaDecisionSignals?.status, 'COVERAGE_PARTIAL');
  assert.notEqual(warningBody.dataStatus, 'OK');
});

test('handleHealth keeps repeated producer-owned China failures pending for three hours', async () => {
  const now = Date.parse('2026-09-08T16:01:57.702Z');
  Date.now = () => now;
  const pipelines = [];
  const body = await sweepCompactBody(sweepFetch({
    chinaCoverageSummary: chinaCorporateCoverageSummary(now, 4),
    chinaDecisionMeta: chinaCorporateDecisionMeta(now, 12),
    onCommands: (commands) => pipelines.push(commands),
  }));
  const write = pipelines.flat().find(
    ([op, key]) => op === 'SET' && key === HEALTH_SNAPSHOT_KEY,
  );
  const stored = JSON.parse(write[2]);
  const deadline = new Date(now - 16 * 60_000 + CHINA_DECISION_SIGNALS_PENDING_MS).toISOString();

  assert.deepEqual(body.pending?.chinaDecisionSignals, {
    status: 'COVERAGE_PARTIAL',
    chinaCoveragePendingUntil: deadline,
  });
  assert.equal(body.problems?.chinaDecisionSignals, undefined);
  assert.equal(
    stored.checks.chinaDecisionSignals.decisionGroups.coverageLastSuccessAt,
    now - 16 * 60_000,
  );
  assert.equal(stored.checks.chinaDecisionSignals.chinaCoveragePendingUntil, deadline);
});

test('handleHealth keeps both China diagnoses pending for the same wall-clock window', async () => {
  const now = Date.parse('2026-09-08T16:01:57.702Z');
  Date.now = () => now;
  const decisionMeta = chinaCorporateDecisionMeta(now, 12);

  const run = async (degradedStreak) => {
    const pipelines = [];
    const body = await sweepCompactBody(sweepFetch({
      chinaCoverageSummary: chinaCorporateCoverageSummary(now, degradedStreak),
      chinaDecisionMeta: decisionMeta,
      onCommands: (commands) => pipelines.push(commands),
    }));
    const write = pipelines.flat().find(
      ([op, key]) => op === 'SET' && key === HEALTH_SNAPSHOT_KEY,
    );
    return { body, stored: JSON.parse(write[2]) };
  };

  const first = await run(1);
  const deadline = new Date(
    now - 16 * 60_000 + CHINA_DECISION_SIGNALS_PENDING_MS,
  ).toISOString();
  assert.deepEqual(first.body.pending?.chinaDecisionSignals, {
    status: 'COVERAGE_PARTIAL',
    chinaCoveragePendingUntil: deadline,
  });
  assert.equal(first.body.problems?.chinaDecisionSignals, undefined);
  assert.equal(first.body.pending?.chinaCoverage?.status, 'CHINA_DEGRADED');
  assert.equal(first.stored.checks.chinaDecisionSignals.chinaCoveragePendingUntil, deadline);

  const repeated = await run(2);
  assert.deepEqual(repeated.body.pending?.chinaDecisionSignals, first.body.pending?.chinaDecisionSignals);
  assert.equal(repeated.body.problems?.chinaDecisionSignals, undefined);
  assert.equal(repeated.body.pending?.chinaCoverage?.status, 'CHINA_DEGRADED');
  assert.equal(repeated.stored.checks.chinaDecisionSignals.chinaCoveragePendingUntil, deadline);

  const third = await run(3);
  assert.deepEqual(third.body.pending?.chinaDecisionSignals, first.body.pending?.chinaDecisionSignals);
  assert.equal(third.body.pending?.chinaCoverage?.status, 'CHINA_DEGRADED');

  const fourth = await run(4);
  assert.deepEqual(fourth.body.pending?.chinaDecisionSignals, first.body.pending?.chinaDecisionSignals);
  assert.equal(fourth.body.problems?.chinaDecisionSignals, undefined);
  assert.equal(fourth.body.pending?.chinaCoverage?.status, 'CHINA_DEGRADED');
  assert.equal(fourth.stored.checks.chinaDecisionSignals.chinaCoveragePendingUntil, deadline);
  assert.equal(fourth.body.summary.warn, first.body.summary.warn);
});

test('handleHealth claims, publishes, and reuses one stale-content deadline', async () => {
  const graceStore = new Map();
  const pipelines = [];
  const body = await sweepCompactBody(sweepFetch({
    graceStore,
    onCommands: (c) => pipelines.push(c),
  }));

  const claim = pipelines.find((commands) => commands.some(([op]) => op === 'HSETNX'));
  assert.ok(claim, 'the sweep must actually issue the grace claim');
  assert.deepEqual(
    claim.filter(([op]) => op === 'HSETNX').map(([, key, field]) => [key, field]),
    [[GRACE_STATE_KEY, 'temporalAnomalies']],
  );
  // The hash must carry a lifetime, or a retired registry name leaks forever.
  assert.ok(
    claim.some(([op, key]) => op === 'PEXPIRE' && key === GRACE_STATE_KEY),
    'the claim pipeline must refresh the hash TTL',
  );
  // The recovery clear is dispatched separately so it never blocks the response.
  assert.ok(
    !claim.some(([op]) => op === 'HDEL'),
    'cleanup must not ride along in the awaited claim pipeline',
  );

  const problem = body.pending?.temporalAnomalies;
  assert.equal(problem?.status, 'STALE_CONTENT');
  assert.equal(body.problems?.temporalAnomalies, undefined);
  assert.equal(problem.staleContentGraceUntil, new Date(Number(graceStore.get('temporalAnomalies'))).toISOString());
  assert.equal(body.summary.staleContent, 1, 'the diagnosis stays counted');
  assert.equal(body.summary.pending, 1, 'active grace is counted separately');
  const storedFull = JSON.parse(pipelines.flat().find(([op, key]) => op === 'SET' && key === HEALTH_SNAPSHOT_KEY)[2]);
  assert.deepEqual(storedFull.summary, body.summary, 'full and compact summaries agree');
  assert.deepEqual(storedFull.checks.temporalAnomalies, problem, 'full checks retain the raw diagnosis');
  // The graced entry is counted in `ok`, not `warn` — measured against the same
  // sweep with the claim failing, so this compares like with like rather than
  // against a hand-written expectation about the rest of the mock registry.
  const strict = await sweepCompactBody(sweepFetch({ failGraceClaim: true }));
  assert.equal(
    body.summary.warn,
    strict.summary.warn - 1,
    'grace must move exactly this one entry out of the warning bucket',
  );
  assert.equal(body.summary.staleContent, strict.summary.staleContent, 'the census is unchanged either way');

  // A later sweep must READ BACK the same anchor, never mint a new one.
  const pinned = graceStore.get('temporalAnomalies');
  const second = await sweepCompactBody(sweepFetch({ graceStore }));
  assert.equal(graceStore.get('temporalAnomalies'), pinned, 'HSETNX must not overwrite the anchor');
  assert.equal(
    second.pending?.temporalAnomalies?.staleContentGraceUntil,
    new Date(Number(pinned)).toISOString(),
  );
});

test('handleHealth falls back to a plain warning when the grace claim fails', async () => {
  // redisPipeline resolves null rather than throwing on every failure shape, so
  // the real fail-closed guard is parseStaleContentGraceUntil refusing a reply
  // that is not a well-formed array. Prove it end to end.
  const body = await sweepCompactBody(sweepFetch({ failGraceClaim: true }));

  const problem = body.problems?.temporalAnomalies;
  assert.equal(problem?.status, 'STALE_CONTENT');
  assert.equal(
    problem.staleContentGraceUntil,
    undefined,
    'an unreadable deadline must not soften anything',
  );
  assert.equal(body.summary.staleContent, 1);
  assert.ok(body.summary.warn >= 1, 'the entry counts as a warning when grace cannot be proven');
});

test('handleHealth serves a graced snapshot until its deadline, then sweeps again', async () => {
  const now = Date.parse('2026-09-03T12:00:00.000Z');
  Date.now = () => now;

  const graced = {
    status: 'HEALTHY',
    summary: { total: 1, ok: 1, warn: 0, onDemandWarn: 0, staleContent: 1, crit: 0 },
    checkedAt: new Date(now - 1000).toISOString(),
    pending: {
      temporalAnomalies: {
        status: 'STALE_CONTENT',
        staleContentGraceUntil: new Date(now + 60_000).toISOString(),
      },
    },
  };

  let sweeps = 0;
  globalThis.fetch = async (_url, init) => {
    const { commands, encodeResults } = decodeHealthPipeline(init.body);
    if (commands.some(([op]) => op === 'STRLEN' || op === 'LLEN')) sweeps++;
    if (commands.length === 1 && commands[0][0] === 'GET' && commands[0][1] === HEALTH_COMPACT_SNAPSHOT_KEY) {
      return new Response(JSON.stringify([{ result: JSON.stringify(graced) }]), { status: 200 });
    }
    return new Response(JSON.stringify(commands.map(() => ({ result: 'OK' }))), { status: 200 });
  };

  const served = await (await handler(new Request('https://api.worldmonitor.app/api/health?compact=1'))).json();
  assert.equal(served.checkedAt, graced.checkedAt, 'inside the window the cached verdict is reused');
  assert.deepEqual(served.pending, graced.pending);
  assert.equal(served.problems, undefined);
  assert.equal(sweeps, 0, 'no sweep while the published grace is still live');

  // At the exact deadline the cached verdict is no longer servable.
  graced.pending.temporalAnomalies.staleContentGraceUntil = new Date(now).toISOString();
  await handler(new Request('https://api.worldmonitor.app/api/health?compact=1'));
  assert.equal(sweeps, 1, 'an expired grace must force a fresh sweep, not serve a stale ok');
});

// ── Health is the only source of ingestion truth (dataStatus + incidents) ──

test('dataStatus is the strict data verdict and never contains the uptime keyword', () => {
  const { dataStatusFromSummary } = __testing__;
  assert.equal(dataStatusFromSummary({ warn: 0, crit: 0 }), 'OK');
  assert.equal(dataStatusFromSummary({ warn: 2, crit: 0 }), 'DEGRADED');
  assert.equal(dataStatusFromSummary({ warn: 2, crit: 1 }), 'CRITICAL');
  for (const value of ['OK', 'DEGRADED', 'CRITICAL']) assert.doesNotMatch(value, /HEALTHY/);
});

test('a contained warning keeps availability HEALTHY but reports dataStatus DEGRADED', () => {
  const body = __testing__.healthResponseBody({
    status: 'HEALTHY',
    summary: { total: 100, ok: 99, warn: 1, containedWarn: 1, onDemandWarn: 0, crit: 0 },
    checkedAt: new Date(0).toISOString(),
    checks: { ttcAlerts: { status: 'STALE_SEED', records: 68, seedAgeMin: 160, maxStaleMin: 30 } },
  }, true);
  assert.equal(body.status, 'HEALTHY');
  assert.equal(body.dataStatus, 'DEGRADED');
  assert.equal(body.problems.ttcAlerts.status, 'STALE_SEED');
});

test('pendingIncidentKeys and nextAlertedIncidents keep only accepted, still-active incidents', () => {
  const { pendingIncidentKeys, nextAlertedIncidents } = __testing__;
  const current = ['a:STALE_SEED', 'b:SEED_ERROR'];
  assert.deepEqual(pendingIncidentKeys(null, current), current, 'nothing reported yet');
  assert.deepEqual(pendingIncidentKeys('["a:STALE_SEED","b:SEED_ERROR"]', current), [], 'a reported incident is quiet');
  assert.deepEqual(pendingIncidentKeys('["a:SEED_ERROR"]', current), current, 'a changed status is a new incident');
  assert.deepEqual(pendingIncidentKeys('not json', current), current, 'callers gate corrupt records first');
  assert.deepEqual(
    nextAlertedIncidents('["a:STALE_SEED","gone:EMPTY"]', current, []),
    ['a:STALE_SEED'],
    'a recovered source leaves the record so a recurrence alerts again',
  );
  assert.deepEqual(nextAlertedIncidents('[]', current, ['b:SEED_ERROR']), ['b:SEED_ERROR'], 'only accepted deliveries are recorded');
});

// WORLDMONITOR-1DQ: Tanzania's ministry posted no wholesale price sheet for 14
// days, one day past the source's freshness limit, and that opened a Sentry
// issue. A government publication running late is the publisher's schedule,
// not a fault we can fix. The panel already labels it stale; Sentry waits a
// month past the limit, when the source may really have stopped.
test('a late government food-price release stays out of Sentry for a month past its limit', () => {
  const { isReportableIncident, GOVERNMENT_RELEASE_INCIDENT_GRACE_MIN } = __testing__;
  const DAY_MIN = 1_440;
  assert.equal(GOVERNMENT_RELEASE_INCIDENT_GRACE_MIN, 30 * DAY_MIN);
  const limit = 14 * DAY_MIN;
  const staleBy = (overMin) => ({
    foodPricesMit: { status: 'STALE_CONTENT', records: 952, contentAgeMin: limit + overMin, maxContentAgeMin: limit },
  });

  assert.equal(isReportableIncident('foodPricesMit:STALE_CONTENT', staleBy(180)), false, 'the 1DQ case: 3 h late');
  assert.equal(isReportableIncident('foodPricesMit:STALE_CONTENT', staleBy(30 * DAY_MIN)), false, 'exactly a month late');
  assert.equal(isReportableIncident('foodPricesMit:STALE_CONTENT', staleBy(30 * DAY_MIN + 1)), true, 'more than a month late');

  // No content age means no date could be read, which points at our parser.
  assert.equal(isReportableIncident('foodPricesMit:STALE_CONTENT', {
    foodPricesMit: { status: 'STALE_CONTENT', records: 0, maxContentAgeMin: limit },
  }), true);
  // A future-dated item reads STALE_CONTENT with a negative age: bad data, not lateness.
  assert.equal(isReportableIncident('foodPricesMit:STALE_CONTENT', {
    foodPricesMit: { status: 'STALE_CONTENT', records: 952, contentAgeMin: -90, maxContentAgeMin: limit },
  }), true);
  // A dead seeder or a failed fetch is ours to fix and reports at once.
  assert.equal(isReportableIncident('foodPricesMit:STALE_SEED', {
    foodPricesMit: { status: 'STALE_SEED', records: 952, seedAgeMin: 5_000, maxStaleMin: 4_320 },
  }), true);
  assert.equal(isReportableIncident('foodPricesMit:SEED_ERROR', { foodPricesMit: { status: 'SEED_ERROR' } }), true);
  // Fast feeds keep the immediate alarm: a frozen live feed is a real fault.
  assert.equal(isReportableIncident('temporalAnomalies:STALE_CONTENT', {
    temporalAnomalies: { status: 'STALE_CONTENT', records: 10, contentAgeMin: 200, maxContentAgeMin: 120 },
  }), true);
});

test('every food-price source gets the government release grace', () => {
  const { GOVERNMENT_RELEASE_KEYS, SEED_META } = __testing__;
  const sources = JSON.parse(readFileSync(new URL('../scripts/shared/food-price-sources.json', import.meta.url), 'utf8')).filter((source) => !source.parkedIssue);
  const graced = [...GOVERNMENT_RELEASE_KEYS].map((name) => SEED_META[name]?.key).sort();
  assert.deepEqual(graced, sources.map((source) => `seed-meta:economic:food-prices-${source.id}`).sort());
});

test('handleHealth holds a late government release back from Sentry, then reports it once it is a month late', async () => {
  const limitMin = 14 * 1_440;
  // The alert record carries from sweep to sweep, as in production: a held-back
  // incident recorded as alerted would never report once its grace ran out.
  let incidentAlerts = null;
  const sweep = async (overMin) => {
    const captures = [];
    globalThis.fetch = sweepFetch({
      incidentAlerts,
      onCommands: (commands) => {
        for (const [op, key, value] of commands) {
          if (op === 'SET' && String(key).endsWith(__testing__.HEALTH_INCIDENT_ALERTS_KEY)) incidentAlerts = value;
        }
      },
      seedMeta: {
        'seed-meta:economic:food-prices-mit': {
          fetchedAt: Date.now() - 60_000,
          recordCount: 952,
          newestItemAt: Date.now() - (limitMin + overMin) * 60_000,
          maxContentAgeMin: limitMin,
        },
      },
    });
    const response = await handleHealth(new Request('https://api.worldmonitor.app/api/health?compact=1'), undefined, {
      captureIncident: async (error, opts) => { captures.push(opts.tags); return true; },
    });
    const body = await response.json();
    return { body, mit: captures.filter((tags) => tags.health_source === 'foodPricesMit'), total: captures.length };
  };

  // Past the 3 h stale-content grace, so health reports it, but well inside a month.
  const late = await sweep(6 * 60);
  assert.equal(late.body.problems.foodPricesMit?.status, 'STALE_CONTENT', 'health still shows the late release');
  assert.deepEqual(late.mit, [], 'Sentry does not hear about it');
  assert.ok(late.total > 0, 'other incidents in the same sweep still report');
  assert.equal(JSON.parse(incidentAlerts).includes('foodPricesMit:STALE_CONTENT'), false, 'and it is not recorded as alerted');

  const gone = await sweep(31 * 1_440);
  assert.equal(gone.body.problems.foodPricesMit?.status, 'STALE_CONTENT');
  assert.deepEqual(gone.mit, [{ health_source: 'foodPricesMit', health_status: 'STALE_CONTENT' }], 'a month past the limit, it reports');
});

test('a source that starts needing the owner alerts again, once per cause', async () => {
  // #13287: the accepted record held only `xFeed:SEED_ERROR`, so a transient
  // failure, or an outage older than the deploy, hid the billing alert.
  let incidentAlerts = null;
  const sweep = async (errorCode) => {
    const captures = [];
    globalThis.fetch = sweepFetch({
      incidentAlerts,
      onCommands: (commands) => {
        for (const [op, key, value] of commands) {
          if (op === 'SET' && String(key).endsWith(__testing__.HEALTH_INCIDENT_ALERTS_KEY)) incidentAlerts = value;
        }
      },
      seedMeta: {
        'seed-meta:intelligence:x-feed:v1': {
          fetchedAt: Date.now() - 60_000, recordCount: 200,
          sourceState: errorCode ? 'degraded' : 'ok', ...(errorCode ? { errorCode } : {}),
        },
      },
    });
    await handleHealth(new Request('https://api.worldmonitor.app/api/health?compact=1'), undefined, {
      captureIncident: async (_error, opts) => { captures.push(opts); return true; },
    });
    return captures.filter((c) => c.tags.health_source === 'xFeed').map((c) => c.level);
  };

  assert.deepEqual(await sweep('X_HTTP_TRANSIENT'), ['warning']);
  assert.deepEqual(await sweep('X_CREDITS_EXHAUSTED'), ['error'], 'an accepted warning must not hide the billing alert');
  assert.deepEqual(await sweep('X_CREDITS_EXHAUSTED'), [], 'the same cause stays quiet');
  assert.deepEqual(await sweep('X_AUTH_FAILED'), ['error'], 'a different cause needs a different action');
  assert.deepEqual(await sweep(null), []);
  assert.deepEqual(await sweep('X_AUTH_FAILED'), ['error'], 'a recurrence after recovery alerts again');
});

test('wildfire incidents distinguish retained source data from unavailable source data', async () => {
  const now = Date.now();
  const lastSuccessAt = now - 40 * 60_000;
  const firstFailureAt = now - 30 * 60_000;
  const retainedUntil = lastSuccessAt + 3 * 60 * 60_000;
  for (const mode of ['retained', 'expired', 'legacy', 'malformed']) {
    const retained = mode !== 'expired';
    const snapshot = {
      fetchedAt: retained ? lastSuccessAt : null,
      firstFailureAt,
      retainedUntil: retained ? retainedUntil : null,
      lastAttemptAt: now - 60_000,
      consecutiveFailures: retained ? 3 : 18,
      fireDetections: retained ? [{ id: 'cwfis:one' }, { id: 'cwfis:two' }] : [],
    };
    const { freshnessMetaPatch } = canadianWildfireAfterPublish({
      _firmsState: 'ok', _bcState: 'ok', _cwfisState: 'failed', _cwfisSnapshot: snapshot,
    });
    freshnessMetaPatch.sourceHealth.cwfis.providerResponse = 'must not reach public health or Sentry';
    if (mode === 'legacy') delete freshnessMetaPatch.sourceHealth.cwfis.retainedRecordCount;
    if (mode === 'malformed') freshnessMetaPatch.sourceHealth.cwfis.retainedRecordCount = '2';
    const expected = { cwfis: {
      lastSuccessAt: retained ? lastSuccessAt : null,
      firstFailureAt,
      retainedUntil: retained ? retainedUntil : null,
      retainedRecordCount: mode === 'legacy' || mode === 'malformed' ? null : retained ? 2 : 0,
    } };
    const captures = [];
    globalThis.fetch = sweepFetch({ seedMeta: {
      'seed-meta:wildfire:fires': { fetchedAt: now, recordCount: 100, ...freshnessMetaPatch },
    } });
    const response = await handleHealth(new Request('https://api.worldmonitor.app/api/health?compact=1'), undefined, {
      captureIncident: async (_error, opts) => { captures.push(opts); return true; },
    });
    const body = await response.json();
    assert.equal(body.problems.wildfires.status, 'SEED_ERROR');
    assert.deepEqual(body.problems.wildfires.sourceHealth, expected);
    const wildfire = captures.filter((capture) => capture.tags.health_source === 'wildfires');
    assert.equal(wildfire.length, 1);
    assert.deepEqual(wildfire[0].extra.sourceHealth, expected);
  }
});

test('a source incident carries the diagnostics that say why it fired', async () => {
  const { reportSourceIncident } = __testing__;
  const report = async (key, checks) => {
    let extra;
    await reportSourceIncident(key, checks, undefined, async (_error, opts) => { extra = opts.extra; return true; });
    return extra;
  };
  // WORLDMONITOR-1D6: CHINA_DEGRADED arrived with no extras at all, so the
  // failing China entry and its reason codes were unrecoverable.
  const problems = [{ id: 'cn-customs', status: 'degraded', reasonCodes: ['COVERAGE_BELOW_FLOOR'] }];
  const china = await report('chinaCoverage:CHINA_DEGRADED', {
    chinaCoverage: { status: 'CHINA_DEGRADED', chinaStatus: 'degraded', counts: { healthy: 11, degraded: 1 }, problems, degradedStreak: 3 },
  });
  assert.deepEqual(china.problems, problems);
  assert.deepEqual(china.counts, { healthy: 11, degraded: 1 });
  assert.equal(china.chinaStatus, 'degraded');
  assert.equal(china.degradedStreak, 3);

  // WORLDMONITOR-1DF: COVERAGE_PARTIAL has several causes; the floor and the
  // count that missed it must both be on the event.
  const partial = await report('demographicsCapability:COVERAGE_PARTIAL', {
    demographicsCapability: { status: 'COVERAGE_PARTIAL', records: 229, minRecordCount: 230, seedAgeMin: 1, poolCounts: { a: 1 }, minPoolCounts: { a: 2 } },
  });
  assert.deepEqual(partial, { records: 229, seedAgeMin: 1, minRecordCount: 230, poolCounts: { a: 1 }, minPoolCounts: { a: 2 } });

  // An oversized diagnostic is cut to a bounded string, not dropped or sent whole.
  const huge = await report('x:COVERAGE_PARTIAL', { x: { status: 'COVERAGE_PARTIAL', coverage: { countries: 'Z'.repeat(20_000) } } });
  assert.equal(typeof huge.coverage, 'string');
  assert.ok(huge.coverage.length <= 4_100, `coverage ${huge.coverage.length}`);
  assert.match(huge.coverage, /…\[truncated\]$/);
  // Strings are capped too: degradedProblemKey serializes the China problems.
  const hugeKey = await report('chinaCoverage:CHINA_DEGRADED', { chinaCoverage: { status: 'CHINA_DEGRADED', degradedProblemKey: 'k'.repeat(20_000) } });
  assert.ok(hugeKey.degradedProblemKey.length <= 4_100, `key ${hugeKey.degradedProblemKey.length}`);
  assert.match(hugeKey.degradedProblemKey, /…\[truncated\]$/);

  // Causes set after classification by the composers.
  const transits = await report('chokepointTransits:COVERAGE_PARTIAL', {
    chokepointTransits: { status: 'COVERAGE_PARTIAL', records: 13, missingMeasurable: ['hormuz', 'bab-el-mandeb'] },
  });
  assert.deepEqual(transits.missingMeasurable, ['hormuz', 'bab-el-mandeb']);
  const risk = await report('riskScores:COVERAGE_PARTIAL', {
    riskScores: { status: 'COVERAGE_PARTIAL', ciiInputs: { valid: true, unfedFamilies: ['news'], dead: [] }, readModelReady: false },
  });
  assert.deepEqual(risk.ciiInputs, { valid: true, unfedFamilies: ['news'], dead: [] });
  assert.equal(risk.readModelReady, false);
  const vuln = await report('v:COVERAGE_PARTIAL', { v: { status: 'COVERAGE_PARTIAL', requiredVulnerabilityCoverage: { lng: 0.8 } } });
  assert.deepEqual(vuln.requiredVulnerabilityCoverage, { lng: 0.8 });
});

test('handleHealth reports each incident until Sentry accepts it, then stays quiet', async () => {
  const sweep = async (incidentAlerts, accepted = () => true) => {
    const captures = [];
    let record;
    globalThis.fetch = sweepFetch({
      incidentAlerts,
      onCommands: (commands) => {
        for (const [op, key, value] of commands) {
          if (op === 'SET' && String(key).endsWith(__testing__.HEALTH_INCIDENT_ALERTS_KEY)) record = value;
        }
      },
    });
    const response = await handleHealth(
      new Request('https://api.worldmonitor.app/api/health?compact=1'),
      undefined,
      {
        captureIncident: async (error, opts) => {
          captures.push({ message: error.message, ...opts });
          return accepted(opts.tags.health_source);
        },
      },
    );
    return { body: await response.json(), captures, record };
  };

  const first = await sweep(null);
  assert.notEqual(first.body.dataStatus, 'OK');
  const alerted = JSON.parse(first.record);
  assert.ok(alerted.length > 0);
  assert.equal(first.captures.length, alerted.length, 'every active problem is reported once');
  const [incident] = first.captures;
  const { health_source: source, health_status: status } = incident.tags;
  assert.ok(alerted.includes(`${source}:${status}`));
  assert.equal(incident.level, 'warning');
  assert.deepEqual(incident.fingerprint, ['health-source-incident', source, status]);
  assert.equal(incident.message, `Health source incident: ${source} ${status}`);

  const repeat = await sweep(first.record);
  assert.equal(repeat.captures.length, 0, 'an accepted incident must not re-alert');

  const unreadable = await sweep(INCIDENT_ALERTS_UNREADABLE);
  assert.equal(unreadable.captures.length, 0, 'an unreadable record cannot prove anything is new');
  assert.equal(unreadable.record, undefined, 'and must not be overwritten');
  for (const corrupt of ['not json', '{"a":1}', '[1,2]']) {
    const result = await sweep(corrupt);
    assert.equal(result.captures.length, 0, `a corrupt record (${corrupt}) must not re-alert accepted incidents`);
    assert.equal(result.record, undefined, 'and must not be overwritten');
  }

  const withoutSource = JSON.stringify(alerted.filter((key) => key !== `${source}:${status}`));
  const failed = await sweep(withoutSource, (name) => name !== source);
  assert.deepEqual(failed.captures.map((capture) => capture.tags.health_source), [source]);
  assert.equal(JSON.parse(failed.record).includes(`${source}:${status}`), false, 'an undelivered incident stays pending');
  const retried = await sweep(failed.record);
  assert.deepEqual(retried.captures.map((capture) => capture.tags.health_source), [source], 'the next sweep retries it');
  assert.ok(JSON.parse(retried.record).includes(`${source}:${status}`));
});

test('handleHealth reports source incidents from a production build, not from preview', async () => {
  const sweep = async () => {
    const captures = [];
    globalThis.fetch = sweepFetch({});
    const response = await handleHealth(
      new Request('https://api.worldmonitor.app/api/health?compact=1'),
      undefined,
      {
        captureIncident: async (error, opts) => {
          captures.push({ message: error.message, ...opts });
          return true;
        },
      },
    );
    return { body: await response.json(), captures };
  };

  process.env.VERCEL = '1';
  process.env.VERCEL_ENV = 'preview';
  const preview = await sweep();
  assert.notEqual(preview.body.dataStatus, 'OK', 'preview still diagnoses empty prefixed keys');
  assert.equal(preview.captures.length, 0, 'preview must not open production-looking Sentry incidents');

  process.env.VERCEL = '1';
  process.env.VERCEL_ENV = 'production';
  const production = await sweep();
  assert.notEqual(production.body.dataStatus, 'OK');
  assert.ok(production.captures.length > 0, 'a production build still reports source incidents');
});

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  type CircuitBreaker,
  clearAllCircuitBreakers,
  createCircuitBreaker,
} from '../src/utils/circuit-breaker';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

test('cooldown queries do not reset the accumulated failure count', (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  clearAllCircuitBreakers();
  const breaker = createCircuitBreaker<{ value: string }>({
    name: 'state-contract-query',
    maxFailures: 2,
    cooldownMs: 20,
  });

  breaker.recordFailure('first');
  breaker.recordFailure('second');
  assert.equal(breaker.isOnCooldown(), true);

  now += 30;
  assert.equal(breaker.getCooldownRemaining(), 0);
  breaker.recordFailure('post-expiry query');

  assert.equal(
    breaker.isOnCooldown(),
    true,
    'reading an expired cooldown must not erase failures before a recovery probe succeeds',
  );
});

test('an expired cooldown uses one probe and reopens when that probe fails', async () => {
  clearAllCircuitBreakers();
  const breaker = createCircuitBreaker<number>({
    name: 'state-contract-probe',
    maxFailures: 2,
    cooldownMs: 20,
  });

  breaker.recordFailure('first');
  breaker.recordFailure('second');
  await sleep(30);
  assert.equal(breaker.isOnCooldown(), false);

  let probes = 0;
  const result = await breaker.execute(async () => {
    probes += 1;
    throw new Error('upstream still unavailable');
  }, 0);

  assert.equal(result, 0);
  assert.equal(probes, 1);
  assert.equal(
    breaker.isOnCooldown(),
    true,
    'a failed recovery probe must restore the cooldown immediately',
  );
});

test('concurrent callers wait for the same recovery probe', async () => {
  clearAllCircuitBreakers();
  const breaker = createCircuitBreaker<number>({
    name: 'state-contract-concurrent-probe',
    maxFailures: 2,
    cooldownMs: 20,
  });

  breaker.recordFailure('first');
  breaker.recordFailure('second');
  await sleep(30);

  let extraCalls = 0;
  const probe = breaker.execute(async () => {
    await sleep(30);
    return 7;
  }, 0);
  const blockedCaller = breaker.execute(async () => {
    extraCalls += 1;
    return 9;
  }, 0);

  assert.equal(await probe, 7);
  assert.equal(await blockedCaller, 7, 'a caller arriving during a recovery probe must await that probe result');
  assert.equal(extraCalls, 0, 'a caller arriving during a recovery probe must not bypass half-open state');
});

test('two distinct keyed queries never share cache entries (#8354)', async () => {
  clearAllCircuitBreakers();
  const breaker = createCircuitBreaker<{ tag: string }>({
    name: 'state-contract-distinct-keys',
    maxFailures: 2,
    cooldownMs: 20,
    cacheTtlMs: 60_000,
    persistCache: false,
  });

  const first = await breaker.execute(async () => ({ tag: 'query-A' }), { tag: 'fallback' }, { cacheKey: 'A' });
  assert.deepEqual(first, { tag: 'query-A' });

  // A different query's cache key must miss, not read the first query's entry.
  let fetched = 0;
  const second = await breaker.execute(
    async () => {
      fetched += 1;
      return { tag: 'query-B' };
    },
    { tag: 'fallback' },
    { cacheKey: 'B' },
  );
  assert.deepEqual(second, { tag: 'query-B' });
  assert.equal(fetched, 1, 'the second query must fetch its own payload');

  // The first key still serves its own payload.
  const replay = await breaker.execute(
    async () => ({ tag: 'must-not-run' }),
    { tag: 'fallback' },
    { cacheKey: 'A' },
  );
  assert.deepEqual(replay, { tag: 'query-A' });
});

test('cooldown serves only the caller own cached query, never another key entry (#8354)', async () => {
  clearAllCircuitBreakers();
  const breaker = createCircuitBreaker<{ tag: string }>({
    name: 'state-contract-cooldown-keyed',
    maxFailures: 1,
    cooldownMs: 60_000,
    cacheTtlMs: 60_000,
    persistCache: false,
  });

  breaker.recordSuccess({ tag: 'query-A' }, 'A');
  breaker.recordFailure('open cooldown');

  // Same key: its own stale payload.
  const own = await breaker.execute(
    async () => { throw new Error('must not run on cooldown'); },
    { tag: 'fallback-A' },
    { cacheKey: 'A' },
  );
  assert.deepEqual(own, { tag: 'query-A' });

  // Different key with no entry: the default, not the other query's payload.
  const other = await breaker.execute(
    async () => { throw new Error('must not run on cooldown'); },
    { tag: 'fallback-B' },
    { cacheKey: 'B' },
  );
  assert.deepEqual(other, { tag: 'fallback-B' });
});

test('a caller for another cache key waits for recovery, then runs its own fetch', async () => {
  clearAllCircuitBreakers();
  const breaker = createCircuitBreaker<number>({
    name: 'state-contract-cross-key-probe',
    maxFailures: 2,
    cooldownMs: 20,
  });

  breaker.recordFailure('first');
  breaker.recordFailure('second');
  await sleep(30);

  const held = createDeferred();
  const probeA = breaker.execute(async () => {
    await held.promise;
    return 7;
  }, 0, { cacheKey: 'A' });

  let bCalls = 0;
  const callerB = breaker.execute(async () => {
    bCalls += 1;
    return 9;
  }, 0, { cacheKey: 'B' });

  held.resolve();
  assert.equal(await probeA, 7);
  assert.equal(await callerB, 9, 'a different cache key must not receive the probe owner payload');
  assert.equal(bCalls, 1, 'the different cache key must fetch after the shared health probe succeeds');
});

test('probe-owner cancellation does not reject an unrelated waiter', async () => {
  clearAllCircuitBreakers();
  const breaker = createCircuitBreaker<number>({
    name: 'state-contract-probe-cancel-waiter',
    maxFailures: 2,
    cooldownMs: 20,
  });

  breaker.recordFailure('first');
  breaker.recordFailure('second');
  await sleep(30);

  const held = createDeferred();
  const cancelled = new Error('caller cancelled');
  const owner = breaker.execute(async () => {
    await held.promise;
    throw cancelled;
  }, 0, {
    ignoreError: (error) => error === cancelled,
  });
  const waiterOutcome = breaker.execute(async () => 9, 0).then(
    (value) => ({ kind: 'resolved' as const, value }),
    (error: unknown) => ({ kind: 'rejected' as const, error }),
  );

  held.resolve();
  await assert.rejects(owner, (error: unknown) => error === cancelled);
  assert.deepEqual(
    await waiterOutcome,
    { kind: 'resolved', value: 0 },
    'caller-owned cancellation must stay private to the caller that supplied ignoreError',
  );
});

test('an ignored cancelled probe keeps the next concurrent retry half-open', async () => {
  clearAllCircuitBreakers();
  const breaker = createCircuitBreaker<number>({
    name: 'state-contract-probe-cancel-retry',
    maxFailures: 2,
    cooldownMs: 20,
  });

  breaker.recordFailure('first');
  breaker.recordFailure('second');
  await sleep(30);

  const cancelled = new Error('caller cancelled');
  await assert.rejects(
    breaker.execute(async () => {
      throw cancelled;
    }, 0, { ignoreError: (error) => error === cancelled }),
    (error: unknown) => error === cancelled,
  );

  const held = createDeferred();
  let retryCalls = 0;
  let bypassCalls = 0;
  const retry = breaker.execute(async () => {
    retryCalls += 1;
    await held.promise;
    return 7;
  }, 0);
  const waiter = breaker.execute(async () => {
    bypassCalls += 1;
    return 9;
  }, 0);

  held.resolve();
  assert.equal(await retry, 7);
  assert.equal(await waiter, 7, 'the concurrent caller must join the retry probe');
  assert.equal(retryCalls, 1);
  assert.equal(bypassCalls, 0, 'ignored cancellation must not reopen unrestricted live traffic');
});

const activeProbeResets = [
  { reset: 'clearCache()', clearsProbeKey: true, run: (b: CircuitBreaker<number>) => b.clearCache() },
  { reset: 'clearMemoryCache()', clearsProbeKey: true, run: (b: CircuitBreaker<number>) => b.clearMemoryCache() },
  { reset: "clearCache('A')", clearsProbeKey: true, run: (b: CircuitBreaker<number>) => b.clearCache('A') },
  { reset: "clearMemoryCache('A')", clearsProbeKey: true, run: (b: CircuitBreaker<number>) => b.clearMemoryCache('A') },
  { reset: "clearMemoryCache('B')", clearsProbeKey: false, run: (b: CircuitBreaker<number>) => b.clearMemoryCache('B') },
  { reset: 'recordSuccess', clearsProbeKey: false, run: (b: CircuitBreaker<number>) => b.recordSuccess(11, 'unrelated') },
];

for (const { reset, clearsProbeKey, run } of activeProbeResets) {
  test(`${reset} does not release an active recovery probe`, async () => {
    clearAllCircuitBreakers();
    const breaker = createCircuitBreaker<number>({
      name: `state-contract-active-probe-${reset}`,
      maxFailures: 2,
      cooldownMs: 20,
      cacheTtlMs: 0,
    });

    breaker.recordFailure('first');
    breaker.recordFailure('second');
    await sleep(30);

    const held = createDeferred();
    const probe = breaker.execute(async () => {
      await held.promise;
      return 7;
    }, 0, { cacheKey: 'A' });

    run(breaker);

    let bypassCalls = 0;
    const waiter = breaker.execute(async () => {
      bypassCalls += 1;
      return 9;
    }, 0, { cacheKey: 'A' });

    await sleep(0);
    assert.equal(bypassCalls, 0, `${reset} must leave the active probe latch owned by that probe`);
    held.resolve();
    assert.equal(await probe, 7);
    if (clearsProbeKey) {
      assert.equal(await waiter, 9, `a caller arriving after ${reset} must not receive the pre-clear probe result (#12677)`);
      assert.equal(bypassCalls, 1, 'once the probe closes the breaker, the post-clear caller runs its own fetch');
    } else {
      assert.equal(await waiter, 7, `${reset} does not invalidate key A, so the waiter still shares the probe result`);
      assert.equal(bypassCalls, 0);
    }
  });
}

for (const probeOutcome of ['reject', 'timeout'] as const) {
  test(`a failed recovery probe (${probeOutcome}) keeps the breaker closed at 1 failure when an older call succeeds during the probe (#12679)`, async () => {
    clearAllCircuitBreakers();
    const breaker = createCircuitBreaker<number>({
      name: `state-contract-probe-concurrent-success-${probeOutcome}`,
      maxFailures: 2,
      cooldownMs: 20,
      cacheTtlMs: 0,
      persistCache: false,
      recoveryProbeTimeoutMs: probeOutcome === 'timeout' ? 40 : 1000,
    });

    // Three calls start while the breaker is closed.
    const slowOlder = createDeferred();
    const olderCall = breaker.execute(async () => {
      await slowOlder.promise;
      return 42;
    }, 0, { cacheKey: 'older' });

    await breaker.execute(async () => {
      throw new Error('fail-1');
    }, 0, { cacheKey: 'f1' });
    await breaker.execute(async () => {
      throw new Error('fail-2');
    }, 0, { cacheKey: 'f2' });
    assert.equal(breaker.isOnCooldown(), true);

    await sleep(30);

    // A fourth call starts the half-open recovery probe (failures = maxFailures - 1 = 1).
    const probeStarted = createDeferred();
    const probeGate = createDeferred();
    const probeCall = breaker.execute(async () => {
      probeStarted.resolve();
      await probeGate.promise;
      throw new Error('probe-failed');
    }, 0, { cacheKey: 'probe' });
    await probeStarted.promise;

    // While the probe is running, the older call succeeds and resets failures to 0.
    slowOlder.resolve();
    assert.equal(await olderCall, 42);

    // Probe fails (or times out): records 1 failure (< maxFailures=2), leaving the breaker closed.
    if (probeOutcome === 'reject') {
      probeGate.resolve();
    }
    assert.equal(await probeCall, 0);
    assert.equal(breaker.isOnCooldown(), false, 'breaker stays closed because the older call proved upstream responded');
    assert.equal(breaker.getStatus(), 'ok');

    // One additional failure now reaches maxFailures (2) and reopens cooldown, proving failures was 1.
    let followUpRan = 0;
    await breaker.execute(async () => {
      followUpRan += 1;
      throw new Error('follow-up-fail');
    }, 0, { cacheKey: 'after' });
    assert.equal(followUpRan, 1);
    assert.equal(breaker.isOnCooldown(), true);
    if (probeOutcome === 'timeout') {
      probeGate.resolve();
      await sleep(0);
    }
  });
}

test('a waiter refused an invalidated probe result serves an entry written while it waited (#12677)', async () => {
  clearAllCircuitBreakers();
  const breaker = createCircuitBreaker<number>({
    name: 'state-contract-probe-waiter-reread',
    maxFailures: 2,
    cooldownMs: 20,
    cacheTtlMs: 60_000,
  });

  breaker.recordFailure('first');
  breaker.recordFailure('second');
  await sleep(30);

  const held = createDeferred();
  const probe = breaker.execute(async () => {
    await held.promise;
    return 7;
  }, 0, { cacheKey: 'A' });

  breaker.clearMemoryCache();

  let waiterCalls = 0;
  const waiter = breaker.execute(async () => {
    waiterCalls += 1;
    return 9;
  }, 0, { cacheKey: 'A' });

  breaker.recordSuccess(5, 'A');
  held.resolve();

  assert.equal(await probe, 7);
  assert.equal(await waiter, 5, 'the waiter must serve the entry written after the clear, not its pre-wait empty read');
  assert.equal(waiterCalls, 0, 'a fresh entry makes a second fetch unnecessary');
});

test('a waiter refused an invalidated probe result honors a cooldown reopened while it waited (#12677)', async (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  clearAllCircuitBreakers();
  const breaker = createCircuitBreaker<number>({
    name: 'state-contract-probe-waiter-cooldown',
    maxFailures: 1,
    cooldownMs: 20,
    cacheTtlMs: 0,
  });

  breaker.recordFailure('first');
  now += 30;

  const held = createDeferred();
  const probe = breaker.execute(async () => {
    await held.promise;
    return 7;
  }, 0, {
    cacheKey: 'A',
    // Runs right after the probe's markSuccess: models another request
    // failing and reopening cooldown before the waiter resumes.
    shouldCache: () => {
      breaker.recordFailure('concurrent failure');
      return true;
    },
  });

  breaker.clearMemoryCache('A');

  let waiterCalls = 0;
  const waiter = breaker.execute(async () => {
    waiterCalls += 1;
    return 9;
  }, 0, { cacheKey: 'A' });

  held.resolve();
  assert.equal(await probe, 7);
  assert.equal(await waiter, 0, 'with no servable entry and cooldown open, the waiter returns its default');
  assert.equal(waiterCalls, 0, 'the waiter must not call upstream during cooldown');
});

test('an awaited refresh fallback applies the caller shouldCache predicate (#12677)', async () => {
  clearAllCircuitBreakers();
  const breaker = createCircuitBreaker<number>({
    name: 'state-contract-awaited-fallback-predicate',
    cacheTtlMs: 60_000,
  });

  breaker.recordSuccess(5);
  const held = createDeferred();
  const forced = breaker.execute(async () => {
    await held.promise;
    return 0;
  }, 99, {
    forceRefresh: true,
    shouldCache: (value) => value > 0,
    evictOnRefreshFailure: true,
  });

  breaker.clearMemoryCache();
  breaker.recordSuccess(-1);
  held.resolve();

  assert.equal(await forced, 99, 'an entry the caller predicate rejects is not served as the fallback');
  assert.equal(breaker.getCached(), -1, 'the post-clear entry is left in place');
});

test('joining an in-flight SWR after cooldown expiry does not latch the recovery probe', async () => {
  clearAllCircuitBreakers();
  const breaker = createCircuitBreaker<number>({
    name: 'state-contract-swr-join',
    maxFailures: 2,
    cooldownMs: 40,
    cacheTtlMs: 5,
    persistCache: false,
  });

  await breaker.execute(async () => 1, 0, { cacheKey: 'A' });
  await sleep(10);

  let releaseA: () => void = () => {};
  const holdA = new Promise<void>((resolve) => {
    releaseA = resolve;
  });
  let aCalls = 0;
  const staleReturn = breaker.execute(async () => {
    aCalls += 1;
    await holdA;
    return 2;
  }, 0, { cacheKey: 'A' });
  assert.equal(await staleReturn, 1);
  assert.equal(aCalls, 1);

  breaker.recordFailure('b1');
  breaker.recordFailure('b2');
  assert.equal(breaker.isOnCooldown(), true);
  await sleep(50);
  assert.equal(breaker.isOnCooldown(), false);

  const joined = await breaker.execute(async () => 3, 0, { cacheKey: 'A' });
  assert.equal(joined, 1, 'joining the in-flight SWR must still serve the stale cache');

  releaseA();
  await sleep(20);

  let laterCalls = 0;
  const later = await breaker.execute(async () => {
    laterCalls += 1;
    return 4;
  }, 0, { cacheKey: 'B' });
  assert.equal(later, 4);
  assert.equal(
    laterCalls,
    1,
    'after the joined SWR settles, other keys must still be able to contact upstream',
  );
});

test('a hung recovery probe times out, reopens cooldown, and unblocks later callers', async () => {
  clearAllCircuitBreakers();
  const breaker = createCircuitBreaker<number>({
    name: 'state-contract-probe-timeout',
    maxFailures: 2,
    cooldownMs: 20,
    persistCache: false,
    recoveryProbeTimeoutMs: 25,
  });

  breaker.recordFailure('first');
  breaker.recordFailure('second');
  await sleep(30);

  let releaseHung: () => void = () => {};
  const hung = new Promise<void>((resolve) => {
    releaseHung = resolve;
  });
  let hungCalls = 0;
  const probe = breaker.execute(async () => {
    hungCalls += 1;
    await hung;
    return 1;
  }, 0);

  assert.equal(await probe, 0);
  assert.equal(hungCalls, 1);
  assert.equal(
    breaker.isOnCooldown(),
    true,
    'a timed-out recovery probe must restore cooldown immediately',
  );

  await sleep(30);
  let laterCalls = 0;
  const later = await breaker.execute(async () => {
    laterCalls += 1;
    return 2;
  }, 0);
  assert.equal(later, 2);
  assert.equal(laterCalls, 1, 'timeout must clear the probe flag so a later execute can fetch');

  releaseHung();
  await sleep(10);
  assert.equal(
    breaker.getCached(),
    2,
    'a late hung-probe success must not overwrite the later live fetch',
  );
});

test('stale fallback returned during cooldown is reported as cached data', async () => {
  clearAllCircuitBreakers();
  const breaker = createCircuitBreaker<{ value: string }>({
    name: 'state-contract-stale-fallback',
    maxFailures: 1,
    cooldownMs: 1000,
    cacheTtlMs: 1,
  });

  breaker.recordSuccess({ value: 'last-good' });
  await sleep(20);
  breaker.recordFailure('open cooldown');

  const result = await breaker.execute(async () => {
    throw new Error('must not be called during cooldown');
  }, { value: 'default' });

  assert.deepEqual(result, { value: 'last-good' });
  const state = breaker.getDataState();
  assert.equal(state.mode, 'cached');
  assert.equal(
    typeof state.timestamp,
    'number',
    'the unavailable/default path has no cache timestamp, but a stale payload must retain its own',
  );
});

test('getCachedOrDefault honors the cache TTL', async () => {
  clearAllCircuitBreakers();
  const breaker = createCircuitBreaker<{ value: string }>({
    name: 'state-contract-ttl',
    cacheTtlMs: 1,
  });

  breaker.recordSuccess({ value: 'cached' });
  await sleep(20);

  assert.deepEqual(
    breaker.getCachedOrDefault({ value: 'default' }),
    { value: 'default' },
    'an expired entry must not bypass the TTL through getCachedOrDefault',
  );
});

for (const clearMethod of ['clearCache', 'clearMemoryCache'] as const) {
  test(`an in-flight live request during ${clearMethod}() does not repopulate the cleared cache (#12677)`, async () => {
    clearAllCircuitBreakers();
    const breaker = createCircuitBreaker<string[]>({
      name: `state-contract-inflight-${clearMethod}`,
      cacheTtlMs: 30 * 60 * 1000,
      persistCache: false,
    });

    const held = createDeferred();
    const inFlight = breaker.execute(async () => {
      await held.promise;
      return ['premium-row'];
    }, []);

    // Wait one microtask so the live fetch is in flight, then clear.
    await sleep(0);
    breaker[clearMethod]();

    held.resolve();
    assert.deepEqual(await inFlight, ['premium-row']);
    assert.equal(breaker.getCached(), null, `${clearMethod}() must prevent the in-flight response from caching`);

    let secondCalls = 0;
    const next = await breaker.execute(async () => {
      secondCalls += 1;
      return ['free-row'];
    }, []);
    assert.equal(secondCalls, 1, 'the call after clear must run its own fetch instead of reading a stale cache hit');
    assert.deepEqual(next, ['free-row']);
  });

  test(`an in-flight SWR background refresh during ${clearMethod}() does not repopulate the cleared cache (#12677)`, async () => {
    clearAllCircuitBreakers();
    const breaker = createCircuitBreaker<string[]>({
      name: `state-contract-swr-inflight-${clearMethod}`,
      cacheTtlMs: 40,
      persistCache: false,
    });

    await breaker.execute(async () => ['initial'], []);
    await sleep(50);

    const held = createDeferred();
    const staleHit = await breaker.execute(async () => {
      await held.promise;
      return ['pre-clear-refresh'];
    }, []);
    assert.deepEqual(staleHit, ['initial']);

    breaker[clearMethod]();
    held.resolve();
    await sleep(10);

    assert.equal(breaker.getCached(), null, `${clearMethod}() must block the in-flight SWR refresh from writing back`);

    let nextCalls = 0;
    const next = await breaker.execute(async () => {
      nextCalls += 1;
      return ['post-clear-live'];
    }, []);
    assert.equal(nextCalls, 1);
    assert.deepEqual(next, ['post-clear-live']);
  });
}

test('an invalidated SWR refresh with evictOnRefreshFailure does not evict a newer post-clear cache entry (#12677)', async () => {
  clearAllCircuitBreakers();
  const breaker = createCircuitBreaker<string[]>({
    name: 'state-contract-swr-evict-after-clear',
    cacheTtlMs: 40,
    persistCache: false,
  });

  const opts = {
    shouldCache: (rows: string[]) => rows.length > 0,
    evictOnRefreshFailure: true,
  };
  await breaker.execute(async () => ['initial'], [], opts);
  await sleep(50);

  const held = createDeferred();
  await breaker.execute(async () => {
    await held.promise;
    return [];
  }, [], opts);

  // Join the in-flight refresh before clearing so we can deterministically await its completion.
  const refreshSettled = breaker.execute(
    async () => ['must-not-run'],
    [],
    { ...opts, staleRefreshMode: 'await' },
  );

  breaker.clearCache();
  await breaker.execute(async () => ['post-clear-fresh'], [], opts);
  assert.deepEqual(breaker.getCachedOrDefaultStale([]), ['post-clear-fresh']);

  held.resolve();
  await refreshSettled;
  assert.deepEqual(
    breaker.getCachedOrDefaultStale([]),
    ['post-clear-fresh'],
    'an abandoned SWR refresh returning non-cacheable data must not evict a newer post-clear entry',
  );
});

test('single-key clearCache(key) blocks only that key in flight and protects a newer post-clear write (#12677)', async () => {
  clearAllCircuitBreakers();
  const breaker = createCircuitBreaker<string>({
    name: 'state-contract-keyed-clear-inflight',
    cacheTtlMs: 60_000,
    persistCache: false,
  });

  const heldA1 = createDeferred();
  const heldB = createDeferred();
  const reqA1 = breaker.execute(async () => {
    await heldA1.promise;
    return 'stale-A';
  }, 'fallback', { cacheKey: 'A' });
  const reqB = breaker.execute(async () => {
    await heldB.promise;
    return 'fresh-B';
  }, 'fallback', { cacheKey: 'B' });

  await sleep(0);
  breaker.clearCache('A');

  // A new post-clear request for A finishes before the abandoned pre-clear request.
  const reqA2 = await breaker.execute(async () => 'post-clear-A', 'fallback', { cacheKey: 'A' });
  assert.equal(reqA2, 'post-clear-A');

  heldA1.resolve();
  heldB.resolve();
  assert.equal(await reqA1, 'stale-A');
  assert.equal(await reqB, 'fresh-B');

  assert.equal(breaker.getCached('A'), 'post-clear-A', 'pre-clear A must not overwrite post-clear A');
  assert.equal(breaker.getCached('B'), 'fresh-B', 'unrelated key B must still cache');
});

test('SWR callback that clears memory cache synchronously before first await does not register in backgroundRefreshPromises (#12677)', async () => {
  clearAllCircuitBreakers();
  const breaker = createCircuitBreaker<string[]>({
    name: 'state-contract-swr-sync-clear-in-fn',
    cacheTtlMs: 30,
    persistCache: false,
  });

  await breaker.execute(async () => ['initial'], []);
  await sleep(45);

  const held = createDeferred();
  // Trigger SWR background refresh where fn() clears memory cache synchronously
  // before yielding at its first await and seeds a replacement entry.
  const staleResult = await breaker.execute(async () => {
    breaker.clearMemoryCache();
    breaker.recordSuccess(['seeded-replacement']);
    await held.promise;
    return ['pre-clear-refresh'];
  }, []);
  assert.deepEqual(staleResult, ['initial']);

  // A subsequent forced refresh must run its own callback rather than joining
  // the invalidated refresh promise.
  let forcedCalls = 0;
  const forcedResult = await breaker.execute(async () => {
    forcedCalls += 1;
    return ['forced-fresh'];
  }, [], { forceRefresh: true });
  assert.equal(forcedCalls, 1);
  assert.deepEqual(forcedResult, ['forced-fresh']);
  assert.deepEqual(breaker.getCachedOrDefaultStale([]), ['forced-fresh']);

  held.resolve();
  await sleep(10);
  assert.deepEqual(breaker.getCachedOrDefaultStale([]), ['forced-fresh']);
});

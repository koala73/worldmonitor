/**
 * Regression for #6781 / audit R22: `hydratePersistentCache` used to write
 * `this.lastDataState = { mode: 'unavailable', timestamp: entry.updatedAt, ... }`
 * when a persisted entry was past `cacheTtlMs` but still within the 24h
 * persistent-stale ceiling. That combo — `unavailable` mode paired with a
 * non-null timestamp — is one no other producer in this file emits; every
 * other `unavailable` write (constructor default, cooldown path, final
 * catch block) pairs it with `timestamp: null`.
 *
 * The write was provably dead: `hydratePersistentCache` only ever runs from
 * inside `execute()` (before its cache re-read), and `execute()`
 * unconditionally recomputes `lastDataState` synchronously afterward, with
 * no `await` in between that could let an external `getDataState()` call
 * observe the hydrate write. This test exercises the private hydrate method
 * directly (bypassing `execute()`'s masking) to pin down that the method
 * itself no longer leaves behind that odd state — independent of whether
 * any caller can currently observe it.
 */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');
const CIRCUIT_BREAKER_URL = pathToFileURL(
  resolve(root, 'src/utils/circuit-breaker.ts'),
).href;

type StorageSnapshot = {
  exists: boolean;
  value: unknown;
};

class MemoryStorage implements Storage {
  private values = new Map<string, string>();

  get length(): number {
    return this.values.size;
  }

  clear(): void {
    this.values.clear();
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

function snapshotGlobal(name: string): StorageSnapshot {
  return {
    exists: Object.prototype.hasOwnProperty.call(globalThis, name),
    value: (globalThis as Record<string, unknown>)[name],
  };
}

function restoreGlobal(name: string, snapshot: StorageSnapshot): void {
  if (snapshot.exists) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: snapshot.value,
    });
    return;
  }
  delete (globalThis as Record<string, unknown>)[name];
}

function defineGlobal(name: string, value: unknown): void {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value,
  });
}

const originalGlobals = {
  localStorage: snapshotGlobal('localStorage'),
  window: snapshotGlobal('window'),
};

let storage: MemoryStorage;

beforeEach(() => {
  storage = new MemoryStorage();
  defineGlobal('localStorage', storage);
  delete (globalThis as Record<string, unknown>).window;
});

afterEach(() => {
  restoreGlobal('localStorage', originalGlobals.localStorage);
  restoreGlobal('window', originalGlobals.window);
});

describe('CircuitBreaker — hydratePersistentCache lastDataState (#6781 / audit R22)', () => {
  it('hydrating a stale-but-within-ceiling persisted entry does not report {mode: unavailable, timestamp: non-null}', async () => {
    const mod = await import(`${CIRCUIT_BREAKER_URL}?t=${Date.now()}-hydrate-state`);
    const { createCircuitBreaker, clearAllCircuitBreakers } = mod;
    clearAllCircuitBreakers();

    try {
      const breakerName = 'Hydrate State Test';
      const cacheTtlMs = 1_000;
      // Past cacheTtlMs but comfortably within the 24h persistent ceiling.
      const updatedAt = Date.now() - (cacheTtlMs + 5_000);

      storage.setItem(
        `worldmonitor-persistent-cache:breaker:${breakerName}`,
        JSON.stringify({
          key: `breaker:${breakerName}`,
          updatedAt,
          data: { value: 'persisted' },
        }),
      );

      const breaker = createCircuitBreaker({
        name: breakerName,
        cacheTtlMs,
        persistCache: true,
      });

      // Exercise the private hydrate path directly. execute() always
      // recomputes lastDataState synchronously right after calling this, so
      // the hydrate write can never surface through execute()/getDataState()
      // in practice — but the method itself must not leave behind a state
      // combo no other producer emits.
      await (breaker as unknown as {
        hydratePersistentCache: (cacheKey: string) => Promise<void>;
      }).hydratePersistentCache('__default__');

      const state = breaker.getDataState();
      assert.ok(
        !(state.mode === 'unavailable' && state.timestamp !== null),
        `hydrate must not leave lastDataState as {mode: 'unavailable', timestamp: non-null}; got ${JSON.stringify(state)}`,
      );
    } finally {
      clearAllCircuitBreakers();
    }
  });

  it('in-memory cache is still restored from the persisted entry (hydrate keeps its cache-restore side effect)', async () => {
    const mod = await import(`${CIRCUIT_BREAKER_URL}?t=${Date.now()}-hydrate-cache-restore`);
    const { createCircuitBreaker, clearAllCircuitBreakers } = mod;
    clearAllCircuitBreakers();

    try {
      const breakerName = 'Hydrate Cache Restore Test';
      const cacheTtlMs = 1_000;
      const updatedAt = Date.now() - (cacheTtlMs + 5_000);

      storage.setItem(
        `worldmonitor-persistent-cache:breaker:${breakerName}`,
        JSON.stringify({
          key: `breaker:${breakerName}`,
          updatedAt,
          data: { value: 'persisted' },
        }),
      );

      const breaker = createCircuitBreaker({
        name: breakerName,
        cacheTtlMs,
        persistCache: true,
      });

      await (breaker as unknown as {
        hydratePersistentCache: (cacheKey: string) => Promise<void>;
      }).hydratePersistentCache('__default__');

      assert.deepEqual(
        breaker.getCachedOrDefaultStale({ value: 'fallback' }),
        { value: 'persisted' },
        'hydrate must still restore the stale persisted entry into the in-memory cache',
      );
      assert.equal(
        breaker.getCacheTimestamp(),
        updatedAt,
        'getCacheTimestamp must expose the persisted entry updatedAt timestamp',
      );
      assert.equal(
        breaker.getCacheTimestamp('missing-key'),
        null,
        'getCacheTimestamp must return null for unpopulated keys',
      );
    } finally {
      clearAllCircuitBreakers();
    }
  });

  // clearMemoryCache() keeps the persisted entry, so the in-flight read still
  // finds data and only the clear fence keeps it out of memory. clearCache()
  // would also race a persistent delete, letting the test pass without a fence.
  it('clearMemoryCache() during an in-flight hydratePersistentCache does not repopulate the in-memory cache (#12677)', async () => {
    const mod = await import(`${CIRCUIT_BREAKER_URL}?t=${Date.now()}-hydrate-clear-race`);
    const { createCircuitBreaker, clearAllCircuitBreakers } = mod;
    clearAllCircuitBreakers();

    try {
      const breakerName = 'Hydrate Clear Race Test';
      const updatedAt = Date.now();
      storage.setItem(
        `worldmonitor-persistent-cache:breaker:${breakerName}`,
        JSON.stringify({
          key: `breaker:${breakerName}`,
          updatedAt,
          data: { value: 'stale-persisted' },
        }),
      );

      const breaker = createCircuitBreaker({
        name: breakerName,
        cacheTtlMs: 60_000,
        persistCache: true,
      });

      const pendingHydrate = (breaker as unknown as {
        hydratePersistentCache: (cacheKey: string) => Promise<void>;
      }).hydratePersistentCache('__default__');

      breaker.clearMemoryCache();
      await pendingHydrate;

      assert.equal(
        breaker.getCached(),
        null,
        'in-flight hydration must not repopulate the cache after clearMemoryCache()',
      );
    } finally {
      clearAllCircuitBreakers();
    }
  });

  it('clearCache() while execute() awaits persistent hydration prevents its live continuation from refilling cache (#12677)', async () => {
    const mod = await import(`${CIRCUIT_BREAKER_URL}?t=${Date.now()}-execute-hydrate-clear-race`);
    const { createCircuitBreaker, clearAllCircuitBreakers } = mod;
    clearAllCircuitBreakers();

    try {
      const breakerName = 'Execute Hydrate Clear Race Test';
      const persistStorageKey = `worldmonitor-persistent-cache:breaker:${breakerName}`;
      storage.setItem(
        persistStorageKey,
        JSON.stringify({
          key: `breaker:${breakerName}`,
          updatedAt: Date.now(),
          data: { value: 'stale-persisted' },
        }),
      );

      const breaker = createCircuitBreaker<{ value: string }>({
        name: breakerName,
        cacheTtlMs: 60_000,
        persistCache: true,
      });

      const pendingExecute = breaker.execute(
        async () => ({ value: 'pre-clear-live' }),
        { value: 'fallback' },
      );

      // Clear immediately while execute() is suspended awaiting hydratePersistentCache.
      breaker.clearCache();

      const result = await pendingExecute;
      assert.deepEqual(result, { value: 'pre-clear-live' });
      // Allow any fire-and-forget persistent cache microtasks to settle.
      await new Promise((resolve) => setTimeout(resolve, 10));

      assert.equal(
        breaker.getCached(),
        null,
        'execute() started before clearCache() must not cache its live continuation in memory',
      );
      assert.equal(
        storage.getItem(persistStorageKey),
        null,
        'execute() started before clearCache() must not write its live continuation back to persistent storage',
      );
    } finally {
      clearAllCircuitBreakers();
    }
  });

  it('a synchronous clearMemoryCache() inside revivePersistedData prevents stale cache insertion (#12677)', async () => {
    const mod = await import(`${CIRCUIT_BREAKER_URL}?t=${Date.now()}-reviver-clear`);
    const { createCircuitBreaker, clearAllCircuitBreakers } = mod;
    clearAllCircuitBreakers();

    try {
      const breakerName = 'Reviver Clear Test';
      storage.setItem(
        `worldmonitor-persistent-cache:breaker:${breakerName}`,
        JSON.stringify({
          key: `breaker:${breakerName}`,
          updatedAt: Date.now(),
          data: { value: 'revived-stale' },
        }),
      );

      let breakerRef: { clearMemoryCache: () => void } | null = null;
      const breaker = createCircuitBreaker<{ value: string }>({
        name: breakerName,
        cacheTtlMs: 60_000,
        persistCache: true,
        revivePersistedData: (data) => {
          breakerRef?.clearMemoryCache();
          return data;
        },
      });
      breakerRef = breaker;

      await (breaker as unknown as {
        hydratePersistentCache: (cacheKey: string) => Promise<void>;
      }).hydratePersistentCache('__default__');

      assert.equal(
        breaker.getCached(),
        null,
        'hydration must not insert an entry after revivePersistedData called clearMemoryCache()',
      );
    } finally {
      clearAllCircuitBreakers();
    }
  });

  it('clearMemoryCache() during hydration does not let a pre-clear execute() publish a doomed SWR refresh for a later forceRefresh (#12677)', async () => {
    const mod = await import(`${CIRCUIT_BREAKER_URL}?t=${Date.now()}-swr-after-hydrate-clear`);
    const { createCircuitBreaker, clearAllCircuitBreakers } = mod;
    clearAllCircuitBreakers();

    try {
      const breakerName = 'Hydrate Clear SWR Coalesce Test';
      storage.setItem(
        `worldmonitor-persistent-cache:breaker:${breakerName}`,
        JSON.stringify({
          key: `breaker:${breakerName}`,
          updatedAt: Date.now(),
          data: { value: 'persisted' },
        }),
      );

      const breaker = createCircuitBreaker<{ value: string }>({
        name: breakerName,
        cacheTtlMs: 60_000,
        persistCache: true,
      });

      let releasePreClearRefresh!: () => void;
      const preClearRefreshHeld = new Promise<void>((resolve) => { releasePreClearRefresh = resolve; });
      const preClearExecute = breaker.execute(
        async () => {
          await preClearRefreshHeld;
          return { value: 'pre-clear-refresh' };
        },
        { value: 'fallback' },
        { forceRefresh: true },
      );

      // Clear while preClearExecute is suspended on hydration, then seed a post-clear entry
      // so preClearExecute enters the SWR branch when it resumes.
      breaker.clearMemoryCache();
      breaker.recordSuccess({ value: 'post-clear-seed' });

      await new Promise((resolve) => setTimeout(resolve, 10));

      // A post-clear forceRefresh must run its own fetch and update the cache instead of
      // coalescing onto the doomed pre-clear refresh.
      let postClearCalls = 0;
      const forced = await breaker.execute(
        async () => {
          postClearCalls += 1;
          return { value: 'post-clear-forced' };
        },
        { value: 'fallback' },
        { forceRefresh: true },
      );

      assert.equal(postClearCalls, 1);
      assert.deepEqual(forced, { value: 'post-clear-forced' });
      assert.deepEqual(breaker.getCached(), { value: 'post-clear-forced' });

      releasePreClearRefresh();
      await preClearExecute;
      assert.deepEqual(
        breaker.getCached(),
        { value: 'post-clear-forced' },
        'the doomed pre-clear refresh must not overwrite the post-clear forced refresh',
      );
    } finally {
      clearAllCircuitBreakers();
    }
  });

  it('a forced refresh invalidated during hydration keeps the recovery-probe timeout (#12677)', async (t) => {
    const mod = await import(`${CIRCUIT_BREAKER_URL}?t=${Date.now()}-forced-refresh-probe-timeout`);
    const { createCircuitBreaker, clearAllCircuitBreakers } = mod;
    clearAllCircuitBreakers();
    // Mocked clock: the cooldown assertion must not depend on real elapsed time.
    let now = 1_000_000;
    t.mock.method(Date, 'now', () => now);

    try {
      const breakerName = 'Hydrate Clear Probe Timeout Test';
      const breaker = createCircuitBreaker<{ value: string }>({
        name: breakerName,
        cacheTtlMs: 60_000,
        persistCache: true,
        maxFailures: 2,
        cooldownMs: 20,
        recoveryProbeTimeoutMs: 50,
      });

      breaker.recordFailure('first');
      breaker.recordFailure('second');
      now += 30;

      // Never settles: only the recovery-probe timeout can end this call.
      const forced = breaker.execute(
        () => new Promise<{ value: string }>(() => {}),
        { value: 'fallback' },
        { forceRefresh: true },
      );

      // Clear while the call awaits hydration, then seed an entry without
      // closing the expired cooldown, so the call resumes into the forced SWR path.
      breaker.clearMemoryCache();
      (breaker as unknown as {
        writeCacheEntry: (data: { value: string }, cacheKey: string, timestamp: number) => void;
      }).writeCacheEntry({ value: 'post-clear-seed' }, '__default__', Date.now());

      const outcome = await Promise.race([
        forced,
        new Promise((resolve) => setTimeout(() => resolve('still pending'), 1_000)),
      ]);
      assert.deepEqual(
        outcome,
        { value: 'post-clear-seed' },
        'the forced refresh must time out as a recovery probe and fall back to the cached entry',
      );
      assert.equal(breaker.isOnCooldown(), true, 'the timed-out probe reopens the cooldown');
    } finally {
      clearAllCircuitBreakers();
    }
  });
});

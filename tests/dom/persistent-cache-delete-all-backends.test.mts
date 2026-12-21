// Regression guard for #12687.
//
// A desktop write that Tauri rejects (for example a payload over the 5 MiB
// `write_cache_entry` limit) falls back to IndexedDB, and from there to
// localStorage. Deletes used to return as soon as the first backend accepted
// them, so the fallback copy survived `deletePersistentCache()` and
// `deletePersistentCacheByPrefix()`.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const desktop = vi.hoisted(() => ({ enabled: true }));
const tauri = vi.hoisted(() => ({
  entries: new Map<string, string>(),
  failWrites: false,
  // Holds the next write until `release()`. `lands: 'early'` stores it at
  // once (only the reply is late); `lands: 'late'` stores it on release, after
  // anything that ran in between.
  holdNextWrite: null as null | { fail: boolean; lands?: 'early' | 'late'; release: () => void },
}));

vi.mock('@/services/runtime', () => ({ isDesktopRuntime: () => desktop.enabled }));
vi.mock('@/services/tauri-bridge', () => ({
  invokeTauri: async (command: string, payload: Record<string, unknown>) => {
    const key = payload.key as string;
    switch (command) {
      case 'write_cache_entry': {
        const hold = tauri.holdNextWrite;
        tauri.holdNextWrite = null;
        const fail = hold ? hold.fail : tauri.failWrites;
        const late = hold?.lands === 'late';
        if (!fail && !late) tauri.entries.set(key, payload.value as string);
        if (hold) await new Promise<void>((resolve) => { hold.release = resolve; });
        if (fail) throw new Error('cache payload exceeds 5 MiB');
        if (late) tauri.entries.set(key, payload.value as string);
        return;
      }
      case 'read_cache_entry': {
        const raw = tauri.entries.get(key);
        return raw ? JSON.parse(raw) : null;
      }
      case 'delete_cache_entry':
        tauri.entries.delete(key);
        return;
      case 'delete_cache_entries_by_prefix':
        for (const k of [...tauri.entries.keys()]) {
          if (k.startsWith(payload.prefix as string)) tauri.entries.delete(k);
        }
        return;
      default:
        throw new Error(`unexpected command ${command}`);
    }
  },
}));

// Just enough of IndexedDB for persistent-cache.ts: one object store keyed by
// `key`, get/put/delete and a key cursor over a bound range.
function installFakeIndexedDb(): Map<string, unknown> {
  const rows = new Map<string, unknown>();
  const later = (fn: () => void) => setTimeout(fn, 0);

  function transaction() {
    const tx: Record<string, unknown> & { oncomplete?: () => void } = { error: null };
    let pending = 0;
    const settle = () => { if (pending === 0) later(() => tx.oncomplete?.()); };
    const request = (run: () => unknown) => {
      const req: Record<string, unknown> & { onsuccess?: () => void } = {};
      pending++;
      later(() => {
        req.result = run();
        req.onsuccess?.();
        pending--;
        settle();
      });
      return req;
    };
    tx.objectStore = () => ({
      get: (key: string) => request(() => rows.get(key)),
      put: (value: { key: string }) => request(() => { rows.set(value.key, value); }),
      delete: (key: string) => request(() => { rows.delete(key); }),
      openKeyCursor: (range: { lower: string; upper: string }) => {
        const keys = [...rows.keys()].filter((k) => k >= range.lower && k <= range.upper);
        let index = 0;
        const req: Record<string, unknown> & { onsuccess?: () => void } = {};
        pending++;
        const step = () => later(() => {
          if (index < keys.length) {
            req.result = { primaryKey: keys[index++] as string, continue: step };
            req.onsuccess?.();
          } else {
            req.result = null;
            req.onsuccess?.();
            pending--;
            settle();
          }
        });
        step();
        return req;
      },
    });
    return tx;
  }

  const db = { objectStoreNames: { contains: () => true }, transaction, onclose: null };
  (window as unknown as { indexedDB: unknown }).indexedDB = {
    open: () => {
      const req: Record<string, unknown> & { onsuccess?: () => void } = { result: db };
      later(() => req.onsuccess?.());
      return req;
    },
  };
  (globalThis as unknown as { IDBKeyRange: unknown }).IDBKeyRange = {
    bound: (lower: string, upper: string) => ({ lower, upper }),
  };
  return rows;
}

async function freshCache() {
  vi.resetModules();
  return import('@/services/persistent-cache');
}

let idbRows: Map<string, unknown>;

// Lets a write that was just started reach `write_cache_entry`.
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  desktop.enabled = true;
  tauri.entries.clear();
  tauri.failWrites = false;
  tauri.holdNextWrite = null;
  localStorage.clear();
  idbRows = installFakeIndexedDb();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('persistent-cache deletes reach every backend (#12687)', () => {
  it('deletePersistentCache removes the IndexedDB copy of a write Tauri rejected', async () => {
    const cache = await freshCache();
    tauri.failWrites = true;
    await cache.setPersistentCache('news:big', { items: 1 });
    expect(idbRows.has('news:big')).toBe(true);

    await cache.deletePersistentCache('news:big');
    expect(idbRows.has('news:big')).toBe(false);
  });

  it('deletePersistentCache removes a localStorage copy even when IndexedDB deleted fine', async () => {
    const cache = await freshCache();
    localStorage.setItem('worldmonitor-persistent-cache:news:big', '{"key":"news:big"}');
    await cache.deletePersistentCache('news:big');
    expect(localStorage.getItem('worldmonitor-persistent-cache:news:big')).toBeNull();
  });

  it('deletePersistentCacheByPrefix clears Tauri, IndexedDB and localStorage', async () => {
    const cache = await freshCache();
    await cache.setPersistentCache('breaker:news:a', 1);
    tauri.failWrites = true;
    await cache.setPersistentCache('breaker:news:b', 2);
    localStorage.setItem('worldmonitor-persistent-cache:breaker:news:c', '{}');
    localStorage.setItem('worldmonitor-persistent-cache:breaker:other', '{}');

    await cache.deletePersistentCacheByPrefix('breaker:news:');

    expect(tauri.entries.has('breaker:news:a')).toBe(false);
    expect(idbRows.has('breaker:news:b')).toBe(false);
    expect(localStorage.getItem('worldmonitor-persistent-cache:breaker:news:c')).toBeNull();
    expect(localStorage.getItem('worldmonitor-persistent-cache:breaker:other')).not.toBeNull();
  });

  it('a desktop write that fails while a delete waits does not survive the delete', async () => {
    const cache = await freshCache();
    const hold = { fail: true, release: () => {} };
    tauri.holdNextWrite = hold;
    const write = cache.setPersistentCache('news:big', { stale: true });
    await tick();

    const del = cache.deletePersistentCache('news:big');
    hold.release();
    await Promise.all([write, del]);

    expect(idbRows.has('news:big')).toBe(false);
    expect(localStorage.getItem('worldmonitor-persistent-cache:news:big')).toBeNull();
  });

  it('a write that fails with no delete in between still falls back', async () => {
    const cache = await freshCache();
    const hold = { fail: true, release: () => {} };
    tauri.holdNextWrite = hold;
    const write = cache.setPersistentCache('news:big', { fresh: true });
    await tick();
    const other = cache.deletePersistentCache('news:other');
    hold.release();
    await Promise.all([write, other]);

    expect(idbRows.has('news:big')).toBe(true);
  });

  it('a desktop write that lands after a delete was requested does not survive it', async () => {
    const cache = await freshCache();
    const hold = { fail: false, lands: 'late' as const, release: () => {} };
    tauri.holdNextWrite = hold;
    const write = cache.setPersistentCache('news:big', { stale: true });
    await tick();

    const del = cache.deletePersistentCache('news:big');
    hold.release();
    await Promise.all([write, del]);

    expect(tauri.entries.has('news:big')).toBe(false);
    expect(idbRows.has('news:big')).toBe(false);
    expect(localStorage.getItem('worldmonitor-persistent-cache:news:big')).toBeNull();
  });

  it('a desktop write that lands after a prefix delete was requested does not survive it', async () => {
    const cache = await freshCache();
    const hold = { fail: false, lands: 'late' as const, release: () => {} };
    tauri.holdNextWrite = hold;
    const write = cache.setPersistentCache('breaker:news:a', 1);
    await tick();

    const del = cache.deletePersistentCacheByPrefix('breaker:news:');
    hold.release();
    await Promise.all([write, del]);

    expect(tauri.entries.has('breaker:news:a')).toBe(false);
  });

  it('a write made after the delete keeps its value when an older write lands late', async () => {
    const cache = await freshCache();
    const hold = { fail: false, lands: 'late' as const, release: () => {} };
    tauri.holdNextWrite = hold;
    const stale = cache.setPersistentCache('news:big', { version: 1 });
    await tick();

    const del = cache.deletePersistentCache('news:big');
    const fresh = cache.setPersistentCache('news:big', { version: 2 });
    hold.release();
    await Promise.all([stale, del, fresh]);

    expect(JSON.parse(tauri.entries.get('news:big') ?? 'null')?.data).toEqual({ version: 2 });
    expect(await cache.getPersistentCache('news:big')).toMatchObject({ data: { version: 2 } });
  });

  it('a newer write that falls back does not leave the older late write in Tauri', async () => {
    // Reported in review: write A lands late, a delete runs, then write B fails
    // on Tauri and falls back to browser storage.
    const cache = await freshCache();
    const hold = { fail: false, lands: 'late' as const, release: () => {} };
    tauri.holdNextWrite = hold;
    const stale = cache.setPersistentCache('news:big', { version: 1 });
    await tick();

    const del = cache.deletePersistentCache('news:big');
    tauri.failWrites = true;
    const fresh = cache.setPersistentCache('news:big', { version: 2 });
    hold.release();
    await Promise.all([stale, del, fresh]);

    expect(tauri.entries.has('news:big')).toBe(false);
    expect((idbRows.get('news:big') as { data?: unknown } | undefined)?.data).toEqual({ version: 2 });
  });

  it('operations on other keys do not wait for a slow write', async () => {
    const cache = await freshCache();
    const hold = { fail: false, lands: 'late' as const, release: () => {} };
    tauri.holdNextWrite = hold;
    const slow = cache.setPersistentCache('news:slow', 1);
    await tick();

    await cache.setPersistentCache('news:other', 2);
    expect(tauri.entries.has('news:other')).toBe(true);
    hold.release();
    await slow;
  });

  // Callers such as CircuitBreaker.clearCache() do not await the delete before
  // the next read, so the read has to see it. Both runtimes take this path.
  it.each([['desktop', true], ['browser', false]])(
    'a read issued after an unawaited delete or write sees its result (%s)',
    async (_name, isDesktop) => {
      desktop.enabled = isDesktop;
      const cache = await freshCache();
      await cache.setPersistentCache('news:a', 'old');

      void cache.setPersistentCache('news:a', 'new');
      expect(await cache.getPersistentCache('news:a')).toMatchObject({ data: 'new' });

      void cache.deletePersistentCache('news:a');
      expect(await cache.getPersistentCache('news:a')).toBeNull();

      await cache.setPersistentCache('breaker:news:a', 'old');
      void cache.deletePersistentCacheByPrefix('breaker:news:');
      expect(await cache.getPersistentCache('breaker:news:a')).toBeNull();
    },
  );

  it('a read waits for a delete that is queued behind a slow write', async () => {
    const cache = await freshCache();
    const hold = { fail: false, lands: 'early' as const, release: () => {} };
    tauri.holdNextWrite = hold;
    const write = cache.setPersistentCache('news:a', 'old');
    await tick();

    const del = cache.deletePersistentCache('news:a');
    const read = cache.getPersistentCache('news:a');
    hold.release();
    await Promise.all([write, del]);
    expect(await read).toBeNull();
  });

  it('CircuitBreaker.clearCache() then execute() fetches live data', async () => {
    await freshCache();
    const { createCircuitBreaker } = await import('@/utils/circuit-breaker');
    const breaker = createCircuitBreaker<string>({ name: 'clear-then-execute', persistCache: true });
    await breaker.execute(async () => 'old', 'default');
    await vi.waitFor(() => expect(tauri.entries.has('breaker:clear-then-execute')).toBe(true));

    breaker.clearCache();
    expect(await breaker.execute(async () => 'new', 'default')).toBe('new');
  });

  it('an operation that never settles does not block its key for good', async () => {
    const cache = await freshCache();
    vi.useFakeTimers();
    try {
      tauri.holdNextWrite = { fail: false, lands: 'late', release: () => {} };
      void cache.setPersistentCache('breaker:news:a', 'stuck');
      await vi.advanceTimersByTimeAsync(0);

      const settled: string[] = [];
      void cache.getPersistentCache('breaker:news:a').then(() => settled.push('read'));
      void cache.setPersistentCache('breaker:news:a', 'next').then(() => settled.push('write'));
      void cache.deletePersistentCacheByPrefix('breaker:news:').then(() => settled.push('prefix delete'));

      // A read gives up on the queue early; writes and deletes keep their order
      // for longer, so a write that is only slow is not overtaken.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(settled).toEqual(['read']);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(settled).toEqual(['read', 'write', 'prefix delete']);
      expect(tauri.entries.has('breaker:news:a')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a read that gives up waiting is a miss, not the entry being deleted', async () => {
    const cache = await freshCache();
    vi.useFakeTimers();
    try {
      // Stored at once, but the reply never comes, so the delete stays queued.
      tauri.holdNextWrite = { fail: false, lands: 'early', release: () => {} };
      void cache.setPersistentCache('news:a', 'old');
      void cache.deletePersistentCache('news:a');
      const read = cache.getPersistentCache('news:a');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(tauri.entries.has('news:a')).toBe(true);
      expect(await read).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a queued desktop write stores the value it was called with', async () => {
    const cache = await freshCache();
    const hold = { fail: false, release: () => {} };
    tauri.holdNextWrite = hold;
    const first = cache.setPersistentCache('news:a', { version: 1 });
    const data = { version: 2 };
    const second = cache.setPersistentCache('news:a', data);
    data.version = 3;
    await tick();
    hold.release();
    await Promise.all([first, second]);
    expect(JSON.parse(tauri.entries.get('news:a') ?? 'null')?.data).toEqual({ version: 2 });
  });

  // Browser storage used to keep a reference to the caller's object and store
  // it only after the database opened, so a change made right after the call
  // reached IndexedDB or localStorage.
  it.each([
    ['browser, IndexedDB', false, 'idb'],
    ['browser, localStorage fallback', false, 'local'],
    ['desktop, Tauri failed', true, 'idb'],
  ] as const)('a write stores the value it was called with (%s)', async (_name, isDesktop, backend) => {
    desktop.enabled = isDesktop;
    tauri.failWrites = true;
    if (backend === 'local') {
      (window as unknown as { indexedDB: unknown }).indexedDB = undefined;
    }
    const cache = await freshCache();
    const data = { version: 2 };
    const write = cache.setPersistentCache('news:browser', data);
    data.version = 3;
    await write;
    const stored = backend === 'idb'
      ? (idbRows.get('news:browser') as { data?: unknown } | undefined)?.data
      : JSON.parse(localStorage.getItem('worldmonitor-persistent-cache:news:browser') ?? 'null')?.data;
    expect(stored).toEqual({ version: 2 });
  });

  it('deletes settle and reach localStorage when IndexedDB never answers', async () => {
    const cache = await freshCache();
    vi.useFakeTimers();
    try {
      (window as unknown as { indexedDB: unknown }).indexedDB = { open: () => ({}) };
      localStorage.setItem('worldmonitor-persistent-cache:breaker:news', '{}');
      localStorage.setItem('worldmonitor-persistent-cache:breaker:news:a', '{}');
      const settled: string[] = [];
      void cache.deletePersistentCache('breaker:news').then(() => settled.push('key'));
      void cache.deletePersistentCacheByPrefix('breaker:news:').then(() => settled.push('prefix'));
      await vi.advanceTimersByTimeAsync(9_000);
      expect(settled.sort()).toEqual(['key', 'prefix']);
      expect(localStorage.length).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

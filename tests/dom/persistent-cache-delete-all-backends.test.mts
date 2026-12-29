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
  // What the next deletes do: remove the entry, fail, or never answer.
  deleteMode: 'ok' as 'ok' | 'reject' | 'hang',
  // Holds the next delete until `release()`, and removes the entry only then.
  holdNextDelete: null as null | { release: () => void },
  // How long a read takes to answer; null means it never does.
  readDelayMs: 0 as number | null,
}));

async function beforeTauriDelete(): Promise<void> {
  const hold = tauri.holdNextDelete;
  tauri.holdNextDelete = null;
  if (hold) await new Promise<void>((resolve) => { hold.release = resolve; });
  if (tauri.deleteMode === 'reject') throw new Error('delete refused');
  if (tauri.deleteMode === 'hang') await new Promise<void>(() => {});
}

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
        const delay = tauri.readDelayMs;
        if (delay !== 0) {
          await new Promise<void>((resolve) => { if (delay !== null) setTimeout(resolve, delay); });
        }
        const raw = tauri.entries.get(key);
        return raw ? JSON.parse(raw) : null;
      }
      case 'delete_cache_entry':
        await beforeTauriDelete();
        tauri.entries.delete(key);
        return;
      case 'delete_cache_entries_by_prefix':
        await beforeTauriDelete();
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
// `hang` leaves one step unanswered until it is reset to null.
const idb: { hang: null | 'open' | 'get' } = { hang: null };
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
      get: (key: string) => (idb.hang === 'get' ? {} : request(() => rows.get(key))),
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
      if (idb.hang !== 'open') later(() => req.onsuccess?.());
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
  tauri.deleteMode = 'ok';
  tauri.holdNextDelete = null;
  tauri.readDelayMs = 0;
  idb.hang = null;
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

  // Checked while the first operation is still held: awaiting the second one
  // would also pass if it only ran once the 10 s hold expired.
  type Cache = Awaited<ReturnType<typeof freshCache>>;
  it.each<[string, string, (cache: Cache) => void, (cache: Cache) => Promise<void>]>([
    ['a write, while another key is being written', 'news:slow', () => {},
      (cache) => cache.setPersistentCache('news:other', 1)],
    ['a write, while a prefix delete that does not cover it is pending', 'breaker:news:a',
      (cache) => { void cache.deletePersistentCacheByPrefix('breaker:news:'); },
      (cache) => cache.setPersistentCache('breaker:other:a', 1)],
    ['a prefix delete, while a key it does not cover is being written', 'breaker:other:a', () => {},
      (cache) => cache.deletePersistentCacheByPrefix('breaker:news:')],
  ])('operations on other keys do not wait: %s', async (_name, slowKey, alsoPending, unrelated) => {
    const cache = await freshCache();
    vi.useFakeTimers();
    try {
      tauri.holdNextWrite = { fail: false, lands: 'late', release: () => {} };
      void cache.setPersistentCache(slowKey, 'slow');
      alsoPending(cache);
      let settled = false;
      void unrelated(cache).then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(100);
      expect(settled).toBe(true);
      expect(tauri.entries.has(slowKey)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['key', 'Tauri', false],
    ['key', 'IndexedDB after Tauri fails', true],
    ['prefix', 'Tauri', false],
    ['prefix', 'IndexedDB after Tauri fails', true],
  ] as const)('a write made during a slow %s delete is kept in %s', async (kind, _backend, failWrite) => {
    const cache = await freshCache();
    const hold = { release: () => {} };
    tauri.holdNextDelete = hold;
    const del = kind === 'key'
      ? cache.deletePersistentCache('breaker:news:a')
      : cache.deletePersistentCacheByPrefix('breaker:news:');
    tauri.failWrites = failWrite;
    const write = cache.setPersistentCache('breaker:news:a', { version: 2 });
    // Long enough for a write that does not wait to reach storage first.
    await new Promise((resolve) => setTimeout(resolve, 20));
    hold.release();
    await Promise.all([del, write]);

    const stored = failWrite
      ? idbRows.get('breaker:news:a')
      : JSON.parse(tauri.entries.get('breaker:news:a') ?? 'null');
    expect(stored).toMatchObject({ data: { version: 2 } });
  });

  it('a write waits for a running delete after the operation before that delete has finished', async () => {
    const cache = await freshCache();
    const holdWrite = { fail: false, lands: 'early' as const, release: () => {} };
    const holdDelete = { release: () => {} };
    tauri.holdNextWrite = holdWrite;
    tauri.holdNextDelete = holdDelete;
    const first = cache.setPersistentCache('news:a', { version: 1 });
    const del = cache.deletePersistentCache('news:a');
    holdWrite.release();
    await first;
    await tick();

    const second = cache.setPersistentCache('news:a', { version: 2 });
    await tick();
    holdDelete.release();
    await Promise.all([del, second]);
    expect(JSON.parse(tauri.entries.get('news:a') ?? 'null')?.data).toEqual({ version: 2 });
  });

  it.each([
    ['key', 'reject'], ['key', 'hang'], ['prefix', 'reject'], ['prefix', 'hang'],
  ] as const)('a %s delete still clears browser storage and warns when Tauri does not delete (%s)', async (kind, mode) => {
    const cache = await freshCache();
    tauri.failWrites = true;
    await cache.setPersistentCache('breaker:news:a', 1);
    localStorage.setItem('worldmonitor-persistent-cache:breaker:news:a', '{}');
    expect(idbRows.has('breaker:news:a')).toBe(true);
    vi.mocked(console.warn).mockClear();

    vi.useFakeTimers();
    try {
      tauri.deleteMode = mode;
      let settled = false;
      const del = kind === 'key'
        ? cache.deletePersistentCache('breaker:news:a')
        : cache.deletePersistentCacheByPrefix('breaker:news:');
      void del.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }

    expect(idbRows.has('breaker:news:a')).toBe(false);
    expect(localStorage.getItem('worldmonitor-persistent-cache:breaker:news:a')).toBeNull();
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringMatching(/Desktop (prefix )?delete failed/),
      expect.any(Error),
    );
  });

  it('a newer write waits until a delete has given up on every stuck backend', async () => {
    const cache = await freshCache();
    vi.useFakeTimers();
    try {
      tauri.deleteMode = 'hang';
      (window as unknown as { indexedDB: unknown }).indexedDB = { open: () => ({}) };
      void cache.deletePersistentCache('news:a');
      void cache.setPersistentCache('news:a', { version: 2 });
      // 4 s for Tauri, then 4 s for IndexedDB.
      await vi.advanceTimersByTimeAsync(7_900);
      expect(tauri.entries.has('news:a')).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      expect(tauri.entries.has('news:a')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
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
    // Stored at once, but the reply is late, so the delete stays queued and a
    // read that did not wait for it would find 'old'.
    const hold = { fail: false, lands: 'early' as const, release: () => {} };
    tauri.holdNextWrite = hold;
    await breaker.execute(async () => 'old', 'default');
    await vi.waitFor(() => expect(tauri.entries.has('breaker:clear-then-execute')).toBe(true));

    breaker.clearCache();
    const result = breaker.execute(async () => 'new', 'default');
    await new Promise((resolve) => setTimeout(resolve, 50));
    hold.release();
    expect(await result).toBe('new');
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
      // Fails after the caller has changed `data`, as a real open would.
      (window as unknown as { indexedDB: unknown }).indexedDB = {
        open: () => {
          const req: { error: null; onerror?: () => void } = { error: null };
          setTimeout(() => req.onerror?.(), 0);
          return req;
        },
      };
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

// A read that never settled also blocked whatever its caller did next, such as
// the network request that would have returned the data.
describe('persistent-cache reads do not wait for a stuck backend (#12852)', () => {
  const entry = (data: unknown) => ({ key: 'news:a', updatedAt: 1, data });

  // Runs `op` on fake timers and fails if it has not settled after `ms`.
  async function settlesWithin<T>(ms: number, op: () => Promise<T>): Promise<T> {
    vi.useFakeTimers();
    try {
      const outcome: { value?: T; settled: boolean } = { settled: false };
      void op().then((value) => { outcome.value = value; outcome.settled = true; });
      await vi.advanceTimersByTimeAsync(ms);
      expect(outcome.settled).toBe(true);
      return outcome.value as T;
    } finally {
      vi.useRealTimers();
    }
  }

  it('a desktop read falls back to browser storage when Tauri never answers', async () => {
    const cache = await freshCache();
    idbRows.set('news:a', entry('from IndexedDB'));
    tauri.readDelayMs = null;
    expect(await settlesWithin(5_500, () => cache.getPersistentCache('news:a')))
      .toMatchObject({ data: 'from IndexedDB' });
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Desktop read failed'), expect.any(Error));
    // IndexedDB answering does not mean Tauri has recovered.
    expect(await settlesWithin(600, () => cache.getPersistentCache('news:a')))
      .toMatchObject({ data: 'from IndexedDB' });
  });

  it.each(['open', 'get'] as const)(
    'a browser read falls back to localStorage when the IndexedDB %s never answers, and the next read reopens it',
    async (step) => {
      desktop.enabled = false;
      const cache = await freshCache();
      idbRows.set('news:a', entry('from IndexedDB'));
      localStorage.setItem('worldmonitor-persistent-cache:news:a', JSON.stringify(entry('from localStorage')));
      const open = vi.spyOn(window.indexedDB, 'open');

      idb.hang = step;
      expect(await settlesWithin(5_500, () => cache.getPersistentCache('news:a')))
        .toMatchObject({ data: 'from localStorage' });
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('IndexedDB read failed'), expect.any(Error));

      idb.hang = null;
      expect(await settlesWithin(100, () => cache.getPersistentCache('news:a')))
        .toMatchObject({ data: 'from IndexedDB' });
      expect(open).toHaveBeenCalledTimes(2);
    },
  );

  // A dashboard load makes many reads one after another; at 5 s each, a stuck
  // backend held some requests back for more than 40 s.
  it.each([['desktop', true], ['browser', false]])(
    'reads after a timeout give up quickly until the backend answers again (%s)',
    async (_name, isDesktop) => {
      desktop.enabled = isDesktop;
      const cache = await freshCache();
      const stuck = isDesktop ? { hang: 'open' as const, delay: null } : { hang: 'get' as const, delay: 0 };
      idb.hang = stuck.hang;
      tauri.readDelayMs = stuck.delay;
      await settlesWithin(11_000, () => cache.getPersistentCache('news:a'));
      expect(await settlesWithin(1_100, () => cache.getPersistentCache('news:b'))).toBeNull();

      // One answer restores the full limit, so a slow read is a hit again.
      idb.hang = null;
      tauri.readDelayMs = 0;
      await cache.setPersistentCache('news:a', 'slow');
      expect(await cache.getPersistentCache('news:a')).toMatchObject({ data: 'slow' });
      if (!isDesktop) return;
      tauri.readDelayMs = 4_000;
      expect(await settlesWithin(4_100, () => cache.getPersistentCache('news:a'))).toMatchObject({ data: 'slow' });
    },
  );

  it('an answer that arrives after its read timed out restores the full limit', async () => {
    const cache = await freshCache();
    await cache.setPersistentCache('news:a', 'slow');
    tauri.readDelayMs = 6_000;
    vi.useFakeTimers();
    try {
      void cache.getPersistentCache('news:a');
      await vi.advanceTimersByTimeAsync(6_100);
    } finally {
      vi.useRealTimers();
    }
    tauri.readDelayMs = 4_000;
    expect(await settlesWithin(4_100, () => cache.getPersistentCache('news:a'))).toMatchObject({ data: 'slow' });
  });

  it('a read is a miss when every backend is stuck', async () => {
    const cache = await freshCache();
    tauri.readDelayMs = null;
    idb.hang = 'open';
    expect(await settlesWithin(11_000, () => cache.getPersistentCache('news:a'))).toBeNull();
  });

  // Healthy reads took up to 2.4 s on a dashboard load with a 6x slower CPU.
  it('a slow read still returns its entry', async () => {
    const cache = await freshCache();
    await cache.setPersistentCache('news:a', 'slow');
    tauri.readDelayMs = 4_000;
    expect(await settlesWithin(4_100, () => cache.getPersistentCache('news:a'))).toMatchObject({ data: 'slow' });
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('a circuit breaker still makes its live request, for every caller of the key', async () => {
    desktop.enabled = false;
    await freshCache();
    const { createCircuitBreaker } = await import('@/utils/circuit-breaker');
    const breaker = createCircuitBreaker<string>({ name: 'stuck-read', persistCache: true });
    idb.hang = 'open';
    const live = vi.fn(async () => 'live');
    expect(await settlesWithin(5_500, () => Promise.all([
      breaker.execute(live, 'default'),
      breaker.execute(live, 'default'),
    ]))).toEqual(['live', 'live']);
    // The key is loaded now, so a later call does not wait for storage again.
    expect(await settlesWithin(0, () => breaker.execute(live, 'default'))).toBe('live');
  });

  it.each([
    ['sends its request', 'no-store'],
    ['returns a response it cannot save', 'max-age=60'],
  ])('fetchWithProxy still %s', async (_name, cacheControl) => {
    desktop.enabled = false;
    await freshCache();
    const { fetchWithProxy } = await import('@/utils/proxy');
    idb.hang = 'open';
    const send = vi.fn(async () => new Response('live', { headers: { 'cache-control': cacheControl } }));
    vi.stubGlobal('fetch', send);
    try {
      const response = await settlesWithin(6_100, () => fetchWithProxy('/api/news'));
      expect(await response.text()).toBe('live');
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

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
  holdNextWrite: null as null | { release: () => void },
}));

vi.mock('@/services/runtime', () => ({ isDesktopRuntime: () => desktop.enabled }));
vi.mock('@/services/tauri-bridge', () => ({
  invokeTauri: async (command: string, payload: Record<string, unknown>) => {
    const key = payload.key as string;
    switch (command) {
      case 'write_cache_entry': {
        if (tauri.holdNextWrite === null && !tauri.failWrites) {
          tauri.entries.set(key, payload.value as string);
          return;
        }
        if (tauri.holdNextWrite) {
          const hold = tauri.holdNextWrite;
          await new Promise<void>((resolve) => { hold.release = resolve; });
        }
        throw new Error('cache payload exceeds 5 MiB');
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
            const primaryKey = keys[index++] as string;
            req.result = { primaryKey, continue: step };
            rows.delete(primaryKey);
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

  it('a desktop write that fails after a delete does not fall back and restore the entry', async () => {
    const cache = await freshCache();
    const hold = { release: () => {} };
    tauri.holdNextWrite = hold;
    const write = cache.setPersistentCache('news:big', { stale: true });

    await cache.deletePersistentCache('news:big');
    hold.release();
    await write;

    expect(idbRows.has('news:big')).toBe(false);
    expect(localStorage.getItem('worldmonitor-persistent-cache:news:big')).toBeNull();
  });

  it('a write that fails with no delete in between still falls back', async () => {
    const cache = await freshCache();
    const hold = { release: () => {} };
    tauri.holdNextWrite = hold;
    const write = cache.setPersistentCache('news:big', { fresh: true });
    await cache.deletePersistentCache('news:other');
    hold.release();
    await write;

    expect(idbRows.has('news:big')).toBe(true);
  });
});

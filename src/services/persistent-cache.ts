import { isDesktopRuntime } from './runtime';
import { invokeTauri } from './tauri-bridge';
import { isStorageQuotaExceeded, isQuotaError, markStorageQuotaExceeded } from '@/utils/storage-quota';
import { safeStorageKeys, safeStorageRemove } from '@/utils/safe-storage';
import { withTimeout } from '@/utils/with-timeout';

type CacheEnvelope<T> = {
  key: string;
  updatedAt: number;
  data: T;
};

const CACHE_PREFIX = 'worldmonitor-persistent-cache:';
const CACHE_DB_NAME = 'worldmonitor_persistent_cache';
const CACHE_DB_VERSION = 1;
const CACHE_STORE = 'entries';

let cacheDbPromise: Promise<IDBDatabase> | null = null;

function isIndexedDbAvailable(): boolean {
  return typeof window !== 'undefined' && typeof window.indexedDB !== 'undefined';
}

function getCacheDb(): Promise<IDBDatabase> {
  if (!isIndexedDbAvailable()) {
    return Promise.reject(new Error('IndexedDB unavailable'));
  }

  if (cacheDbPromise) return cacheDbPromise;

  cacheDbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(CACHE_DB_NAME, CACHE_DB_VERSION);

    request.onerror = () => reject(request.error ?? new Error('Failed to open cache IndexedDB'));

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(CACHE_STORE)) {
        db.createObjectStore(CACHE_STORE, { keyPath: 'key' });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onclose = () => { cacheDbPromise = null; };
      resolve(db);
    };
  });

  return cacheDbPromise;
}

async function getFromIndexedDb<T>(key: string): Promise<CacheEnvelope<T> | null> {
  const db = await getCacheDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CACHE_STORE, 'readonly');
    const store = tx.objectStore(CACHE_STORE);
    const request = store.get(key);
    request.onsuccess = () => resolve((request.result as CacheEnvelope<T> | undefined) ?? null);
    request.onerror = () => reject(request.error);
  });
}

function transactionError(tx: IDBTransaction, event?: Event): DOMException {
  return tx.error
    ?? (event?.target as IDBRequest | null)?.error
    ?? new DOMException('IndexedDB transaction failed', 'UnknownError');
}

async function setInIndexedDb<T>(payload: CacheEnvelope<T>): Promise<void> {
  const db = await getCacheDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CACHE_STORE, 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onerror = (event) => reject(transactionError(tx, event));
    tx.onabort = () => reject(tx.error ?? new DOMException('IndexedDB transaction aborted', 'AbortError'));
    tx.objectStore(CACHE_STORE).put(payload);
  });
}

async function deleteFromIndexedDbByPrefix(prefix: string): Promise<void> {
  const db = await getCacheDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CACHE_STORE, 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onerror = (event) => reject(transactionError(tx, event));
    tx.onabort = () => reject(tx.error ?? new DOMException('IndexedDB transaction aborted', 'AbortError'));

    const store = tx.objectStore(CACHE_STORE);
    const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`);
    const request = store.openKeyCursor(range);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      // iOS Safari kills in-flight IDB transactions when the tab backgrounds;
      // prefix-invalidation is idempotent so swallow TransactionInactiveError
      // and let the next invalidation call resume.
      try {
        store.delete(cursor.primaryKey);
        cursor.continue();
      } catch { /* tx died mid-iteration */ }
    };
    request.onerror = () => reject(request.error);
  });
}

// The old `typeof localStorage === 'undefined'` gate here never fired for the
// shape it was written for: Android WebView with DOM storage disabled exposes
// `localStorage` as NULL, and `typeof null` is `'object'`, so the function fell
// straight through to an unguarded `localStorage.length` (#7833). It was latent
// only because the sole caller wraps it in a bare catch.
function deleteFromLocalStorageByPrefix(prefix: string): void {
  const storagePrefix = `${CACHE_PREFIX}${prefix}`;
  for (const key of safeStorageKeys()) {
    if (key.startsWith(storagePrefix)) safeStorageRemove(key);
  }
}

export const __testing__ = { deleteFromLocalStorageByPrefix };

function validateBreakerPrefix(prefix: string): void {
  const trimmed = prefix.trim();
  const suffix = trimmed.slice('breaker:'.length);
  if (!trimmed.startsWith('breaker:') || suffix.length === 0 || !/\w/.test(suffix)) {
    throw new Error('deletePersistentCacheByPrefix requires a specific breaker: prefix');
  }
}

// A read that never settles would block the caller's network request (#12852).
// The limit is well above a slow but healthy read, which took up to 2.4 s on a
// dashboard load with a 6x slower CPU: giving up on one loses a cached entry.
// Callers read many keys in turn, so once a backend has timed out, reads give
// up on it sooner until it answers again.
const BACKEND_READ_MS = 5_000;
const STUCK_BACKEND_READ_MS = 500;
const stuckBackends = new Set<string>();

function readFrom<T>(backend: 'desktop' | 'idb', read: Promise<T>): Promise<T> {
  const answered = () => { stuckBackends.delete(backend); };
  void read.then(answered, answered);
  return withTimeout(
    read,
    stuckBackends.has(backend) ? STUCK_BACKEND_READ_MS : BACKEND_READ_MS,
    `persistent-cache-${backend}-read`,
    () => { stuckBackends.add(backend); },
  );
}

// A read-modify-write must not replace a temporarily unreadable entry with
// data merged against a miss or a lower-priority backend.
export async function getPersistentCache<T>(key: string, options?: { forUpdate: boolean }): Promise<CacheEnvelope<T> | null> {
  const pending = pendingForKey(key);
  if (pending.length > 0) {
    try {
      await withTimeout(Promise.all(pending), READ_WAIT_MS, 'persistent-cache-read-wait');
    } catch (error) {
      // Pending operations never reject, so this is the timeout. Reading storage
      // now could return an entry that is being deleted, so it is a miss.
      if (options?.forUpdate) throw error;
      return null;
    }
  }

  if (isDesktopRuntime()) {
    try {
      const value = await readFrom('desktop', invokeTauri<CacheEnvelope<T> | null>('read_cache_entry', { key }));
      return value ?? null;
    } catch (error) {
      if (options?.forUpdate) throw error;
      console.warn('[persistent-cache] Desktop read failed; falling back to browser storage', error);
    }
  }

  if (isIndexedDbAvailable()) {
    try {
      return await readFrom('idb', getFromIndexedDb<T>(key));
    } catch (error) {
      cacheDbPromise = null;
      if (options?.forUpdate) throw error;
      console.warn('[persistent-cache] IndexedDB read failed; falling back to localStorage', error);
    }
  }

  try {
    const raw = localStorage.getItem(`${CACHE_PREFIX}${key}`);
    return raw ? JSON.parse(raw) as CacheEnvelope<T> : null;
  } catch (error) {
    if (options?.forUpdate) throw error;
    return null;
  }
}

// Writes and deletes for the same key run one after another (#12687). A write
// that fails on one backend falls through to the next, so a delete has to see
// where it landed, and a write that starts after a delete must land after it.
// Running them in order covers every interleaving of a slow write, a delete
// and a newer write, on every backend. Reads wait for the operations pending
// on their key, because callers such as CircuitBreaker.clearCache() do not
// await the delete before the next read.
//
// Every wait is bounded, so a backend call that never settles cannot block its
// key until reload. A read gives up early because a fetch is waiting on it. An
// operation holds its place for longer, because a write that lands after it was
// given up on could bring back an entry deleted in the meantime. A delete gives
// each backend less than half of that, so it reaches all of them in its turn.
const READ_WAIT_MS = 500;
const OPERATION_HOLD_MS = 10_000;
const BACKEND_DELETE_MS = 4_000;

const keyQueues = new Map<string, Promise<void>>();
const prefixDeletes = new Set<{ prefix: string; done: Promise<void> }>();

function pendingForKey(key: string): Promise<void>[] {
  const pending = [...prefixDeletes].filter((entry) => key.startsWith(entry.prefix)).map((entry) => entry.done);
  const previous = keyQueues.get(key);
  if (previous) pending.push(previous);
  return pending;
}

// Starts `op` at once when nothing is pending, so it reaches storage before
// anything the caller does next. `done` never rejects.
function runAfter(before: Promise<void>[], op: () => Promise<void>): { result: Promise<void>; done: Promise<void> } {
  let release = () => {};
  const done = new Promise<void>((resolve) => { release = resolve; });
  const start = () => {
    const result = op();
    void withTimeout(result, OPERATION_HOLD_MS, 'persistent-cache-hold').then(release, release);
    return result;
  };
  return { result: before.length === 0 ? start() : Promise.all(before).then(start), done };
}

function runForKey(key: string, op: () => Promise<void>): Promise<void> {
  const { result, done } = runAfter(pendingForKey(key), op);
  keyQueues.set(key, done);
  void done.then(() => {
    if (keyQueues.get(key) === done) keyQueues.delete(key);
  });
  return result;
}

function runForPrefix(prefix: string, op: () => Promise<void>): Promise<void> {
  const before: Promise<void>[] = [];
  for (const [key, done] of keyQueues) {
    if (key.startsWith(prefix)) before.push(done);
  }
  for (const entry of prefixDeletes) {
    if (entry.prefix.startsWith(prefix) || prefix.startsWith(entry.prefix)) before.push(entry.done);
  }
  const { result, done } = runAfter(before, op);
  const entry = { prefix, done };
  prefixDeletes.add(entry);
  void done.then(() => prefixDeletes.delete(entry));
  return result;
}

export function setPersistentCache<T>(key: string, data: T, updatedAt = Date.now()): Promise<void> {
  const payload: CacheEnvelope<T> = { key, data, updatedAt };
  // Copied now because a queued write starts later, when the caller may have
  // changed `data`. Desktop keeps the JSON it sends to Tauri; browser storage
  // gets a structured clone, the same copy IndexedDB would have made.
  let desktopValue: string | null = null;
  if (isDesktopRuntime()) {
    try {
      desktopValue = JSON.stringify(payload);
    } catch (error) {
      console.warn('[persistent-cache] Desktop serialization failed; using browser storage', error);
    }
  }
  const browserCopy = desktopValue === null ? cloneEnvelope(payload) : null;
  return runForKey(key, () => writeToFirstWorkingBackend(
    key,
    desktopValue,
    // A desktop write only reaches browser storage when Tauri fails, so the
    // copy for that path is parsed from the JSON taken at call time.
    () => browserCopy ?? (JSON.parse(desktopValue as string) as CacheEnvelope<T>),
  ));
}

function cloneEnvelope<T>(payload: CacheEnvelope<T>): CacheEnvelope<T> {
  try {
    return structuredClone(payload);
  } catch {
    // Not cloneable: IndexedDB rejects it the same way, and the write falls
    // through to localStorage as before.
    return payload;
  }
}

async function writeToFirstWorkingBackend<T>(
  key: string,
  desktopValue: string | null,
  browserCopy: () => CacheEnvelope<T>,
): Promise<void> {
  if (desktopValue !== null) {
    try {
      await invokeTauri<void>('write_cache_entry', { key, value: desktopValue });
      return;
    } catch (error) {
      console.warn('[persistent-cache] Desktop write failed; falling back to browser storage', error);
    }
  }

  const payload = browserCopy();
  if (isIndexedDbAvailable() && !isStorageQuotaExceeded()) {
    try {
      await setInIndexedDb(payload);
      return;
    } catch (error) {
      if (isQuotaError(error)) markStorageQuotaExceeded();
      else console.warn('[persistent-cache] IndexedDB write failed; falling back to localStorage', error);
      cacheDbPromise = null;
    }
  }

  if (isStorageQuotaExceeded()) return;
  try {
    localStorage.setItem(`${CACHE_PREFIX}${key}`, JSON.stringify(payload));
  } catch (error) {
    if (isQuotaError(error)) markStorageQuotaExceeded();
  }
}

async function deleteFromIndexedDb(key: string): Promise<void> {
  const db = await getCacheDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CACHE_STORE, 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onerror = (event) => reject(transactionError(tx, event));
    tx.onabort = () => reject(tx.error ?? new DOMException('IndexedDB transaction aborted', 'AbortError'));
    tx.objectStore(CACHE_STORE).delete(key);
  });
}

// An entry can live in any backend a write fell through to, so deletes clear
// every backend instead of stopping at the first that succeeds (#12687).
export function deletePersistentCache(key: string): Promise<void> {
  return runForKey(key, async () => {
    if (isDesktopRuntime()) {
      try {
        await withTimeout(invokeTauri<void>('delete_cache_entry', { key }), BACKEND_DELETE_MS, 'persistent-cache-desktop-delete');
      } catch (error) {
        console.warn('[persistent-cache] Desktop delete failed; still clearing browser storage', error);
      }
    }

    if (isIndexedDbAvailable()) {
      try {
        await withTimeout(deleteFromIndexedDb(key), BACKEND_DELETE_MS, 'persistent-cache-idb-delete');
      } catch (error) {
        console.warn('[persistent-cache] IndexedDB delete failed', error);
        cacheDbPromise = null;
      }
    }

    // Not skipped when the quota is exceeded: a removal frees space.
    try {
      localStorage.removeItem(`${CACHE_PREFIX}${key}`);
    } catch {
      // Ignore
    }
  });
}

export async function deletePersistentCacheByPrefix(prefix: string): Promise<void> {
  validateBreakerPrefix(prefix);

  await runForPrefix(prefix, async () => {
    if (isDesktopRuntime()) {
      try {
        await withTimeout(invokeTauri<void>('delete_cache_entries_by_prefix', { prefix }), BACKEND_DELETE_MS, 'persistent-cache-desktop-prefix-delete');
      } catch (error) {
        console.warn('[persistent-cache] Desktop prefix delete failed; still clearing browser storage', error);
      }
    }

    if (isIndexedDbAvailable()) {
      try {
        await withTimeout(deleteFromIndexedDbByPrefix(prefix), BACKEND_DELETE_MS, 'persistent-cache-idb-prefix-delete');
      } catch (error) {
        console.warn('[persistent-cache] IndexedDB prefix delete failed', error);
        cacheDbPromise = null;
      }
    }

    try {
      deleteFromLocalStorageByPrefix(prefix);
    } catch {
      // Ignore
    }
  });
}

export function cacheAgeMs(updatedAt: number): number {
  return Math.max(0, Date.now() - updatedAt);
}

export function describeFreshness(updatedAt: number): string {
  const age = cacheAgeMs(updatedAt);
  const mins = Math.floor(age / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

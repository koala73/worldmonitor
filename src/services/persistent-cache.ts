import { isDesktopRuntime } from './runtime';
import { invokeTauri } from './tauri-bridge';
import { isStorageQuotaExceeded, isQuotaError, markStorageQuotaExceeded } from '@/utils/storage-quota';
import { safeStorageKeys, safeStorageRemove } from '@/utils/safe-storage';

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

export async function getPersistentCache<T>(key: string): Promise<CacheEnvelope<T> | null> {
  if (isDesktopRuntime()) {
    try {
      const value = await invokeTauri<CacheEnvelope<T> | null>('read_cache_entry', { key });
      return value ?? null;
    } catch (error) {
      console.warn('[persistent-cache] Desktop read failed; falling back to browser storage', error);
    }
  }

  if (isIndexedDbAvailable()) {
    try {
      return await getFromIndexedDb<T>(key);
    } catch (error) {
      console.warn('[persistent-cache] IndexedDB read failed; falling back to localStorage', error);
      cacheDbPromise = null;
    }
  }

  try {
    const raw = localStorage.getItem(`${CACHE_PREFIX}${key}`);
    return raw ? JSON.parse(raw) as CacheEnvelope<T> : null;
  } catch {
    return null;
  }
}

// Desktop writes still waiting on `write_cache_entry`. A delete marks the ones
// it covers, so a write that finishes after the delete cannot bring the entry
// back: a failed one does not fall back to browser storage, and a successful
// one removes what it stored unless a newer write for the key has started
// since (#12687).
type PendingDesktopWrite = { key: string; seq: number; invalidatedAt: number | null };

const pendingDesktopWrites = new Set<PendingDesktopWrite>();
// Sequence number of the latest desktop write started per key. Entries are
// kept, so the map is bounded by the number of distinct cache keys.
const latestDesktopWriteSeq = new Map<string, number>();
let desktopWriteSeq = 0;

function invalidatePendingDesktopWrites(matches: (key: string) => boolean): void {
  for (const write of pendingDesktopWrites) {
    if (matches(write.key)) write.invalidatedAt = desktopWriteSeq;
  }
}

function startedAfterInvalidation(write: PendingDesktopWrite): boolean {
  return write.invalidatedAt !== null
    && (latestDesktopWriteSeq.get(write.key) ?? 0) > write.invalidatedAt;
}

export async function setPersistentCache<T>(key: string, data: T, updatedAt = Date.now()): Promise<void> {
  const payload: CacheEnvelope<T> = { key, data, updatedAt };

  if (isDesktopRuntime()) {
    const write: PendingDesktopWrite = { key, seq: ++desktopWriteSeq, invalidatedAt: null };
    pendingDesktopWrites.add(write);
    latestDesktopWriteSeq.set(key, write.seq);
    try {
      await invokeTauri<void>('write_cache_entry', { key, value: JSON.stringify(payload) });
      if (write.invalidatedAt !== null && !startedAfterInvalidation(write)) {
        try {
          await invokeTauri<void>('delete_cache_entry', { key });
        } catch {
          // Best effort, like the delete that invalidated this write
        }
      }
      return;
    } catch (error) {
      if (write.invalidatedAt !== null) return;
      console.warn('[persistent-cache] Desktop write failed; falling back to browser storage', error);
    } finally {
      pendingDesktopWrites.delete(write);
    }
  }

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

// A write that fails on one backend falls through to the next (Tauri, then
// IndexedDB, then localStorage), so an entry can live in any of them. Deletes
// therefore clear every backend instead of stopping at the first that
// succeeds (#12687).
export async function deletePersistentCache(key: string): Promise<void> {
  if (isDesktopRuntime()) {
    invalidatePendingDesktopWrites((pending) => pending === key);
    try {
      await invokeTauri<void>('delete_cache_entry', { key });
    } catch {
      // Still clear browser storage below
    }
  }

  if (isIndexedDbAvailable()) {
    try {
      await deleteFromIndexedDb(key);
    } catch (error) {
      console.warn('[persistent-cache] IndexedDB delete failed', error);
      cacheDbPromise = null;
    }
  }

  if (isStorageQuotaExceeded()) return;
  try {
    localStorage.removeItem(`${CACHE_PREFIX}${key}`);
  } catch {
    // Ignore
  }
}

export async function deletePersistentCacheByPrefix(prefix: string): Promise<void> {
  validateBreakerPrefix(prefix);

  if (isDesktopRuntime()) {
    invalidatePendingDesktopWrites((pending) => pending.startsWith(prefix));
    try {
      await invokeTauri<void>('delete_cache_entries_by_prefix', { prefix });
    } catch {
      // Still clear browser storage below
    }
  }

  if (isIndexedDbAvailable()) {
    try {
      await deleteFromIndexedDbByPrefix(prefix);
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

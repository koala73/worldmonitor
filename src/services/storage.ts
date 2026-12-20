const DB_NAME = 'worldmonitor_db';
const DB_VERSION = 1;

interface BaselineEntry {
  key: string;
  counts: number[];
  timestamps: number[];
  avg7d: number;
  avg30d: number;
  lastUpdated: number;
}

let db: IDBDatabase | null = null;

// Environments where `indexedDB` is unavailable: Firefox/Brave private mode,
// some embedded webviews, sandboxed iframes, and any non-browser context that
// somehow loads this chunk. Pre-fix: `indexedDB.open(...)` threw
// `ReferenceError: indexedDB is not defined` as an unhandled rejection
// (Sentry WORLDMONITOR-7479081164). Now: probe up-front and reject with a
// named error that `withTransaction` recognises and degrades gracefully.
//
// The browser can also refuse the open itself: Chrome rejects with
// `UnknownError: The user denied permission to access the database.` when site
// storage is blocked, and sandboxed origins throw `SecurityError`
// synchronously (Sentry WORLDMONITOR-1D1). Those DOMExceptions mean the same
// thing, so they surface as IndexedDBUnavailableError with the browser error
// kept as `cause`.
export class IndexedDBUnavailableError extends Error {
  constructor(cause?: unknown) {
    super('IndexedDB is not available in this environment', cause === undefined ? undefined : { cause });
    this.name = 'IndexedDBUnavailableError';
  }
}

function asUnavailable(err: unknown): unknown {
  return err instanceof DOMException ? new IndexedDBUnavailableError(err) : err;
}

export async function initDB(): Promise<IDBDatabase> {
  if (db) return db;
  if (typeof indexedDB === 'undefined') {
    throw new IndexedDBUnavailableError();
  }

  return new Promise((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (err) {
      reject(asUnavailable(err));
      return;
    }

    request.onerror = () => reject(asUnavailable(request.error));

    request.onsuccess = () => {
      db = request.result;
      db.onclose = () => { db = null; };
      resolve(db);
    };

    request.onupgradeneeded = (event) => {
      const database = (event.target as IDBOpenDBRequest).result;

      if (!database.objectStoreNames.contains('baselines')) {
        database.createObjectStore('baselines', { keyPath: 'key' });
      }

      if (!database.objectStoreNames.contains('snapshots')) {
        const store = database.createObjectStore('snapshots', { keyPath: 'timestamp' });
        store.createIndex('by_time', 'timestamp');
      }
    };
  });
}

/**
 * Whether the database can be opened right now. False only when the browser
 * has no IndexedDB or refuses it; other failures still reject. A failed open
 * is not cached, so a later call retries.
 */
export async function isStorageAvailable(): Promise<boolean> {
  try {
    await initDB();
    return true;
  } catch (err) {
    if (err instanceof IndexedDBUnavailableError) return false;
    throw err;
  }
}

/**
 * Open the database during dashboard boot. The database only holds baselines
 * and playback snapshots, so a browser that refuses storage must not stop the
 * app: report false and let reads degrade. Other failures still reject.
 */
export async function openStorageForBoot(): Promise<boolean> {
  const available = await isStorageAvailable();
  if (!available) {
    console.warn('[Storage] IndexedDB unavailable; baselines and snapshots are disabled');
  }
  return available;
}

/**
 * A read that could not be performed. Distinct from "the key is not there":
 * a caller that reads, modifies and writes back must tell those apart, or it
 * rebuilds durable state from an absence it only imagined.
 */
export class StorageReadUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'StorageReadUnavailableError';
  }
}

async function withTransaction<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore, tx: IDBTransaction) => IDBRequest | void,
  extractResult?: boolean,
  /**
   * Readonly only. `false` (the default) degrades a failed read to `undefined`,
   * which is right where absence is a default — a playback UI with no snapshots
   * renders empty either way. `true` throws instead, for a read whose result
   * decides what gets written back.
   */
  failClosed = false,
): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const database = await initDB();
      return await new Promise<T>((resolve, reject) => {
        const tx = database.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        const request = fn(store, tx);
        if (request && extractResult !== false) {
          request.onsuccess = () => resolve(request.result as T);
          request.onerror = () => reject(request.error);
        } else {
          tx.oncomplete = () => resolve(undefined as T);
          // A request-level error bubbles to `tx.onerror` before the transaction
          // aborts, so `tx.error` is still null there; read the request's error.
          tx.onerror = (event) => reject(
            tx.error
            ?? (event?.target as IDBRequest | null)?.error
            ?? new DOMException('IndexedDB transaction failed', 'UnknownError'),
          );
          // A commit-time failure (QuotaExceededError) fires only `abort`.
          tx.onabort = () => reject(tx.error ?? new DOMException('IndexedDB transaction aborted', 'AbortError'));
        }
      });
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'InvalidStateError') {
        db = null;
        if (attempt === 0) continue;
        console.warn('[Storage] IndexedDB connection closing after retry');
        if (mode === 'readwrite') throw new DOMException('IndexedDB write failed — connection closing', 'InvalidStateError');
        if (failClosed) throw new StorageReadUnavailableError('IndexedDB read failed — connection closing', { cause: err });
        return undefined as T;
      }
      // Environments without IndexedDB (private mode, some webviews) hit
      // this branch. Degrade silently for reads; throw a typed error on
      // writes so callers can opt into different handling.
      if (err instanceof IndexedDBUnavailableError) {
        if (mode === 'readwrite' || failClosed) throw err;
        return undefined as T;
      }
      throw err;
    }
  }
  throw new Error('IndexedDB transaction failed after retry');
}

export async function getBaseline(key: string): Promise<BaselineEntry | null> {
  const result = await withTransaction<BaselineEntry | undefined>(
    'baselines', 'readonly', (store) => store.get(key), true,
  );
  return result || null;
}

/**
 * `getBaseline` for the read-modify-write below, where a failed read must not
 * pass for `null`. The degrading read returns `null` both when the key has
 * never been written and when the connection closed mid-read, and
 * `updateBaseline` reads that as "start a fresh baseline" — so it rebuilds a
 * one-sample entry and puts it over up to 30 days of counts. The put lands:
 * the failing read nulls the cached handle, so the write opens a new
 * connection, which succeeds.
 */
async function readBaselineOrThrow(key: string): Promise<BaselineEntry | null> {
  const result = await withTransaction<BaselineEntry | undefined>(
    'baselines', 'readonly', (store) => store.get(key), true, true,
  );
  return result || null;
}

export async function updateBaseline(key: string, currentCount: number): Promise<BaselineEntry> {
  const now = Date.now();
  const DAY_MS = 24 * 60 * 60 * 1000;

  let entry = await readBaselineOrThrow(key);

  if (!entry) {
    entry = {
      key,
      counts: [currentCount],
      timestamps: [now],
      avg7d: currentCount,
      avg30d: currentCount,
      lastUpdated: now,
    };
  } else {
    entry.counts.push(currentCount);
    entry.timestamps.push(now);

    const cutoff30d = now - 30 * DAY_MS;
    const validIndices = entry.timestamps
      .map((t, i) => (t > cutoff30d ? i : -1))
      .filter(i => i >= 0);

    entry.counts = validIndices.map(i => entry!.counts[i]!);
    entry.timestamps = validIndices.map(i => entry!.timestamps[i]!);

    const cutoff7d = now - 7 * DAY_MS;
    const last7dCounts = entry.counts.filter((_, i) => entry!.timestamps[i]! > cutoff7d);

    entry.avg7d = last7dCounts.length > 0
      ? last7dCounts.reduce((a, b) => a + b, 0) / last7dCounts.length
      : currentCount;

    entry.avg30d = entry.counts.length > 0
      ? entry.counts.reduce((a, b) => a + b, 0) / entry.counts.length
      : currentCount;

    entry.lastUpdated = now;
  }

  await withTransaction<void>(
    'baselines', 'readwrite', (store) => { store.put(entry); }, false,
  );
  return entry!;
}

export function calculateDeviation(current: number, baseline: BaselineEntry): {
  zScore: number;
  percentChange: number;
  level: 'normal' | 'elevated' | 'spike' | 'quiet';
} {
  const avg = baseline.avg7d;
  const counts = baseline.counts;

  if (counts.length < 3) {
    return { zScore: 0, percentChange: 0, level: 'normal' };
  }

  const variance = counts.reduce((sum, c) => sum + (c - avg) ** 2, 0) / counts.length;
  const stdDev = Math.sqrt(variance) || 1;

  const zScore = (current - avg) / stdDev;
  const percentChange = avg > 0 ? ((current - avg) / avg) * 100 : 0;

  let level: 'normal' | 'elevated' | 'spike' | 'quiet' = 'normal';
  if (zScore > 2.5) level = 'spike';
  else if (zScore > 1.5) level = 'elevated';
  else if (zScore < -2) level = 'quiet';

  return {
    zScore: Math.round(zScore * 100) / 100,
    percentChange: Math.round(percentChange),
    level,
  };
}

// Snapshot types and functions
export interface DashboardSnapshot {
  timestamp: number;
  events: unknown[];
  marketPrices: Record<string, number>;
  predictions: Array<{ title: string; yesPrice: number }>;
  hotspotLevels: Record<string, string>;
}

const SNAPSHOT_RETENTION_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export async function saveSnapshot(snapshot: DashboardSnapshot): Promise<void> {
  await withTransaction<void>(
    'snapshots', 'readwrite', (store) => { store.put(snapshot); }, false,
  );
}

export async function getSnapshots(fromTime?: number, toTime?: number): Promise<DashboardSnapshot[]> {
  const from = fromTime ?? Date.now() - SNAPSHOT_RETENTION_DAYS * DAY_MS;
  const to = toTime ?? Date.now();

  return (await withTransaction<DashboardSnapshot[]>(
    'snapshots', 'readonly',
    (store) => store.index('by_time').getAll(IDBKeyRange.bound(from, to)),
    true,
  )) || [];
}

export async function getSnapshotAt(timestamp: number): Promise<DashboardSnapshot | null> {
  const snapshots = await getSnapshots(timestamp - 15 * 60 * 1000, timestamp + 15 * 60 * 1000);
  if (snapshots.length === 0) return null;

  // Find closest snapshot to requested time
  return snapshots.reduce((closest, snap) =>
    Math.abs(snap.timestamp - timestamp) < Math.abs(closest.timestamp - timestamp) ? snap : closest
  );
}

export async function cleanOldSnapshots(): Promise<void> {
  const cutoff = Date.now() - SNAPSHOT_RETENTION_DAYS * DAY_MS;

  await withTransaction<void>(
    'snapshots', 'readwrite',
    (store, tx) => {
      const request = store.index('by_time').openCursor(IDBKeyRange.upperBound(cutoff));
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        // iOS Safari kills in-flight IDB transactions when the tab backgrounds;
        // cleanup is idempotent so swallow TransactionInactiveError and resume next run.
        try { cursor.delete(); cursor.continue(); } catch { /* tx died mid-cleanup */ }
      };
      void tx;
    },
    false,
  );
}

export async function getSnapshotTimestamps(): Promise<number[]> {
  return (await withTransaction<number[]>(
    'snapshots', 'readonly', (store) => store.getAllKeys() as IDBRequest<number[]>, true,
  )) || [];
}

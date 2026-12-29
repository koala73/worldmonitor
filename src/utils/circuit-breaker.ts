import { isDesktopRuntime } from '@/services/desktop-runtime';

interface CircuitState {
  failures: number;
  cooldownUntil: number;
  lastError?: string;
}

interface CacheEntry<T> {
  data: T;
  timestamp: number;
}

type StaleRefreshOutcome<T> =
  | { kind: 'cacheable'; data: T }
  | { kind: 'not-cacheable' }
  | { kind: 'failed' };

type RecoveryProbeOutcome<T> =
  | { kind: 'success'; data: T }
  | { kind: 'failed' };

export type BreakerDataMode = 'live' | 'cached' | 'unavailable';

export interface BreakerDataState {
  mode: BreakerDataMode;
  timestamp: number | null;
  offline: boolean;
}

export interface CircuitBreakerOptions<T = unknown> {
  name: string;
  maxFailures?: number;
  cooldownMs?: number;
  cacheTtlMs?: number;
  /** Persist cache to IndexedDB across page reloads. Default: false.
   *  Opt-in only — cached payloads must be JSON-safe (no Date objects).
   *  Auto-disabled when cacheTtlMs === 0. */
  persistCache?: boolean;
  /** Revive deserialized data after loading from persistent storage.
   *  Use this to convert JSON-parsed strings back to Date objects or other
   *  non-JSON-safe types. Called only on data loaded from IndexedDB. */
  revivePersistedData?: (data: T) => T;
  /** Maximum in-memory cache entries before LRU eviction. Default: 256. */
  maxCacheEntries?: number;
  /** Override the global 24h persistent stale ceiling for this breaker.
   *  Persistent entries older than this are discarded during hydration.
   *  Useful for time-sensitive data (e.g. risk scores → 1h). */
  persistentStaleCeilingMs?: number;
  /** Bound for a half-open recovery probe. Default 30s. A timed-out probe
   *  records a failure (reopening cooldown unless a concurrent success reset
   *  failures below `maxFailures - 1`) and ignores a late `fn()` settlement. */
  recoveryProbeTimeoutMs?: number;
}

const DEFAULT_MAX_FAILURES = 2;
const DEFAULT_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const PERSISTENT_STALE_CEILING_MS = 24 * 60 * 60 * 1000; // 24h — discard persistent entries older than this
const DEFAULT_CACHE_KEY = '__default__';
const DEFAULT_MAX_CACHE_ENTRIES = 256;
const DEFAULT_RECOVERY_PROBE_TIMEOUT_MS = 30_000;

function isDesktopOfflineMode(): boolean {
  // The shared detector, not a raw window.__TAURI__ read: the raw read said
  // "web" in every desktop configuration that has no bridge global at that
  // moment, so the offline stale-cache path never engaged there (#5912).
  return isDesktopRuntime() && typeof navigator !== 'undefined' && navigator.onLine === false;
}

export class CircuitBreaker<T> {
  private state: CircuitState = { failures: 0, cooldownUntil: 0 };
  private cache = new Map<string, CacheEntry<T>>();
  private name: string;
  private maxFailures: number;
  private cooldownMs: number;
  private cacheTtlMs: number;
  private persistEnabled: boolean;
  private revivePersistedData: ((data: T) => T) | undefined;
  private persistentLoadedKeys = new Set<string>();
  private persistentLoadPromises = new Map<string, Promise<void>>();
  private lastDataState: BreakerDataState = { mode: 'unavailable', timestamp: null, offline: false };
  private backgroundRefreshPromises = new Map<string, Promise<StaleRefreshOutcome<T>>>();
  private recoveryProbeInFlight = false;
  private recoveryProbePromise: Promise<RecoveryProbeOutcome<T>> | null = null;
  private recoveryProbeCacheKey: string | null = null;
  private recoveryProbeClearSeq = 0;
  private recoveryProbeRequired = false;
  private recoveryProbeGeneration = 0;
  private cacheClearSeq = 0;
  private globalCacheClearSeq = 0;
  private keyCacheClearSeq = new Map<string, number>();
  private inFlightCacheOps = new Map<string, number>();
  private maxCacheEntries: number;
  private persistentStaleCeilingMs: number;
  private recoveryProbeTimeoutMs: number;

  constructor(options: CircuitBreakerOptions<T>) {
    this.name = options.name;
    this.maxFailures = options.maxFailures ?? DEFAULT_MAX_FAILURES;
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.persistEnabled = this.cacheTtlMs === 0
      ? false
      : (options.persistCache ?? false);
    this.revivePersistedData = options.revivePersistedData;
    this.maxCacheEntries = options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
    const rawCeiling = options.persistentStaleCeilingMs ?? PERSISTENT_STALE_CEILING_MS;
    this.persistentStaleCeilingMs = Number.isFinite(rawCeiling) && rawCeiling >= 0 ? rawCeiling : PERSISTENT_STALE_CEILING_MS;
    const rawProbeTimeout = options.recoveryProbeTimeoutMs ?? DEFAULT_RECOVERY_PROBE_TIMEOUT_MS;
    this.recoveryProbeTimeoutMs = Number.isFinite(rawProbeTimeout) && rawProbeTimeout > 0
      ? rawProbeTimeout
      : DEFAULT_RECOVERY_PROBE_TIMEOUT_MS;
  }

  private resolveCacheKey(cacheKey?: string): string {
    const key = cacheKey?.trim();
    return key && key.length > 0 ? key : DEFAULT_CACHE_KEY;
  }

  private isStateOnCooldown(): boolean {
    return Date.now() < this.state.cooldownUntil;
  }

  /** Move an expired or caller-cancelled breaker into one bounded recovery probe.
   *
   *  Cooldown reads must stay side-effect-free; recovery is decided only when
   *  execute() is ready to start a new upstream call. Setting failures to
   *  `maxFailures - 1` makes a failed probe reopen the breaker immediately,
   *  unless an older in-flight call or `recordSuccess()` succeeds during the
   *  probe and resets `failures` to 0 (leaving a `maxFailures >= 2` breaker
   *  closed at 1 failure, since the upstream just responded).
   *  Caller-owned cancellation keeps the next upstream call in half-open mode
   *  without starting a cooldown that would block unrelated callers.
   *  Call this only when creating that call — never when joining an in-flight
   *  SWR — so the matching finally always owns the flag.
   */
  private beginRecoveryProbeIfCooldownExpired(cacheKey: string, ownerStartSeq: number): boolean {
    if (
      this.isStateOnCooldown()
      || this.recoveryProbeInFlight
      || (this.state.cooldownUntil === 0 && !this.recoveryProbeRequired)
    ) {
      return false;
    }
    this.state.cooldownUntil = 0;
    this.state.failures = Math.max(0, this.maxFailures - 1);
    this.recoveryProbeRequired = false;
    this.recoveryProbeGeneration += 1;
    this.recoveryProbeInFlight = true;
    this.recoveryProbeCacheKey = cacheKey;
    // Waiters share the result only if no clear has hit this key since the
    // owning execute() began; that is the same fence its own cache write uses.
    this.recoveryProbeClearSeq = ownerStartSeq;
    return true;
  }

  private isCurrentRecoveryProbe(generation: number): boolean {
    return this.recoveryProbeInFlight && this.recoveryProbeGeneration === generation;
  }

  private requireRecoveryProbeRetry(generation: number): void {
    if (this.isCurrentRecoveryProbe(generation)) {
      this.recoveryProbeRequired = true;
    }
  }

  private finishRecoveryProbe(generation: number): void {
    if (!this.isCurrentRecoveryProbe(generation)) return;
    this.recoveryProbeInFlight = false;
    this.recoveryProbePromise = null;
    this.recoveryProbeCacheKey = null;
    this.recoveryProbeGeneration += 1;
  }

  private runWithTimeout<R>(fn: () => Promise<R>, timeoutMs: number): Promise<R> {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return fn();
    return new Promise<R>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`[${this.name}] Recovery probe timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      fn().then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  private getPersistKey(cacheKey: string): string {
    return cacheKey === DEFAULT_CACHE_KEY
      ? `breaker:${this.name}`
      : `breaker:${this.name}:${cacheKey}`;
  }

  private getCacheEntry(cacheKey: string): CacheEntry<T> | null {
    return this.cache.get(cacheKey) ?? null;
  }

  private isCacheEntryFresh(entry: CacheEntry<T>, now = Date.now()): boolean {
    return now - entry.timestamp < this.cacheTtlMs;
  }

  /** Move a key to the most-recent position after a cache-backed read. */
  private touchCacheKey(cacheKey: string): void {
    const entry = this.cache.get(cacheKey);
    if (entry !== undefined) {
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, entry);
    }
  }

  private evictCacheKey(cacheKey: string): void {
    this.cache.delete(cacheKey);
    this.backgroundRefreshPromises.delete(cacheKey);
    this.persistentLoadPromises.delete(cacheKey);
    this.persistentLoadedKeys.delete(cacheKey);
  }

  private retainCacheOperation(cacheKey: string): void {
    this.inFlightCacheOps.set(cacheKey, (this.inFlightCacheOps.get(cacheKey) ?? 0) + 1);
  }

  private beginCacheOperation(cacheKey: string): number {
    const startSeq = this.cacheClearSeq;
    this.retainCacheOperation(cacheKey);
    return startSeq;
  }

  private endCacheOperation(cacheKey: string): void {
    const remaining = (this.inFlightCacheOps.get(cacheKey) ?? 1) - 1;
    if (remaining <= 0) {
      this.inFlightCacheOps.delete(cacheKey);
      this.keyCacheClearSeq.delete(cacheKey);
    } else {
      this.inFlightCacheOps.set(cacheKey, remaining);
    }
  }

  private invalidateCacheKeyOperations(cacheKey: string): void {
    if (this.inFlightCacheOps.has(cacheKey)) {
      this.cacheClearSeq += 1;
      this.keyCacheClearSeq.set(cacheKey, this.cacheClearSeq);
    }
  }

  private invalidateAllCacheOperations(): void {
    this.cacheClearSeq += 1;
    this.globalCacheClearSeq = this.cacheClearSeq;
    this.keyCacheClearSeq.clear();
  }

  private isCacheClearedSince(cacheKey: string, startSeq: number): boolean {
    return this.globalCacheClearSeq > startSeq
      || (this.keyCacheClearSeq.get(cacheKey) ?? 0) > startSeq;
  }

  private evictOldest(): void {
    const oldest = this.cache.keys().next().value;
    if (oldest !== undefined) {
      this.evictCacheKey(oldest);
      if (this.persistEnabled) {
        this.deletePersistentCache(oldest);
      }
    }
  }

  /** Evict oldest cache entries when the cache exceeds maxCacheEntries. */
  private evictIfNeeded(): void {
    while (this.cache.size > this.maxCacheEntries) {
      this.evictOldest();
    }
  }

  /** Hydrate in-memory cache from persistent storage on first call. */
  private hydratePersistentCache(cacheKey: string): Promise<void> {
    if (this.persistentLoadedKeys.has(cacheKey)) return Promise.resolve();

    const existingPromise = this.persistentLoadPromises.get(cacheKey);
    if (existingPromise) return existingPromise;

    const startSeq = this.beginCacheOperation(cacheKey);
    let loadPromise!: Promise<void>;
    loadPromise = (async () => {
      try {
        const { getPersistentCache } = await import('../services/persistent-cache');
        const entry = await getPersistentCache<T>(this.getPersistKey(cacheKey));
        if (this.isCacheClearedSince(cacheKey, startSeq)) return;
        if (entry == null || entry.data === undefined || entry.data === null) return;

        const age = Date.now() - entry.updatedAt;
        if (age > this.persistentStaleCeilingMs) return;

        // Only hydrate if in-memory cache is empty (don't overwrite live data)
        if (this.getCacheEntry(cacheKey) === null) {
          const data = this.revivePersistedData ? this.revivePersistedData(entry.data) : entry.data;
          if (this.isCacheClearedSince(cacheKey, startSeq)) return;
          this.cache.set(cacheKey, { data, timestamp: entry.updatedAt });
          this.evictIfNeeded();
          // lastDataState is intentionally left untouched here. hydrate only
          // ever runs from inside execute(), which recomputes lastDataState
          // right after — synchronously on the cooldown/fresh/SWR-stale paths,
          // and after the live fetch on the path where the hydrated entry is
          // immediately evicted by shouldCache. It previously wrote
          // { mode: withinTtl ? 'cached' : 'unavailable', timestamp:
          // entry.updatedAt, offline: false }, which for a stale entry produced
          // 'unavailable' paired with a non-null timestamp — a combo no other
          // producer in this file emits — and on that eviction path could leak
          // to an external getDataState() for the whole fetch. Removing it is
          // what makes that window safe too (#6781 / audit R22).
        }
      } catch (err) {
        console.warn(`[${this.name}] Persistent cache hydration failed:`, err);
      } finally {
        if (!this.isCacheClearedSince(cacheKey, startSeq)) {
          this.persistentLoadedKeys.add(cacheKey);
        }
        if (this.persistentLoadPromises.get(cacheKey) === loadPromise) {
          this.persistentLoadPromises.delete(cacheKey);
        }
        this.endCacheOperation(cacheKey);
      }
    })();

    this.persistentLoadPromises.set(cacheKey, loadPromise);
    return loadPromise;
  }

  /** Fire-and-forget write to persistent storage. */
  private writePersistentCache(data: T, cacheKey: string): void {
    import('../services/persistent-cache').then(({ setPersistentCache }) => {
      setPersistentCache(this.getPersistKey(cacheKey), data).catch(() => {});
    }).catch(() => {});
  }

  /** Fire-and-forget delete from persistent storage. */
  private deletePersistentCache(cacheKey: string): void {
    import('../services/persistent-cache').then(({ deletePersistentCache }) => {
      deletePersistentCache(this.getPersistKey(cacheKey)).catch(() => {});
    }).catch(() => {});
  }

  /** Fire-and-forget delete for all persistent entries owned by this breaker. */
  private deleteAllPersistentCache(): void {
    import('../services/persistent-cache').then(({ deletePersistentCache, deletePersistentCacheByPrefix }) => {
      const baseKey = this.getPersistKey(DEFAULT_CACHE_KEY);
      deletePersistentCache(baseKey).catch(() => {});
      deletePersistentCacheByPrefix(`${baseKey}:`).catch(() => {});
    }).catch(() => {});
  }

  isOnCooldown(): boolean {
    return this.isStateOnCooldown();
  }

  getCooldownRemaining(): number {
    if (!this.isStateOnCooldown()) return 0;
    return Math.max(0, Math.ceil((this.state.cooldownUntil - Date.now()) / 1000));
  }

  getStatus(): string {
    if (this.lastDataState.offline) {
      return this.lastDataState.mode === 'cached'
        ? 'offline mode (serving cached data)'
        : 'offline mode (live API unavailable)';
    }
    if (this.isOnCooldown()) {
      return `temporarily unavailable (retry in ${this.getCooldownRemaining()}s)`;
    }
    return 'ok';
  }

  getDataState(): BreakerDataState {
    return { ...this.lastDataState };
  }

  getCached(cacheKey?: string): T | null {
    const resolvedKey = this.resolveCacheKey(cacheKey);
    const entry = this.getCacheEntry(resolvedKey);
    if (entry !== null && this.isCacheEntryFresh(entry)) {
      this.touchCacheKey(resolvedKey);
      return entry.data;
    }
    return null;
  }

  /** Return fresh cache data only; expired entries require the explicit stale accessor below. */
  getCachedOrDefault(defaultValue: T, cacheKey?: string): T {
    const resolvedKey = this.resolveCacheKey(cacheKey);
    return this.getCached(resolvedKey) ?? defaultValue;
  }

  /** Return a cache entry even after its TTL, for explicit stale fallbacks. */
  getCachedOrDefaultStale(defaultValue: T, cacheKey?: string): T {
    const resolvedKey = this.resolveCacheKey(cacheKey);
    return this.getCacheEntry(resolvedKey)?.data ?? defaultValue;
  }

  /** Return the timestamp (epoch ms) of a cached entry (in-memory or hydrated), or null if absent. */
  getCacheTimestamp(cacheKey?: string): number | null {
    const resolvedKey = this.resolveCacheKey(cacheKey);
    return this.getCacheEntry(resolvedKey)?.timestamp ?? null;
  }

  getKnownCacheKeys(): string[] {
    return [...this.cache.keys()];
  }

  private markSuccess(timestamp: number): void {
    this.state.failures = 0;
    this.state.cooldownUntil = 0;
    this.state.lastError = undefined;
    this.recoveryProbeRequired = false;
    this.lastDataState = { mode: 'live', timestamp, offline: false };
  }

  private writeCacheEntry(data: T, cacheKey: string, timestamp: number, persist = this.persistEnabled): void {
    // Delete first so re-insert moves key to most-recent position
    this.cache.delete(cacheKey);
    this.cache.set(cacheKey, { data, timestamp });
    this.evictIfNeeded();

    if (persist) {
      this.writePersistentCache(data, cacheKey);
    }
  }

  recordSuccess(data: T, cacheKey?: string): void {
    const resolvedKey = this.resolveCacheKey(cacheKey);
    const now = Date.now();
    this.markSuccess(now);
    this.writeCacheEntry(data, resolvedKey, now);
  }

  clearCache(cacheKey?: string): void {
    if (cacheKey !== undefined) {
      const resolvedKey = this.resolveCacheKey(cacheKey);
      this.invalidateCacheKeyOperations(resolvedKey);
      this.evictCacheKey(resolvedKey);
      if (this.persistEnabled) {
        this.deletePersistentCache(resolvedKey);
      }
      return;
    }

    this.invalidateAllCacheOperations();
    this.cache.clear();
    this.backgroundRefreshPromises.clear();
    this.persistentLoadPromises.clear();
    this.persistentLoadedKeys.clear();
    if (this.persistEnabled) {
      this.deleteAllPersistentCache();
    }
  }

  /** Clear only the in-memory cache and keep the persisted copy.
   *  Like clearCache(), it fences work already in flight: a fetch, refresh,
   *  hydration or recovery probe that began before the clear neither writes
   *  the cache nor hands its result to callers that arrive after it. A
   *  hydration that starts after the clear reads the persisted copy again. */
  clearMemoryCache(cacheKey?: string): void {
    if (cacheKey !== undefined) {
      const resolvedKey = this.resolveCacheKey(cacheKey);
      this.invalidateCacheKeyOperations(resolvedKey);
      this.evictCacheKey(resolvedKey);
      return;
    }
    this.invalidateAllCacheOperations();
    this.cache.clear();
    this.backgroundRefreshPromises.clear();
    this.persistentLoadPromises.clear();
    this.persistentLoadedKeys.clear();
  }

  recordFailure(error?: string): void {
    this.state.failures++;
    this.state.lastError = error;
    if (this.state.failures >= this.maxFailures) {
      this.state.cooldownUntil = Date.now() + this.cooldownMs;
      this.recoveryProbeRequired = false;
      console.warn(`[${this.name}] On cooldown for ${this.cooldownMs / 1000}s after ${this.state.failures} failures`);
    }
  }

  async execute<R extends T>(
    fn: () => Promise<R>,
    defaultValue: R,
    options: {
      cacheKey?: string;
      shouldCache?: (result: R) => boolean;
      /**
       * When true, a stale-while-revalidate background refresh whose
       * result fails `shouldCache` EVICTS the existing stale cache
       * entry instead of just skipping the write. Without this, SWR can
       * pin a stale-but-valid entry indefinitely once the upstream
       * starts returning degraded/empty responses — the read-side
       * shouldCache check passes on the previously-good cached value,
       * so the user keeps seeing stale data and never learns the
       * upstream is now broken.
       *
       * Opt-in (default: false) because some callers — e.g. market
       * quotes — explicitly WANT the old "preserve previous good data
       * across transient upstream blips" behaviour. Set true for
       * surfaces where the degraded state is itself the important
       * signal (e.g. flight-price fail-closed). See PR #3795 review-2.
       */
      evictOnRefreshFailure?: boolean;
      /**
       * Controls stale-while-revalidate behavior for stale cache entries.
       * The default remains fire-and-forget background refresh. `await`
       * waits for the coalesced refresh and, if it fails, returns the
       * existing stale entry with data mode `cached`.
       */
      staleRefreshMode?: 'background' | 'await';
      /**
       * Bypass a fresh cache entry and run the coalesced refresh path while
       * retaining that entry as a fallback. Circuit cooldown still applies.
       */
      forceRefresh?: boolean;
      /**
       * Treat caller-owned cancellation as neither an upstream failure nor a
       * fallback result. Matching errors are rethrown on the foreground path
       * so the caller can stop its own lifecycle without opening cooldown.
       */
      ignoreError?: (error: unknown) => boolean;
      /**
       * Never serve a cache entry older than this, on any path (fresh hit,
       * stale-while-revalidate, cooldown, recovery-probe fallback). An older
       * entry — or one without a finite timestamp, e.g. a persisted envelope
       * missing `updatedAt` — is evicted from memory and persistence and the
       * call proceeds as if nothing were cached. Omit to keep serving stale
       * entries until they are replaced.
       */
      maxServeAgeMs?: number;
      /**
       * Override persistent storage for this cacheKey (default: true when the
       * breaker has `persistCache: true`). Set false for keys whose responses
       * carry `Cache-Control: no-store` or caller-scoped data that must stay
       * in memory only.
       */
      persist?: boolean;
    } = {},
  ): Promise<R> {
    const offline = isDesktopOfflineMode();
    const cacheKey = this.resolveCacheKey(options.cacheKey);
    const shouldCache = options.shouldCache ?? (() => true);
    const evictOnRefreshFailure = options.evictOnRefreshFailure ?? false;
    const staleRefreshMode = options.staleRefreshMode ?? 'background';
    const forceRefresh = options.forceRefresh ?? false;
    const maxServeAgeMs = options.maxServeAgeMs;
    const shouldPersist = this.persistEnabled && (options.persist ?? true);
    const isServable = (entry: CacheEntry<T>): boolean => (
      maxServeAgeMs === undefined
      || (Number.isFinite(entry.timestamp) && Date.now() - entry.timestamp < maxServeAgeMs)
    );
    const startSeq = this.beginCacheOperation(cacheKey);

    try {
      // Hydrate from persistent storage on first call (~1-5ms IndexedDB read)
      if (this.persistEnabled && shouldPersist && !this.persistentLoadedKeys.has(cacheKey)) {
        await this.hydratePersistentCache(cacheKey);
      }

      // If the cached data fails the shouldCache predicate, or is older than
      // the caller's maxServeAgeMs, evict it and fetch fresh rather than
      // serving known-invalid or too-old data.
      // The default shouldCache (() => true) never returns false, so this only
      // fires when an explicit predicate is passed.
      // deletePersistentCache is fire-and-forget; on the rare case that
      // hydratePersistentCache runs again before the delete commits, the entry
      // is evicted once more — safe and self-resolving.
      const readServableEntry = (): CacheEntry<T> | null => {
        const entry = this.getCacheEntry(cacheKey);
        if (entry !== null && (!shouldCache(entry.data as R) || !isServable(entry))) {
          this.evictCacheKey(cacheKey);
          if (shouldPersist) this.deletePersistentCache(cacheKey);
          return null;
        }
        return entry;
      };
      let cachedEntry = readServableEntry();

      // Repeats only after waiting on a recovery probe whose result this call
      // may not share: dispatch then restarts from the current cache, cooldown
      // and probe state.
      let awaitedProbe: Promise<RecoveryProbeOutcome<T>> | null = null;
      for (;;) {
        if (this.isStateOnCooldown()) {
          console.log(`[${this.name}] Currently unavailable, ${this.getCooldownRemaining()}s remaining`);
          if (cachedEntry !== null) {
            this.lastDataState = { mode: 'cached', timestamp: cachedEntry.timestamp, offline };
            this.touchCacheKey(cacheKey);
            return cachedEntry.data as R;
          }
          this.lastDataState = { mode: 'unavailable', timestamp: null, offline };
          return defaultValue;
        }

        if (!this.recoveryProbeInFlight) break;
        if (cachedEntry !== null) {
          this.lastDataState = { mode: 'cached', timestamp: cachedEntry.timestamp, offline };
          this.touchCacheKey(cacheKey);
          return cachedEntry.data as R;
        }
        const pending = this.recoveryProbePromise;
        if (!pending || pending === awaitedProbe) break;
        awaitedProbe = pending;
        const probeCacheKey = this.recoveryProbeCacheKey;
        const probeClearSeq = this.recoveryProbeClearSeq;
        const outcome = await pending;
        if (outcome.kind !== 'success') {
          this.lastDataState = { mode: 'unavailable', timestamp: null, offline };
          return defaultValue;
        }
        // A clear after the probe's owner began makes its result pre-clear
        // data, so it is shared only with callers of its own uncleared key.
        if (probeCacheKey === cacheKey && !this.isCacheClearedSince(cacheKey, probeClearSeq)) {
          return outcome.data as R;
        }
        cachedEntry = readServableEntry();
      }

      if (
        !forceRefresh
        && cachedEntry !== null
        && this.isCacheEntryFresh(cachedEntry)
      ) {
        this.lastDataState = { mode: 'cached', timestamp: cachedEntry.timestamp, offline };
        this.touchCacheKey(cacheKey);
        return cachedEntry.data as R;
      }

      // Stale-while-revalidate: if we have stale cached data (outside TTL but
      // within the 24h persistent ceiling), return it instantly and refresh in
      // the background. A forced refresh takes this same coalesced path even for
      // a fresh entry, preserving it as fallback while awaiting the refresh.
      // Skip SWR when cacheTtlMs === 0.
      if (cachedEntry !== null && this.cacheTtlMs > 0) {
        this.lastDataState = { mode: 'cached', timestamp: cachedEntry.timestamp, offline };
        this.touchCacheKey(cacheKey);
        // Fire-and-forget background refresh — guard against concurrent SWR fetches
        // so that multiple callers with the same stale cache key don't each
        // spawn a parallel request. An execute() call already invalidated by a
        // clear (e.g. during hydration) must not register a doomed refresh that
        // post-clear callers could coalesce onto. It still owns the recovery
        // probe and its timeout; the probe's clear sequence keeps waiters from
        // sharing its result.
        const alreadyCleared = this.isCacheClearedSince(cacheKey, startSeq);
        let refreshPromise = this.backgroundRefreshPromises.get(cacheKey);
        if (!refreshPromise && (!alreadyCleared || forceRefresh || staleRefreshMode === 'await')) {
          const recoveryProbe = this.beginRecoveryProbeIfCooldownExpired(cacheKey, startSeq);
          const probeGeneration = this.recoveryProbeGeneration;
          // Retain an extra refcount because background SWR outlives execute().
          this.retainCacheOperation(cacheKey);
          let activeRefresh!: Promise<StaleRefreshOutcome<T>>;
          activeRefresh = (async (): Promise<StaleRefreshOutcome<T>> => {
            try {
              const result = recoveryProbe
                ? await this.runWithTimeout(fn, this.recoveryProbeTimeoutMs)
                : await fn();
              if (recoveryProbe && !this.isCurrentRecoveryProbe(probeGeneration)) {
                return { kind: 'failed' };
              }
              const now = Date.now();
              this.markSuccess(now);
              if (shouldCache(result)) {
                if (!this.isCacheClearedSince(cacheKey, startSeq)) {
                  this.writeCacheEntry(result, cacheKey, now, shouldPersist);
                }
                return { kind: 'cacheable', data: result };
              }
              if (evictOnRefreshFailure && !this.isCacheClearedSince(cacheKey, startSeq)) {
                // Caller opted into surfacing the degraded state. Evict the
                // stale entry so the NEXT call sees no cache, falls through
                // to the live path, and surfaces the degraded shape. Without
                // this, SWR keeps serving the stale entry indefinitely
                // because (a) the read-side shouldCache check passes on the
                // previously-good cached value, and (b) every refresh sees
                // the same condition and silently skips writing again.
                // Opt-in by design — see option doc. (#3795 review-2 P1.)
                this.evictCacheKey(cacheKey);
                if (shouldPersist) this.deletePersistentCache(cacheKey);
              }
              // Else: preserve the stale entry across transient upstream
              // blips so the user keeps seeing valid (if old) data. This is
              // the default and matches the market-quote use case.
              return { kind: 'not-cacheable' };
            } catch (e) {
              if (options.ignoreError?.(e)) {
                if (recoveryProbe) this.requireRecoveryProbeRetry(probeGeneration);
                return { kind: 'failed' };
              }
              if (recoveryProbe && !this.isCurrentRecoveryProbe(probeGeneration)) {
                return { kind: 'failed' };
              }
              console.warn(`[${this.name}] Background refresh failed:`, e);
              this.recordFailure(String(e));
              return { kind: 'failed' };
            }
          })().finally(() => {
            if (recoveryProbe) this.finishRecoveryProbe(probeGeneration);
            if (this.backgroundRefreshPromises.get(cacheKey) === activeRefresh) {
              this.backgroundRefreshPromises.delete(cacheKey);
            }
            this.endCacheOperation(cacheKey);
          });
          refreshPromise = activeRefresh;
          if (!this.isCacheClearedSince(cacheKey, startSeq)) {
            this.backgroundRefreshPromises.set(cacheKey, refreshPromise);
          }
          if (recoveryProbe) {
            this.recoveryProbePromise = refreshPromise.then((outcome) => (
              outcome.kind === 'cacheable'
                ? { kind: 'success', data: outcome.data }
                : { kind: 'failed' }
            ));
          }
        }

        if ((forceRefresh || staleRefreshMode === 'await') && refreshPromise) {
          const outcome = await refreshPromise;
          if (outcome.kind === 'cacheable') {
            return outcome.data as R;
          }

          const fallbackEntry = this.getCacheEntry(cacheKey);
          if (fallbackEntry !== null && shouldCache(fallbackEntry.data as R) && isServable(fallbackEntry)) {
            this.lastDataState = { mode: 'cached', timestamp: fallbackEntry.timestamp, offline };
            this.touchCacheKey(cacheKey);
            return fallbackEntry.data as R;
          }

          this.lastDataState = { mode: 'unavailable', timestamp: null, offline };
          return defaultValue;
        }
        return cachedEntry.data as R;
      }

      const recoveryProbe = this.beginRecoveryProbeIfCooldownExpired(cacheKey, startSeq);
      const probeGeneration = this.recoveryProbeGeneration;
      const liveWork = (async (): Promise<RecoveryProbeOutcome<T>> => {
        try {
          const result = recoveryProbe
            ? await this.runWithTimeout(fn, this.recoveryProbeTimeoutMs)
            : await fn();
          if (recoveryProbe && !this.isCurrentRecoveryProbe(probeGeneration)) {
            return { kind: 'failed' };
          }
          const now = Date.now();
          this.markSuccess(now);
          if (shouldCache(result) && !this.isCacheClearedSince(cacheKey, startSeq)) {
            this.writeCacheEntry(result, cacheKey, now, shouldPersist);
          }
          return { kind: 'success', data: result };
        } catch (e) {
          if (options.ignoreError?.(e)) {
            if (recoveryProbe) this.requireRecoveryProbeRetry(probeGeneration);
            throw e;
          }
          if (recoveryProbe && !this.isCurrentRecoveryProbe(probeGeneration)) {
            return { kind: 'failed' };
          }
          const msg = String(e);
          console.error(`[${this.name}] Failed:`, msg);
          this.recordFailure(msg);
          this.lastDataState = { mode: 'unavailable', timestamp: null, offline };
          return { kind: 'failed' };
        } finally {
          if (recoveryProbe) this.finishRecoveryProbe(probeGeneration);
        }
      })();
      if (recoveryProbe) {
        this.recoveryProbePromise = liveWork.then(
          (outcome) => outcome,
          () => ({ kind: 'failed' }),
        );
      }
      const liveOutcome = await liveWork;
      if (liveOutcome.kind === 'success') return liveOutcome.data as R;
      return defaultValue;
    } finally {
      this.endCacheOperation(cacheKey);
    }
  }
}

// Registry of circuit breakers for global status
const breakers = new Map<string, CircuitBreaker<unknown>>();

export function createCircuitBreaker<T>(options: CircuitBreakerOptions<T>): CircuitBreaker<T> {
  const breaker = new CircuitBreaker<T>(options);
  breakers.set(options.name, breaker as CircuitBreaker<unknown>);
  return breaker;
}

export function getCircuitBreakerStatus(): Record<string, string> {
  const status: Record<string, string> = {};
  breakers.forEach((breaker, name) => {
    status[name] = breaker.getStatus();
  });
  return status;
}

export function isCircuitBreakerOnCooldown(name: string): boolean {
  const breaker = breakers.get(name);
  return breaker ? breaker.isOnCooldown() : false;
}

export function getCircuitBreakerCooldownInfo(name: string): { onCooldown: boolean; remainingSeconds: number } {
  const breaker = breakers.get(name);
  if (!breaker) return { onCooldown: false, remainingSeconds: 0 };
  return {
    onCooldown: breaker.isOnCooldown(),
    remainingSeconds: breaker.getCooldownRemaining()
  };
}

export function removeCircuitBreaker(name: string): void {
  breakers.delete(name);
}

export function clearAllCircuitBreakers(): void {
  breakers.clear();
}

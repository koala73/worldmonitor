/**
 * Shared drain-once + coalesced on-demand hydration store factory for
 * multi-consumer bootstrap registries (e.g. map layer + deferred panel).
 */

export type HydratedRegistrySource = 'bootstrap' | 'rpc' | 'none';
export type BootstrapReader = (key: string) => unknown;
export type OnDemandLoader = (key: string) => Promise<unknown | undefined>;

export interface HydratedRegistryStoreOptions<K extends string> {
  /** Mapping from store slot name to bootstrap hydration key name. */
  keys: Readonly<Record<K, string>>;
  defaultBootstrapReader: BootstrapReader;
  defaultOnDemandLoader: OnDemandLoader;
}

export type CachedRegistrySnapshot<K extends string, V> = Record<K, V | undefined> & {
  source: HydratedRegistrySource;
};

export interface HydratedRegistryStore<K extends string, V> {
  getCached(): CachedRegistrySnapshot<K, V>;
  ensureHydrated(options?: { refresh?: boolean }): Promise<CachedRegistrySnapshot<K, V>>;
  setFromRpc(update: Partial<Record<K, V>>): void;
  resetForTests(): void;
  setBootstrapReaderForTests(fn: BootstrapReader): void;
  setOnDemandLoaderForTests(fn: OnDemandLoader): void;
}

export function createHydratedRegistryStore<K extends string, V>(
  options: HydratedRegistryStoreOptions<K>,
): HydratedRegistryStore<K, V> {
  const slotEntries = Object.entries(options.keys) as Array<[K, string]>;

  function buildSnapshot(
    values: Partial<Record<K, V | undefined>>,
    source: HydratedRegistrySource,
  ): CachedRegistrySnapshot<K, V> {
    const out: Record<string, unknown> = { source };
    for (const [slot] of slotEntries) {
      out[slot] = values[slot];
    }
    return out as CachedRegistrySnapshot<K, V>;
  }

  let cache: CachedRegistrySnapshot<K, V> = buildSnapshot({}, 'none');
  let drained = false;
  let inflight: Promise<CachedRegistrySnapshot<K, V>> | null = null;
  let reader: BootstrapReader = options.defaultBootstrapReader;
  let onDemandLoader: OnDemandLoader = options.defaultOnDemandLoader;

  function getCached(): CachedRegistrySnapshot<K, V> {
    if (!drained) {
      drained = true;
      const values: Partial<Record<K, V | undefined>> = {};
      let anyPresent = false;
      for (const [slot, bootstrapKey] of slotEntries) {
        const value = reader(bootstrapKey) as V | undefined;
        values[slot] = value;
        if (value) anyPresent = true;
      }
      if (anyPresent) {
        cache = buildSnapshot(values, 'bootstrap');
      }
    }
    return cache;
  }

  function ensureHydrated(opts: { refresh?: boolean } = {}): Promise<CachedRegistrySnapshot<K, V>> {
    const existing = getCached();
    const toFetch = opts.refresh
      ? slotEntries
      : slotEntries.filter(([slot]) => !existing[slot]);
    if (toFetch.length === 0) return Promise.resolve(existing);
    if (inflight) return inflight;

    inflight = (async () => {
      try {
        const fetched = await Promise.all(toFetch.map(([, key]) => onDemandLoader(key)));
        const fetchedBySlot = new Map<K, V | undefined>();
        let anyFetched = false;
        toFetch.forEach(([slot], index) => {
          const value = fetched[index] as V | undefined;
          fetchedBySlot.set(slot, value);
          if (value) anyFetched = true;
        });

        const values: Partial<Record<K, V | undefined>> = {};
        let anyPresent = false;
        for (const [slot] of slotEntries) {
          const merged = fetchedBySlot.get(slot) ?? cache[slot];
          values[slot] = merged;
          if (merged) anyPresent = true;
        }
        if (anyPresent) {
          cache = buildSnapshot(values, anyFetched ? 'bootstrap' : cache.source);
          drained = true;
        }
        return cache;
      } finally {
        inflight = null;
      }
    })();

    return inflight;
  }

  function setFromRpc(update: Partial<Record<K, V>>): void {
    drained = true;
    const values: Partial<Record<K, V | undefined>> = {};
    for (const [slot] of slotEntries) {
      values[slot] = update[slot] !== undefined ? update[slot] : cache[slot];
    }
    cache = buildSnapshot(values, 'rpc');
  }

  function resetForTests(): void {
    cache = buildSnapshot({}, 'none');
    drained = false;
    inflight = null;
    reader = options.defaultBootstrapReader;
    onDemandLoader = options.defaultOnDemandLoader;
  }

  return {
    getCached,
    ensureHydrated,
    setFromRpc,
    resetForTests,
    setBootstrapReaderForTests(fn: BootstrapReader) {
      reader = fn;
    },
    setOnDemandLoaderForTests(fn: OnDemandLoader) {
      onDemandLoader = fn;
    },
  };
}

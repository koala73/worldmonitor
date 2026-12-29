/**
 * Tiny zero-import generation counter + invalidation hook for Telegram Intel.
 *
 * Kept separate from `telegram-intel.ts` so `panel-layout.ts` and `data-loader.ts`
 * can bump/read the access generation synchronously on desktop entitlement
 * revocation without pulling `telegram-intel.ts` + `telegram-watchlist.ts`
 * (~14.5 KB) into the eager App bundle.
 */

let cacheGeneration = 0;
let clearCacheHook: (() => void) | null = null;

/** Stamp loader deliveries so deferred panels can reject pre-lock results. */
export function getTelegramIntelGeneration(): number {
  return cacheGeneration;
}

/** Register the heavy module's in-memory cache clearer when it loads. */
export function registerTelegramCacheClearer(fn: () => void): void {
  clearCacheHook = fn;
}

/**
 * Synchronously advance the generation and clear any loaded in-memory caches.
 * Even when `telegram-intel.ts` has not been imported yet, advancing the
 * generation synchronously prevents any in-flight or queued delivery from
 * passing `getTelegramIntelGeneration()` checks after revoke.
 */
export function clearTelegramIntelCache(): void {
  cacheGeneration++;
  clearCacheHook?.();
}

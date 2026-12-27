// Reload once when the running bundle cannot load one of its own chunks.
//
// After a deploy, a tab on the old build asks for chunk filenames the new
// deploy no longer serves, and Vite dispatches `vite:preloadError`. One reload
// fetches the new index.html and recovers. A failure that survives that reload
// is not deploy skew (an ad blocker, a privacy proxy, a broken network path),
// and reloading again cannot fix it, so the guard allows ONE reload per build.
//
// The record of that reload must outlive the reload itself. It lives in
// sessionStorage, or in localStorage where sessionStorage is missing (Android
// WebView exposes `window.sessionStorage === null`). When neither can hold it,
// the guard does not reload at all: an in-memory flag dies with the page, so
// reloading on it would loop forever.
//
// The record is never cleared on a successful boot. Clearing it there re-armed
// the guard on every load, so a chunk that fails AFTER boot on every load (the
// deferred Sentry chunk behind an ad blocker) reloaded the page every ~10 s.
// A tab that stays open across a later deploy is recovered by
// stale-bundle-check.ts instead.
//
// A listener may mark the event as a Sentry-chunk failure (sentry-defer.ts).
// The guard skips that failure: a blocked Sentry chunk fails on every load, so
// it is not deploy skew. The mark is not `preventDefault()`. Vite treats
// `preventDefault()` as "handled" and resolves the import to `undefined`, and
// the caller then throws while destructuring the module.
//
// A hover prefetch (prefetch-on-intent.ts) records the error its own import
// rejected with. Vite sets that same error as the event's `payload` and then
// rejects the import with it, so the guard skips exactly the prefetch's
// failure, once: the user has not acted yet, and the click that follows
// retries the import. Any other import that fails meanwhile keeps its reload,
// and so does a click whose import rejects with the same cached error. The
// rejection reaches the prefetch a few microtasks after the event, so the
// guard decides in a task, after every listener and microtask has run.
//
// A dynamic import can still fulfill with `undefined` when some other listener
// does call `preventDefault()`. `readChunkModule` spends the same one reload
// for that result, and for a rejection the guard stood down from.
//
// A browser that reports itself offline cannot fetch the reload's HTML or the
// missing chunk. Both reload paths stand down while `navigator.onLine` is
// false, without spending the one reload, so a failure after the connection
// returns can still use it.
//
// The reload does not wait for an open modal: see RELOAD_GUARD_EXEMPT in
// scripts/enforce-overlay-reload-policy.mjs (#8662).

import { clearPageUnloading, markPageUnloading } from '@/bootstrap/page-unload-signal';

interface EventTargetLike {
  addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
}

interface StorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

interface ChunkReloadGuardOptions {
  eventTarget?: EventTargetLike;
  /**
   * Where the spent reload is recorded, most preferred first. Defaults to
   * sessionStorage then localStorage. Empty means nothing can persist the
   * record, and the guard never reloads.
   */
  storages?: readonly StorageLike[];
  eventName?: string;
  reload?: () => void;
}

/** Holds the build hash whose one reload has been spent. */
export const CHUNK_RELOAD_STORAGE_KEY = 'wm-chunk-reload';

/**
 * Query parameter appended to deploy-recovery reloads so the navigation carries
 * a non-empty query string. Cloudflare's `/dashboard` cache rule requires
 * `http.request.uri.query eq ""` (scripts/cloudflare-cache-rule.mjs), so bare
 * `window.location.reload()` on `/dashboard` can land back on the same stale
 * edge HTML and exhaust the one-shot reload budget. Stripped at boot before
 * analytics/UTM capture.
 */
export const CHUNK_RELOAD_QUERY_PARAM = '_wm_reload';

export function buildCacheBustedReloadUrl(href: string, stamp: string | number = Date.now()): string | null {
  try {
    const url = new URL(href);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    url.searchParams.set(CHUNK_RELOAD_QUERY_PARAM, String(stamp));
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * A browser can refuse a navigation by throwing: Firefox throws
 * NS_ERROR_NOT_AVAILABLE from `location.replace()` while the tab is being
 * hidden (Sentry WORLDMONITOR-1KM). Try a plain reload, and if that is refused
 * too, leave the page as it is. The update toast retries on the next tab-hide;
 * the chunk guard has already spent its one reload for this build. The page
 * did not go away, so the unload mark is cleared and its failures report again.
 */
export function reloadBypassingEdgeCache(now: () => number = Date.now): void {
  const nextUrl = typeof window !== 'undefined' && typeof window.location?.href === 'string'
    ? buildCacheBustedReloadUrl(window.location.href, now())
    : null;
  if (nextUrl && typeof window.location?.replace === 'function') {
    try {
      window.location.replace(nextUrl);
      return;
    } catch (error) {
      // eslint-disable-next-line no-console
      console.warn('[chunk-reload] replace() refused, trying reload():', error);
    }
  }
  try {
    window.location.reload();
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn('[chunk-reload] reload() refused, page stays open:', error);
    clearPageUnloading();
  }
}

export function stripChunkReloadParamFromUrl(): void {
  if (typeof window === 'undefined') return;
  const href = window.location?.href;
  if (typeof href !== 'string' || !href.includes(CHUNK_RELOAD_QUERY_PARAM)) return;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return;
  }
  if (!url.searchParams.has(CHUNK_RELOAD_QUERY_PARAM)) return;
  url.searchParams.delete(CHUNK_RELOAD_QUERY_PARAM);
  const query = url.searchParams.toString();
  try {
    window.history.replaceState(window.history.state, '', url.pathname + (query ? `?${query}` : '') + url.hash);
  } catch {
    // History API unavailable (extreme embed cases).
  }
}

interface ChunkPreloadEvent extends Event {
  wmSentryChunkClaim?: boolean;
  payload?: unknown;
}

interface InstalledChunkReloadGuard {
  version: string;
  storages: readonly StorageLike[];
  reload: () => void;
}

let installed: InstalledChunkReloadGuard | null = null;

/** Tell the chunk-reload guard this preload failure is the Sentry chunk. */
export function markSentryChunkClaim(event: Event): void {
  (event as ChunkPreloadEvent).wmSentryChunkClaim = true;
}

function isMarkedSentryChunkClaim(event: Event): boolean {
  return (event as ChunkPreloadEvent).wmSentryChunkClaim === true;
}

/** How many prefetch rejections each error still excuses. */
const prefetchFailures = new WeakMap<object, number>();

/**
 * Tell the chunk-reload guard that a speculative prefetch
 * (prefetch-on-intent.ts) rejected with `error`. Hovering a control must not
 * reload the page; the click that follows retries the import and reaches the
 * guard with its own error.
 */
export function claimPrefetchFailure(error: unknown): void {
  if (typeof error === 'object' && error !== null) {
    prefetchFailures.set(error, (prefetchFailures.get(error) ?? 0) + 1);
  }
}

/**
 * True once per recorded failure. A chunk that fails to parse or link keeps
 * its error in the module map, so two prefetches of it (the desktop and mobile
 * search buttons) and the click's later import can all reject with the same
 * object. Each recorded rejection excuses one event, and the click keeps its
 * reload.
 */
function consumePrefetchFailure(event: Event): boolean {
  const payload = (event as ChunkPreloadEvent).payload;
  if (typeof payload !== 'object' || payload === null) return false;
  const remaining = prefetchFailures.get(payload) ?? 0;
  if (remaining === 0) return false;
  if (remaining === 1) prefetchFailures.delete(payload);
  else prefetchFailures.set(payload, remaining - 1);
  return true;
}

function browserStorages(): StorageLike[] {
  const out: StorageLike[] = [];
  for (const name of ['sessionStorage', 'localStorage'] as const) {
    try {
      // Null on Android WebView without DOM storage; throws in sandboxed frames
      // or when cookies are blocked.
      const storage = window[name];
      if (storage) out.push(storage);
    } catch {
      // Try the next one.
    }
  }
  return out;
}

/**
 * Record that `version` spent its reload. False when it already had, or when
 * no storage could keep the record across the reload.
 */
function claimReload(storages: readonly StorageLike[], version: string): boolean {
  for (const storage of storages) {
    try {
      if (storage.getItem(CHUNK_RELOAD_STORAGE_KEY) === version) return false;
      storage.setItem(CHUNK_RELOAD_STORAGE_KEY, version);
      if (storage.getItem(CHUNK_RELOAD_STORAGE_KEY) === version) return true;
    } catch {
      // Read-only or quota-exceeded storage: try the next one.
    }
  }
  return false;
}

/**
 * Spend the build's one reload. Offline, a reload can neither fetch the chunk
 * nor restore the dashboard, so keep the reload for a failure after reconnect.
 * Only an explicit `false` stands the guard down; hosts without `onLine` keep
 * the previous behavior.
 */
function reloadOnce(storages: readonly StorageLike[], version: string, reload: () => void): void {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  if (!claimReload(storages, version)) return;
  markPageUnloading();
  reload();
}

function reloadForMissingChunkModule(): void {
  if (!installed) return;
  reloadOnce(installed.storages, installed.version, installed.reload);
}

/**
 * Await a lazy chunk. A rejection, or a fulfilled `null`/`undefined` (what
 * Vite's preload helper yields after `preventDefault()`), spends the same one
 * reload as `vite:preloadError`. A module that loaded is returned as-is.
 */
export async function readChunkModule<T>(load: Promise<T>): Promise<T> {
  let value: T;
  try {
    value = await load;
  } catch (error) {
    reloadForMissingChunkModule();
    throw error;
  }
  if (value != null) return value;
  reloadForMissingChunkModule();
  throw new Error('Chunk module failed to load');
}

export function installChunkReloadGuard(version: string, options: ChunkReloadGuardOptions = {}): void {
  const eventName = options.eventName ?? 'vite:preloadError';
  const eventTarget = options.eventTarget ?? window;
  const reload = options.reload ?? (() => reloadBypassingEdgeCache());
  const storages = options.storages ?? browserStorages();
  installed = { version, storages, reload };

  eventTarget.addEventListener(eventName, (event) => {
    // Vite reads `defaultPrevented` synchronously after dispatch. A task runs
    // after every listener had its chance to claim the event, and after the
    // failed import's rejection reached a prefetch.
    setTimeout(() => {
      if (event.defaultPrevented) return;
      if (isMarkedSentryChunkClaim(event)) return;
      if (consumePrefetchFailure(event)) return;
      reloadOnce(storages, version, reload);
    }, 0);
  });
}

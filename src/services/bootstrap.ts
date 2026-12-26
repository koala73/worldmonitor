import { getPersistentCache, setPersistentCache } from '@/services/persistent-cache';
import { isDesktopRuntime, toApiUrl } from '@/services/runtime';
import { combineAbortSignals, createTimeoutSignal } from '@/services/timeout-signal';
import { adoptPrimedBootstrapTier, primedBootstrapTierBudgetUsedMs, resetPrimedBootstrapTierForTests } from '@/services/bootstrap-prefetch';
import {
  buildBootstrapTransferRumSample,
  readBootstrapEncodedBodySize,
  selectBootstrapTransferRumTier,
  utf8TextBytes,
  type BootstrapTransferRumOutcome,
  type BootstrapTransferRumSample,
  type BootstrapTransferRumTier,
} from '@/bootstrap/bootstrap-transfer-rum';
import { isDebugBearRumActive, reportBootstrapTransferRum } from '@/bootstrap/debugbear-rum';
import { getWebVitalsFormFactor } from '@/bootstrap/web-vitals-utils';
import { PUBLIC_UCDP_BOOTSTRAP_KEY, bootstrapTierKeyNames } from '../../shared/bootstrap-tier-keys.js';

const hydrationCache = new Map<string, unknown>();
const BOOTSTRAP_CACHE_PREFIX = 'bootstrap:tier:';
const BOOTSTRAP_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
type CommitGuard = () => boolean;

export type BootstrapDataSource = 'live' | 'cached' | 'mixed' | 'none';

export interface BootstrapTierHydrationState {
  source: BootstrapDataSource;
  updatedAt: number | null;
}

export interface BootstrapHydrationState {
  source: BootstrapDataSource;
  tiers: {
    fast: BootstrapTierHydrationState;
    slow: BootstrapTierHydrationState;
  };
}

const EMPTY_TIER_STATE: BootstrapTierHydrationState = { source: 'none', updatedAt: null };

/**
 * Abort budgets per tier and runtime. Named and exported so the budget is
 * assertable directly — it was previously pinned by regex-scanning this file
 * for bare numeric literals, which matched any number in the module.
 *
 * The web numbers are load-bearing: the fast tier sits on the first-paint
 * critical path, and the slow tier was raised 1.8s → 3.0s to stop a hydration
 * cascade where aborted tier fetches left panels in empty-state. Desktop gets
 * longer budgets for different network and dependency-loading constraints.
 * Do not move these without RUM / Sentry evidence.
 *
 * The exact web budgets are pinned by tests/bootstrap-payload-budget.test.mjs;
 * the browser abort fixture withholds headers until the application aborts.
 */
export const BOOTSTRAP_TIER_TIMEOUT_MS = {
  web: { fast: 1_200, slow: 3_000 },
  desktop: { fast: 5_000, slow: 8_000 },
} as const;

let lastHydrationState: BootstrapHydrationState = {
  source: 'none',
  tiers: {
    fast: { ...EMPTY_TIER_STATE },
    slow: { ...EMPTY_TIER_STATE },
  },
};
let bootstrapGeneration = 0;
let activeSlowCtrl: AbortController | null = null;
let slowTierSettled: Promise<void> | null = null;
/**
 * Resolver for the slow-tier reservation held across a bootstrap. Non-null only
 * while a bootstrap is in flight and has not yet handed its checkpoint over to
 * the real scheduled fetch. Every exit path from fetchBootstrapData must call
 * it, or awaiters of the reservation hang forever.
 */
let releaseReservedSlowTier: (() => void) | null = null;
let bootstrapTransferRumTier: BootstrapTransferRumTier | null = null;
let bootstrapTransferRumReported = false;
let bootstrapTransferRumReporter = reportBootstrapTransferRum;
let bootstrapTransferRumEnabled = isDebugBearRumActive;
let encodedBodySizeResolver = readBootstrapEncodedBodySize;

function selectedBootstrapTransferRumTier(): BootstrapTransferRumTier {
  bootstrapTransferRumTier ??= selectBootstrapTransferRumTier();
  return bootstrapTransferRumTier;
}

function maybeReportBootstrapTransferRum(
  tier: BootstrapTransferRumTier,
  outcome: BootstrapTransferRumOutcome,
  startedAt: number,
  decodedBytes = -1,
  encodedBytes = -1,
  shouldCommit: CommitGuard,
): void {
  if (
    !shouldCommit()
    || bootstrapTransferRumReported
    || !bootstrapTransferRumEnabled()
    || selectedBootstrapTransferRumTier() !== tier
  ) return;
  const result = buildBootstrapTransferRumSample({
    tier,
    outcome,
    durationMs: Math.max(0, performance.now() - startedAt),
    decodedBytes,
    encodedBytes,
    deviceClass: getWebVitalsFormFactor(),
  });
  if (!result.accepted) return;
  bootstrapTransferRumReported = true;
  try {
    bootstrapTransferRumReporter(result.sample);
  } catch {
    // Telemetry must never affect bootstrap hydration or recovery.
  }
}

function shouldMeasureBootstrapTransferRum(
  tier: BootstrapTransferRumTier,
  shouldCommit: CommitGuard,
): boolean {
  return shouldCommit()
    && !bootstrapTransferRumReported
    && bootstrapTransferRumEnabled()
    && selectedBootstrapTransferRumTier() === tier;
}

export function getHydratedData(key: string): unknown | undefined {
  const val = hydrationCache.get(key);
  if (val !== undefined) hydrationCache.delete(key);
  return val;
}

// In-flight coalescing for on-demand keys: a panel and a map layer can both ask
// for the same key in the same tick, and we want one request, not two.
interface OnDemandInflightEntry {
  promise: Promise<unknown | undefined>;
  controller: AbortController;
  waiters: number;
}
const onDemandInflight = new Map<string, OnDemandInflightEntry>();

// The keys `/api/bootstrap?keys=<name>&public=1` serves without credentials
// through `ensureHydrated`: the on-demand tier plus `ucdpEvents` (which stays
// in the slow tier for initial boot and the CLI, but refreshes its dashboard
// projection through the CDN-shielded single-key URL, #12508). This set, the
// server's allowlist (api/_bootstrap-public-tier.js), and the wm-session
// interceptor's bypass set (PUBLIC_SINGLE_KEY_BOOTSTRAP_KEYS, wm-session.ts)
// all derive from `shared/bootstrap-tier-keys.js`.
//
// The other two additionally accept PUBLIC_WEATHER_BOOTSTRAP_KEY on that URL
// shape (#5386), so they are supersets of this one — that difference is
// intentional, not drift. weatherAlerts rides the fast tier, so ensureHydrated's
// tier-hydration path already covers it and its direct reader is
// src/services/weather.ts; adding it here would only enable a fetch no caller
// makes.
const PUBLIC_ON_DEMAND_BOOTSTRAP_KEYS = new Set([
  ...bootstrapTierKeyNames('on-demand'),
  PUBLIC_UCDP_BOOTSTRAP_KEY,
]);
const TIER_KEY_NAMES = {
  fast: new Set(bootstrapTierKeyNames('fast')),
  slow: new Set(bootstrapTierKeyNames('slow')),
} as const;

/**
 * Hydration for keys that ride in NEITHER bootstrap tier (#5300).
 *
 * Returns the tier-hydrated value if one is present (so a key promoted back into
 * a tier keeps working unchanged), otherwise fetches it through its own
 * CDN-shielded public URL — `?keys=<name>&public=1`, one key per URL, one CDN
 * entry per key.
 *
 * This must NOT fall back to the domain RPC: the RPC reads the same Redis key
 * with no CDN in front of it, so routing misses there would relocate the egress
 * rather than remove it — the trap that made #5263's RPC work a no-op until
 * #5287. Callers keep their existing RPC fallback for the failure case; this
 * simply gives them a cached path to try first.
 */
export async function ensureHydrated(key: string, signal?: AbortSignal): Promise<unknown | undefined> {
  if (signal?.aborted) return undefined;

  const hydrated = getHydratedData(key);
  if (hydrated !== undefined) return hydrated;

  // The public URL below only serves keys in the on-demand tier
  // (isPublicOnDemandBootstrapRequest, api/bootstrap.js); anything else falls
  // through to validateApiKey, which sees no credential — this request omits
  // them — and answers 401. Issuing it anyway is not merely wasted: the
  // wm-session interceptor waves through credential-less bootstrap reads only
  // for keys on the public single-key URL shape (PUBLIC_SINGLE_KEY_BOOTSTRAP_KEYS,
  // wm-session.ts), so
  // a non-on-demand key enters session recovery, which mints a fresh cookie and
  // replays a request that still omits credentials, draws the same 401, and
  // reports `wm_session_route_401` — blaming the anonymous session for a
  // request that never presented one. That was 100% of WORLDMONITOR-XP
  // (~125/hr, all route `/api/bootstrap`), via the `slow`-tier key
  // `crossStraitActivity`. Callers already treat undefined as "use your own
  // fallback", which is exactly what the 401 produced.
  if (!PUBLIC_ON_DEMAND_BOOTSTRAP_KEYS.has(key)) return undefined;

  let entry = onDemandInflight.get(key);
  if (!entry) {
    const controller = new AbortController();
    const requestSignal = combineAbortSignals([controller.signal, createTimeoutSignal(10_000)]);
    const created: OnDemandInflightEntry = {
      controller,
      waiters: 0,
      promise: (async () => {
        try {
          const resp = await fetch(
            toApiUrl(`/api/bootstrap?keys=${encodeURIComponent(key)}&public=1`),
            { credentials: 'omit', signal: requestSignal },
          );
          if (!resp.ok) return undefined;
          const payload = (await resp.json()) as { data?: Record<string, unknown> };
          return payload.data?.[key];
        } catch {
          return undefined;
        } finally {
          if (onDemandInflight.get(key)?.controller === controller) {
            onDemandInflight.delete(key);
          }
        }
      })(),
    };
    onDemandInflight.set(key, created);
    entry = created;
  }

  entry.waiters += 1;
  if (!signal) {
    try {
      return await entry.promise;
    } finally {
      entry.waiters -= 1;
    }
  }

  let onAbort: (() => void) | undefined;
  let released = false;
  const releaseWaiter = () => {
    if (released) return;
    released = true;
    entry.waiters -= 1;
    if (entry.waiters === 0) {
      if (onDemandInflight.get(key) === entry) {
        onDemandInflight.delete(key);
      }
      entry.controller.abort(signal.reason);
    }
  };
  const aborted = new Promise<undefined>((resolve) => {
    onAbort = () => {
      releaseWaiter();
      resolve(undefined);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([entry.promise, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    if (!released) {
      released = true;
      entry.waiters -= 1;
    }
  }
}

export function markBootstrapAsLive(): void {
  if (lastHydrationState.source === 'cached' || lastHydrationState.source === 'mixed') {
    const now = Date.now();
    lastHydrationState = {
      source: 'live',
      tiers: {
        fast: lastHydrationState.tiers.fast.source !== 'none'
          ? { source: 'live', updatedAt: now }
          : { ...lastHydrationState.tiers.fast },
        slow: lastHydrationState.tiers.slow.source !== 'none'
          ? { source: 'live', updatedAt: now }
          : { ...lastHydrationState.tiers.slow },
      },
    };
  }
}

export function getBootstrapHydrationState(): BootstrapHydrationState {
  return {
    source: lastHydrationState.source,
    tiers: {
      fast: { ...lastHydrationState.tiers.fast },
      slow: { ...lastHydrationState.tiers.slow },
    },
  };
}

function populateCache(data: Record<string, unknown>, shouldCommit: CommitGuard): void {
  if (!shouldCommit()) return;
  for (const [k, v] of Object.entries(data)) {
    if (v !== null && v !== undefined) {
      hydrationCache.set(k, v);
    }
  }
}

function getTierCacheKey(tier: 'fast' | 'slow'): string {
  return `${BOOTSTRAP_CACHE_PREFIX}${tier}`;
}

async function readCachedTier(tier: 'fast' | 'slow', allowStale = false): Promise<{
  data: Record<string, unknown>; updatedAt: number; timestamps: Record<string, number>;
} | null> {
  try {
    const cached = await getPersistentCache<Record<string, unknown>>(getTierCacheKey(tier));
    if (!cached?.data || Object.keys(cached.data).length === 0) return null;
    // A snapshot saved before a key left this tier still holds it. Restoring
    // that copy would let ensureHydrated serve it as an on-demand read, so
    // only the keys the tier holds now are restored.
    const tierKeys = TIER_KEY_NAMES[tier];
    const times = cached.data.__wmKeyUpdatedAt as Record<string, unknown> | undefined;
    const timestamps: Record<string, number> = {};
    const now = Date.now();
    const data = Object.fromEntries(Object.entries(cached.data).filter(([key]) => {
      if (!tierKeys.has(key)) return false;
      const saved = times?.[key];
      const time = typeof saved === 'number' && Number.isFinite(saved) && saved <= now ? saved : cached.updatedAt;
      if (!allowStale && now - time > BOOTSTRAP_CACHE_MAX_AGE_MS) return false;
      timestamps[key] = time;
      return true;
    }));
    if (Object.keys(data).length === 0) return null;
    return { data, updatedAt: Math.min(...Object.values(timestamps)), timestamps };
  } catch {
    return null;
  }
}

function combineHydrationSources(states: BootstrapTierHydrationState[]): BootstrapDataSource {
  const nonEmpty = states.filter((state) => state.source !== 'none');
  if (nonEmpty.length === 0) return 'none';
  if (nonEmpty.every((state) => state.source === 'live')) return 'live';
  if (nonEmpty.every((state) => state.source === 'cached')) return 'cached';
  return 'mixed';
}

interface BootstrapTierPayload {
  data: Record<string, unknown>;
  missing: string[];
}

function validateBootstrapTierPayload(payload: unknown): BootstrapTierPayload | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const data = (payload as { data?: unknown }).data;
  const missing = (payload as { missing?: unknown }).missing;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (!Array.isArray(missing) || !missing.every((key) => typeof key === 'string')) return null;
  return { data: data as Record<string, unknown>, missing };
}

function parseBootstrapTierPayload(text: string): BootstrapTierPayload | null {
  try {
    return validateBootstrapTierPayload(JSON.parse(text) as unknown);
  } catch {
    return null;
  }
}

function isAbortFailure(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted
    || (error != null
      && typeof error === 'object'
      && 'name' in error
      && error.name === 'AbortError');
}

async function fetchTier(
  tier: 'fast' | 'slow',
  signal: AbortSignal,
  shouldCommit: CommitGuard = () => true,
): Promise<BootstrapTierHydrationState> {
  let requestStartedAt = performance.now();
  const requestUrl = toApiUrl(`/api/bootstrap?tier=${tier}&public=1`);
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    const cached = await readCachedTier(tier, true); // age gate skipped: any snapshot beats blank offline
    if (cached) {
      populateCache(cached.data, shouldCommit);
      maybeReportBootstrapTransferRum(
        tier,
        'cached-fallback',
        requestStartedAt,
        -1,
        -1,
        shouldCommit,
      );
      return { source: 'cached', updatedAt: cached.updatedAt };
    }
    maybeReportBootstrapTransferRum(
      tier,
      'network-error',
      requestStartedAt,
      -1,
      -1,
      shouldCommit,
    );
    return { ...EMPTY_TIER_STATE };
  }

  let liveData: Record<string, unknown> = {};
  let missingKeys: string[] = [];
  let completedResponse = false;
  let failedOutcome: Exclude<BootstrapTransferRumOutcome, 'complete' | 'cached-fallback'> | null = null;

  try {
    // public=1 gives the shared seed bundle a cache key distinct from the legacy
    // credentialed tier URL. credentials:'omit' also avoids sending cookies to
    // a route whose contract is explicitly public (see #5249).
    //
    // The omit is now load-bearing for CORS, not just cookie hygiene: since #7308
    // this URL answers ACAO `*` with no Allow-Credentials from both the edge and
    // the origin, which a browser refuses to hand to a credentialed request. Drop
    // the omit here — or let the wm-session interceptor's `?? 'include'` default
    // apply by taking this call out of isCredentiallessPublicDataRequest's exact
    // shape — and hydration fails as an opaque console CORS error, not a test.
    // The dashboard entry may already have started the fast tier
    // (bootstrap-prefetch.ts) before this chunk loaded.
    const primed = tier === 'fast' ? adoptPrimedBootstrapTier(requestUrl, signal) : null;
    if (primed) requestStartedAt = primed.startedAt;
    const resp = primed
      ? await primed.response.catch((error: unknown) => {
        // A network failure before App loaded gets one direct attempt within
        // the same budget; an abort is the budget itself and propagates.
        if (isAbortFailure(error, signal)) throw error;
        return fetch(requestUrl, { signal, credentials: 'omit' });
      })
      : await fetch(requestUrl, { signal, credentials: 'omit' });
    if (!resp.ok) {
      failedOutcome = 'http-error';
    } else {
      try {
        const readTransferBody = shouldMeasureBootstrapTransferRum(tier, shouldCommit);
        const responseText = readTransferBody ? await resp.text() : null;
        const measureTransfer = responseText !== null
          && shouldMeasureBootstrapTransferRum(tier, shouldCommit);
        const decodedBytes = measureTransfer && responseText !== null ? utf8TextBytes(responseText) : -1;
        const payload = responseText === null
          ? validateBootstrapTierPayload(await resp.json() as unknown)
          : parseBootstrapTierPayload(responseText);
        if (!payload) {
          failedOutcome = 'parse-error';
        } else {
          completedResponse = true;
          liveData = payload.data;
          missingKeys = payload.missing;
          maybeReportBootstrapTransferRum(
            tier,
            Object.keys(liveData).length === 0 ? 'empty' : missingKeys.length > 0 ? 'partial' : 'complete',
            requestStartedAt,
            decodedBytes,
            measureTransfer ? encodedBodySizeResolver(requestUrl, decodedBytes) : -1,
            shouldCommit,
          );
        }
      } catch (error) {
        failedOutcome = isAbortFailure(error, signal) ? 'abort' : 'network-error';
      }
    }
  } catch (error) {
    failedOutcome = isAbortFailure(error, signal) ? 'abort' : 'network-error';
    // Fall through to cached tier.
  }

  if (Object.keys(liveData).length === 0) {
    const cached = await readCachedTier(tier);
    if (cached) {
      populateCache(cached.data, shouldCommit);
      if (!completedResponse) {
        maybeReportBootstrapTransferRum(
          tier,
          'cached-fallback',
          requestStartedAt,
          -1,
          -1,
          shouldCommit,
        );
      }
      return { source: 'cached', updatedAt: cached.updatedAt };
    }
    if (!completedResponse) {
      maybeReportBootstrapTransferRum(
        tier,
        failedOutcome ?? 'network-error',
        requestStartedAt,
        -1,
        -1,
        shouldCommit,
      );
    }
    return { ...EMPTY_TIER_STATE };
  }

  const mergedData = { ...liveData };
  let saveUpdatedAt: number | undefined;

  if (missingKeys.length > 0) {
    // Keep offline-only keys even after their online fallback budget expires.
    const cached = await readCachedTier(tier, true);
    if (cached) {
      const now = Date.now();
      const timestamps = Object.fromEntries(Object.keys(liveData).map(key => [key, now]));
      for (const key of missingKeys) {
        if (!(key in mergedData) && cached.data[key] !== undefined) {
          mergedData[key] = cached.data[key];
          timestamps[key] = cached.timestamps[key] ?? cached.updatedAt;
          saveUpdatedAt = Math.min(saveUpdatedAt ?? now, timestamps[key]);
        }
      }
      // Old clients read the conservative envelope date. New readers filter
      // each key independently and never hydrate this metadata as a dataset.
      if (saveUpdatedAt !== undefined) mergedData.__wmKeyUpdatedAt = timestamps;
    }
  }

  // Online consumers treat hydration as a successful read. Leave missing
  // keys absent so their normal RPC recovery runs instead of caching old data.
  populateCache(liveData, shouldCommit);
  if (shouldCommit()) {
    void setPersistentCache(getTierCacheKey(tier), mergedData, saveUpdatedAt).catch(() => {});
  }
  return { source: 'live', updatedAt: null };
}

function scheduleAfterNextPaint(fn: () => void): () => void {
  let cancelled = false;
  let started = false;
  let rafId: number | null = null;
  let postPaintTimeoutId: ReturnType<typeof setTimeout> | null = null;
  let fallbackTimeoutId: ReturnType<typeof setTimeout> | null = null;
  const run = (): void => {
    if (cancelled || started) return;
    started = true;
    if (rafId !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
    if (postPaintTimeoutId !== null) clearTimeout(postPaintTimeoutId);
    if (fallbackTimeoutId !== null) clearTimeout(fallbackTimeoutId);
    fn();
  };

  if (typeof requestAnimationFrame === 'function') {
    rafId = requestAnimationFrame(() => {
      postPaintTimeoutId = setTimeout(run, 0);
    });
    fallbackTimeoutId = setTimeout(run, 250);
    return () => {
      cancelled = true;
      if (rafId !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
      if (postPaintTimeoutId !== null) clearTimeout(postPaintTimeoutId);
      if (fallbackTimeoutId !== null) clearTimeout(fallbackTimeoutId);
    };
  }

  postPaintTimeoutId = setTimeout(run, 0);
  return () => {
    cancelled = true;
    if (postPaintTimeoutId !== null) clearTimeout(postPaintTimeoutId);
  };
}

function shouldAbortSlowTierOnTimeout(): boolean {
  try {
    return import.meta.env.VITE_E2E !== '1';
  } catch {
    return true;
  }
}

function scheduleSlowTierFetch(generation: number, onSlowSettled?: () => void): Promise<void> {
  const desktop = isDesktopRuntime();
  const isCurrentGeneration = (): boolean => generation === bootstrapGeneration;

  return new Promise<void>((resolve) => {
    const cancelScheduledStart = scheduleAfterNextPaint(() => {
      if (!isCurrentGeneration()) {
        resolve();
        return;
      }

      const slowCtrl = new AbortController();
      activeSlowCtrl = slowCtrl;
      const abortSlowTier = shouldAbortSlowTierOnTimeout();
      const slowTimeout = abortSlowTier
        ? setTimeout(
          () => slowCtrl.abort(),
          desktop ? BOOTSTRAP_TIER_TIMEOUT_MS.desktop.slow : BOOTSTRAP_TIER_TIMEOUT_MS.web.slow,
        )
        : null;

      void fetchTier('slow', slowCtrl.signal, isCurrentGeneration)
        .then((slowState) => {
          if (!isCurrentGeneration()) return;
          lastHydrationState = {
            source: combineHydrationSources([lastHydrationState.tiers.fast, slowState]),
            tiers: { fast: lastHydrationState.tiers.fast, slow: slowState },
          };
        })
        .catch(() => {
          // Background failure: leave the slow keys un-hydrated; consumers refetch on demand.
        })
        .finally(() => {
          if (slowTimeout !== null) clearTimeout(slowTimeout);
          if (activeSlowCtrl === slowCtrl) activeSlowCtrl = null;
          if (isCurrentGeneration()) onSlowSettled?.();
          resolve();
        });
    });

    if (!isCurrentGeneration()) {
      cancelScheduledStart();
      resolve();
    }
  });
}

/**
 * True once the slow tier for the in-flight bootstrap has settled.
 *
 * `slowTierSettled` is null in two very different situations: no bootstrap is
 * running at all, and a bootstrap IS running but has not scheduled its slow
 * tier yet (it is only scheduled after the fast tier commits). Treating both as
 * "settled" made this fail open: a caller landing in the second window got an
 * instant `true` for a slow tier that had not even been requested. App.ts gates
 * viewportHydrationReady + its scroll listener on this checkpoint precisely so
 * an early scroll cannot consume the consume-once hydration keys before they
 * arrive, so opening that gate early wasted the ~500 KB slow tier. The
 * reservation installed by fetchBootstrapData now covers the whole bootstrap,
 * leaving null to mean only "nothing in flight".
 */
export async function waitForBootstrapSlowTier(timeoutMs = 0): Promise<boolean> {
  const pending = slowTierSettled;
  if (!pending) return true;
  if (timeoutMs <= 0) {
    await pending;
    return true;
  }

  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  const timedOut = Symbol('timedOut');
  const result = await Promise.race([
    pending.then(() => true),
    new Promise<typeof timedOut>((resolve) => {
      timeoutId = setTimeout(() => resolve(timedOut), timeoutMs);
    }),
  ]);
  if (timeoutId !== null) clearTimeout(timeoutId);
  return result !== timedOut;
}

export function cancelBootstrapSlowTier(): void {
  bootstrapGeneration += 1;
  activeSlowCtrl?.abort();
  activeSlowCtrl = null;
  // Resolve before dropping the reference: a caller that already captured this
  // checkpoint would otherwise await a promise nothing can settle.
  releaseReservedSlowTier?.();
  releaseReservedSlowTier = null;
  slowTierSettled = null;
}

/**
 * Hydrate the in-memory cache from the bootstrap endpoint.
 *
 * The boot awaits ONLY the small fast tier, commits that state, then schedules the
 * ~410 KB slow tier after the next paint (#4488). A later app checkpoint can wait for
 * the slow tier before visible slow-key consumers start fallback RPCs, but the payload
 * stays off the first-paint critical path.
 *
 * `onSlowSettled` lets the caller (App.ts) re-snapshot the hydration state and refresh
 * the connectivity indicator when the background slow tier lands — `getBootstrapHydrationState`
 * is read via a one-shot snapshot, with no reactive emitter, so a passive update is invisible.
 */
export async function fetchBootstrapData(onSlowSettled?: () => void): Promise<void> {
  const generation = ++bootstrapGeneration;
  const isCurrentGeneration = (): boolean => generation === bootstrapGeneration;

  activeSlowCtrl?.abort();
  activeSlowCtrl = null;
  // Release any reservation from a superseded bootstrap before replacing it,
  // so an awaiter still holding that generation's checkpoint is not stranded.
  releaseReservedSlowTier?.();
  // Reserve the checkpoint for the WHOLE bootstrap rather than only from the
  // moment the slow tier is scheduled. Between here and that hand-off the slow
  // tier has not settled, and a null would tell waitForBootstrapSlowTier
  // otherwise — the fail-open that let App.ts open viewport hydration before
  // the slow tier was even requested.
  slowTierSettled = new Promise<void>((resolve) => {
    releaseReservedSlowTier = resolve;
  });
  const reservation = releaseReservedSlowTier;
  const releaseReservation = (): void => {
    if (releaseReservedSlowTier === reservation) releaseReservedSlowTier = null;
    reservation?.();
  };
  let handedOffToSlowFetch = false;
  hydrationCache.clear();
  lastHydrationState = {
    source: 'none',
    tiers: {
      fast: { ...EMPTY_TIER_STATE },
      slow: { ...EMPTY_TIER_STATE },
    },
  };

  const fastCtrl = new AbortController();
  const desktop = isDesktopRuntime();
  // Tier abort budgets:
  // - Fast tier (~10 keys, small payload) keeps an aggressive 1.2 s browser cap; it already meets that budget.
  // - Slow tier carries ~70 bootstrap keys (~500 KB). The previous 1.8 s browser cap was below realistic p95
  //   from a cold CF cache, so it aborted on slow connections. That left the hydration cache empty for those
  //   keys, and downstream per-panel lazy fetches each got a doomed 5 s shot — half of which timed out under
  //   the same conditions, leaving panels stuck in empty-state.
  // - 3.0 s is a conservative bump to avoid that cascade. Further tuning should be driven by RUM / Sentry
  //   data once available; do not move this without evidence.
  // - Desktop budgets (5 s / 8 s) are unchanged — different network and dependency-loading constraints.
  // A request primed by the entry script has already spent part of the budget.
  const fastBudgetMs = desktop ? BOOTSTRAP_TIER_TIMEOUT_MS.desktop.fast : BOOTSTRAP_TIER_TIMEOUT_MS.web.fast;
  const fastTimeout = setTimeout(
    () => fastCtrl.abort(),
    Math.max(0, fastBudgetMs - primedBootstrapTierBudgetUsedMs()),
  );
  try {
    try {
      const fastState = await fetchTier('fast', fastCtrl.signal, isCurrentGeneration);
      if (!isCurrentGeneration()) return;
      lastHydrationState = {
        source: combineHydrationSources([fastState, lastHydrationState.tiers.slow]),
        tiers: { fast: fastState, slow: lastHydrationState.tiers.slow },
      };
    } finally {
      clearTimeout(fastTimeout);
    }

    if (!isCurrentGeneration()) return;
    const scheduled = scheduleSlowTierFetch(generation, onSlowSettled);
    slowTierSettled = scheduled;
    handedOffToSlowFetch = true;
    // Callers that captured the reservation before this hand-off must observe
    // the REAL settle, not resolve early, so chain it rather than releasing now.
    void scheduled.then(releaseReservation, releaseReservation);
  } finally {
    // Every other way out — a superseded generation, or a throw from the fast
    // tier — leaves nothing that will ever settle, so release immediately.
    if (!handedOffToSlowFetch) releaseReservation();
  }
}

export const __testing__ = {
  resetBootstrapForTests(): void {
    resetPrimedBootstrapTierForTests();
    cancelBootstrapSlowTier();
    hydrationCache.clear();
    bootstrapTransferRumTier = null;
    bootstrapTransferRumReported = false;
    bootstrapTransferRumReporter = reportBootstrapTransferRum;
    bootstrapTransferRumEnabled = isDebugBearRumActive;
    encodedBodySizeResolver = readBootstrapEncodedBodySize;
    lastHydrationState = {
      source: 'none',
      tiers: {
        fast: { ...EMPTY_TIER_STATE },
        slow: { ...EMPTY_TIER_STATE },
      },
    };
  },
  /** Test-only: drop values into the consume-once hydration cache. */
  seedHydrationCacheForTests(data: Record<string, unknown>): void {
    populateCache(data, () => true);
  },
  getBootstrapGeneration(): number {
    return bootstrapGeneration;
  },
  setBootstrapTransferRumTierForTests(tier: BootstrapTransferRumTier): void {
    bootstrapTransferRumTier = tier;
  },
  setBootstrapTransferRumReporterForTests(
    reporter: (sample: BootstrapTransferRumSample) => void,
  ): void {
    bootstrapTransferRumReporter = reporter;
  },
  setBootstrapTransferRumEnabledForTests(enabled: boolean): void {
    bootstrapTransferRumEnabled = () => enabled;
  },
  setEncodedBodySizeResolverForTests(
    resolver: (resourceUrl: string, decodedBytes: number) => number,
  ): void {
    encodedBodySizeResolver = resolver;
  },
};

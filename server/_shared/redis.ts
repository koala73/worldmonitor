import { COMPARE_AND_DELETE_SCRIPT } from '../../shared/compare-and-delete-script.cjs';
import { unwrapEnvelope } from './seed-envelope.js';
import { getRpcNoStoreReasonFromPayload } from './cache-contract.js';
import { buildUpstreamEvent, getUsageScope, sendToAxiom } from './usage.js';

// Default Upstash REST timeouts are tuned for production (Vercel ↔ Upstash
// same-datacenter latency is sub-50ms, 1.5s leaves >20× headroom). They
// become a problem only when running scripts that fan out 30+ parallel
// reads against Upstash REST from a workstation — `getCachedJson` then
// silently times out and the caller falls through to score=0 / null,
// which masquerades as missing data. Set REDIS_OP_TIMEOUT_MS=10000 (or
// REDIS_PIPELINE_TIMEOUT_MS=30000) when running e.g.
// scripts/compare-resilience-current-vs-proposed.mjs locally so the
// acceptance-gate output reflects real production behavior, not
// timeout-induced zeros. Production should keep the defaults.
//
// Guard intentionally requires a strictly-positive integer. `|| default`
// alone would reject 0 (good — AbortSignal.timeout(0) would abort instantly)
// but pass through NEGATIVE values, which AbortSignal.timeout rejects with
// a TypeError that escapes unguarded callers (e.g. getRawJson) per the
// WHATWG spec. So fall back to the default for any non-positive / non-numeric
// value rather than letting a typo'd env var poison every Redis read.
export function parseTimeoutEnv(raw: string | undefined, defaultMs: number): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  return parsed > 0 ? parsed : defaultMs;
}
export const REDIS_OP_TIMEOUT_MS = parseTimeoutEnv(process.env.REDIS_OP_TIMEOUT_MS, 1_500);
export const REDIS_PIPELINE_TIMEOUT_MS = parseTimeoutEnv(process.env.REDIS_PIPELINE_TIMEOUT_MS, 5_000);

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function hasRemoteRedisConfig(): boolean {
  return Boolean(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);
}

/**
 * Environment-based key prefix to avoid collisions when multiple deployments
 * share the same Upstash Redis instance (M-6 fix).
 */
export function getKeyPrefix(): string {
  const env = process.env.VERCEL_ENV; // 'production' | 'preview' | 'development'
  if (!env || env === 'production') return '';
  const sha = process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 8) || 'dev';
  return `${env}:${sha}:`;
}

let cachedPrefix: string | undefined;
function prefixKey(key: string): string {
  if (cachedPrefix === undefined) cachedPrefix = getKeyPrefix();
  if (!cachedPrefix) return key;
  return `${cachedPrefix}${key}`;
}

// Test-only: invalidate the memoized key prefix so a test that mutates
// process.env.VERCEL_ENV / VERCEL_GIT_COMMIT_SHA sees the new value on the
// next read. No production caller should ever invoke this.
export function __resetKeyPrefixCacheForTests(): void {
  cachedPrefix = undefined;
}

export type CacheReadResult = { status: 'hit'; value: unknown } | { status: 'miss' } | { status: 'error'; error: unknown };

export interface RedisCallOptions {
  /** Tightens (never extends) the default Redis timeout for this operation. */
  timeoutMs?: number;
  /** Optional caller abort signal so request cancellation aborts the underlying HTTP call. */
  signal?: AbortSignal;
}

// Never AbortSignal.any on a fetch signal: it kills Vercel's edge worker (see
// api/_abort-signal.js, which this mirrors). Kept local because this file
// ships in Railway images whose COPY and watch lists pin every import.
function linkAbortSignals(
  signals: ReadonlyArray<AbortSignal | null | undefined>,
): { signal: AbortSignal; release: () => void } {
  const sources = signals.filter((signal): signal is AbortSignal => signal != null);
  const noop = () => {};
  const aborted = sources.find((signal) => signal.aborted);
  if (aborted) return { signal: aborted, release: noop };
  if (sources.length === 1) return { signal: sources[0]!, release: noop };

  const controller = new AbortController();
  let listeners: Array<[AbortSignal, () => void]> = [];
  const release = () => {
    for (const [source, onAbort] of listeners) source.removeEventListener('abort', onAbort);
    listeners = [];
  };
  for (const source of sources) {
    const onAbort = () => {
      release();
      controller.abort(source.reason);
    };
    source.addEventListener('abort', onAbort, { once: true });
    listeners.push([source, onAbort]);
  }
  return { signal: controller.signal, release };
}

// An error response's body is never read. Cancel it so releasing the signal
// does not leave an unbounded read behind.
function discardResponseBody(response: Response): void {
  void response.body?.cancel().catch(() => {});
}

// Callers release() once the response body is read or discarded.
function buildRedisFetchSignal(
  defaultCapMs: number,
  options?: RedisCallOptions,
): { signal: AbortSignal; release: () => void } {
  const effectiveMs = typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? Math.min(defaultCapMs, Math.max(1, Math.ceil(options.timeoutMs)))
    : defaultCapMs;
  const timeoutSignal = AbortSignal.timeout(effectiveMs);
  return linkAbortSignals([timeoutSignal, options?.signal]);
}

/**
 * Cache read that keeps "miss" and "error" distinguishable. `getCachedJson`
 * collapses both to `null`, which is right for callers that degrade the same
 * way either way. Export it for the callers that must NOT: a read failure that
 * looks like an empty key is exactly how a dead upstream stays invisible in
 * every dashboard (issue #5850).
 *
 * `raw = true` skips the deployment key prefix (`getKeyPrefix()`); use it for
 * seed-owned keys written unprefixed by the Railway seeders, mirroring
 * `getCachedJson`'s own raw flag. Leave false for keys this app writes.
 */
async function readCachedJsonInternal(
  key: string,
  raw = false,
  unwrapSeedEnvelope = true,
  options?: RedisCallOptions,
): Promise<CacheReadResult> {
  if (options?.signal?.aborted) {
    return { status: 'error', error: options.signal.reason ?? new DOMException('Aborted', 'AbortError') };
  }
  if (process.env.LOCAL_API_MODE === 'tauri-sidecar') {
    try {
      const { sidecarCacheGet } = await import('./sidecar-cache.js');
      const value = sidecarCacheGet(key);
      return value == null ? { status: 'miss' } : { status: 'hit', value };
    } catch (error) {
      return { status: 'error', error };
    }
  }

  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return { status: 'miss' };
  const redisSignal = buildRedisFetchSignal(REDIS_OP_TIMEOUT_MS, options);
  try {
    const finalKey = raw ? key : prefixKey(key);
    const resp = await fetch(`${url}/get/${encodeURIComponent(finalKey)}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: redisSignal.signal,
    });
    if (!resp.ok) {
      discardResponseBody(resp);
      throw new Error(`Redis HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as { result?: string; error?: string };
    if (data.error) throw new Error(`Redis command error: ${data.error}`);
    if (!data.result) return { status: 'miss' };
    // Envelope-aware by default — RPC consumers get the bare payload regardless
    // of whether the writer has migrated to contract mode. Legacy shapes pass
    // through unchanged (unwrapEnvelope returns {_seed: null, data: raw}).
    const parsed = JSON.parse(data.result);
    return {
      status: 'hit',
      value: unwrapSeedEnvelope ? unwrapEnvelope(parsed).data : parsed,
    };
  } catch (error) {
    return { status: 'error', error };
  } finally {
    redisSignal.release();
  }
}

export async function readCachedJson(key: string, raw = false, options?: RedisCallOptions): Promise<CacheReadResult> {
  return readCachedJsonInternal(key, raw, true, options);
}

/** Status-aware read that preserves the runSeed contract envelope. */
export async function readCachedEnvelopeJson(key: string, raw = false): Promise<CacheReadResult> {
  return readCachedJsonInternal(key, raw, false);
}

export function logCacheReadError(key: string, err: unknown): void {
  // Structured timeout log goes to Sentry via Vercel integration. Large-
  // payload timeouts used to silently return null and let downstream callers
  // cache zero-state — see docs/plans/chokepoint-rpc-payload-split.md for
  // the incident that added this tag.
  //
  // AbortSignal.timeout() throws DOMException name='TimeoutError' (on V8
  // runtimes incl. Vercel Edge); manual controller.abort() throws
  // 'AbortError'. Checking only 'AbortError' meant the [REDIS-TIMEOUT] log
  // never fired — every timeout fell through to the generic console.warn.
  const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
  if (isTimeout) {
    console.error(`[REDIS-TIMEOUT] getCachedJson key=${key} timeoutMs=${REDIS_OP_TIMEOUT_MS}`);
  } else {
    console.warn('[redis] getCachedJson failed:', errMsg(err));
  }
}

/**
 * Like getCachedJson but throws on Redis/network failures instead of returning null.
 * Always uses the raw (unprefixed) key — callers that write via seed scripts (which bypass
 * the prefix system) must use this to read the same key they wrote.
 */
export async function getRawJson(key: string): Promise<unknown | null> {
  if (process.env.LOCAL_API_MODE === 'tauri-sidecar') {
    const { sidecarCacheGet } = await import('./sidecar-cache.js');
    return sidecarCacheGet(key);
  }
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Redis credentials not configured');
  const resp = await fetch(`${url}/get/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(REDIS_OP_TIMEOUT_MS),
  });
  if (!resp.ok) throw new Error(`Redis HTTP ${resp.status}`);
  const data = (await resp.json()) as { result?: string; error?: string };
  if (data.error) throw new Error(`Redis command error: ${data.error}`);
  if (!data.result) return null;
  // Envelope-aware: contract-mode canonical keys are stored as {_seed, data}.
  // unwrapEnvelope is a no-op on legacy (non-envelope) shapes.
  return unwrapEnvelope(JSON.parse(data.result)).data;
}

/**
 * Read a large seed-owned JSON value through Upstash's body command endpoint.
 * The normal 1.5-second GET deadline is intentionally too small for multi-MB
 * last-good fallbacks; this path uses the bounded pipeline deadline instead.
 */
export async function getLargeRawJson(key: string, timeoutMs?: number): Promise<unknown | null> {
  if (process.env.LOCAL_API_MODE === 'tauri-sidecar') {
    const { sidecarCacheGet } = await import('./sidecar-cache.js');
    return sidecarCacheGet(key);
  }
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  const resp = await fetch(`${url}/`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'worldmonitor-server/1.0 (redis)',
    },
    body: JSON.stringify(['GET', key]),
    signal: AbortSignal.timeout(resolvePipelineTimeoutMs(timeoutMs)),
  });
  if (!resp.ok) throw new Error(`Redis HTTP ${resp.status}`);
  const data = (await resp.json()) as { result?: string | null; error?: string };
  if (data.error) throw new Error(`Redis command error: ${data.error}`);
  if (!data.result) return null;
  return unwrapEnvelope(JSON.parse(data.result)).data;
}

/**
 * Read a key's value as a raw Upstash string — no JSON.parse, no envelope unwrap.
 * Use when a seeder stores a bare scalar (e.g., a snapshot_id pointer) via
 * `['SET', key, bareString]` without JSON.stringify. getCachedJson() on these
 * keys silently returns null because JSON.parse throws on unquoted strings,
 * and the try/catch swallows the error.
 *
 * Always uses the raw (unprefixed) key — matches the seed-script write path
 * (seeders don't know about the Vercel env-prefix scheme).
 */
export async function getCachedRawString(key: string): Promise<string | null> {
  if (process.env.LOCAL_API_MODE === 'tauri-sidecar') {
    const { sidecarCacheGet } = await import('./sidecar-cache.js');
    const v = sidecarCacheGet(key);
    return typeof v === 'string' ? v : null;
  }
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  try {
    const resp = await fetch(`${url}/get/${encodeURIComponent(key)}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(REDIS_OP_TIMEOUT_MS),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as { result?: string | null };
    return typeof data.result === 'string' && data.result.length > 0 ? data.result : null;
  } catch (err) {
    // AbortSignal.timeout() throws DOMException name='TimeoutError' (on V8
    // runtimes incl. Vercel Edge); manual controller.abort() throws 'AbortError'.
    // Match both so the [REDIS-TIMEOUT] structured log actually fires.
    const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    if (isTimeout) console.error(`[REDIS-TIMEOUT] getCachedRawString key=${key} timeoutMs=${REDIS_OP_TIMEOUT_MS}`);
    else console.warn('[redis] getCachedRawString failed:', errMsg(err));
    return null;
  }
}

export async function getCachedJson(key: string, raw = false, options?: RedisCallOptions): Promise<unknown | null> {
  const read = await readCachedJson(key, raw, options);
  if (read.status === 'hit') return read.value;
  if (read.status === 'error') logCacheReadError(key, read.error);
  return null;
}

/** Read a JSON value without discarding its runSeed contract metadata. */
export async function getCachedEnvelopeJson(key: string, raw = false): Promise<unknown | null> {
  const read = await readCachedJsonInternal(key, raw, false);
  if (read.status === 'hit') return read.value;
  if (read.status === 'error') logCacheReadError(key, read.error);
  return null;
}

export async function setCachedJson(
  key: string,
  value: unknown,
  ttlSeconds: number,
  raw = false,
  options?: RedisCallOptions,
): Promise<boolean> {
  if (options?.signal?.aborted) return false;
  if (process.env.LOCAL_API_MODE === 'tauri-sidecar') {
    const { sidecarCacheSet } = await import('./sidecar-cache.js');
    return sidecarCacheSet(key, value, ttlSeconds);
  }

  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return false;
  const redisSignal = buildRedisFetchSignal(REDIS_PIPELINE_TIMEOUT_MS, options);
  try {
    const finalKey = raw ? key : prefixKey(key);
    // Atomic SET with EX — single call avoids race between SET and EXPIRE (C-3 fix).
    // Body-mode (`POST /` with command array) instead of URL-path encoding because
    // `encodeURIComponent(JSON.stringify(value))` for payloads like `news:digest:v1`
    // (~126KB) blows past Node's default ~16KB URL limit on `http.createServer` —
    // the self-hosted `docker/redis-rest-proxy.mjs` silently drops the request with
    // ECONNRESET/EPIPE and the key never persists. Pipeline timeout (5s) instead of
    // the 1.5s op timeout because large payloads legitimately need the headroom and
    // this matches the body-mode pattern used by `runRedisPipeline` below.
    const resp = await fetch(`${url}/`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'worldmonitor-server/1.0 (redis)',
      },
      body: JSON.stringify(['SET', finalKey, JSON.stringify(value), 'EX', String(ttlSeconds)]),
      signal: redisSignal.signal,
    });
    const data = (await resp.json().catch(() => null)) as {
      result?: string;
      error?: string;
    } | null;
    if (!resp.ok || data?.error) {
      console.warn(`[redis] setCachedJson failed:`, data?.error ?? `HTTP ${resp.status}`);
      return false;
    }
    return true;
  } catch (err) {
    // sentry-coverage-ok: a cache write is best effort; callers treat false as not cached.
    console.warn('[redis] setCachedJson failed:', errMsg(err));
    return false;
  } finally {
    redisSignal.release();
  }
}

/**
 * First-writer-wins JSON publish. Uses SET NX EX so concurrent isolates cannot
 * overwrite a key the other already persisted. Returns true only when this
 * caller created the key; false means the key already existed or the write
 * could not be confirmed. Callers that need the persisted winner must GET
 * after this and fail closed on a miss.
 */
export async function setCachedJsonIfAbsent(
  key: string,
  value: unknown,
  ttlSeconds: number,
  raw = false,
  onError?: (error: unknown) => void,
  options?: RedisCallOptions,
): Promise<boolean> {
  if (options?.signal?.aborted) return false;
  if (process.env.LOCAL_API_MODE === 'tauri-sidecar') {
    const { sidecarCacheSetIfAbsent } = await import('./sidecar-cache.js');
    return sidecarCacheSetIfAbsent(key, value, ttlSeconds);
  }

  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return false;
  const redisSignal = buildRedisFetchSignal(REDIS_PIPELINE_TIMEOUT_MS, options);
  try {
    const finalKey = raw ? key : prefixKey(key);
    const resp = await fetch(`${url}/`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'worldmonitor-server/1.0 (redis)',
      },
      body: JSON.stringify(['SET', finalKey, JSON.stringify(value), 'EX', String(ttlSeconds), 'NX']),
      signal: redisSignal.signal,
    });
    const data = (await resp.json().catch(() => null)) as {
      result?: string | null;
      error?: string;
    } | null;
    if (!resp.ok || data?.error) {
      console.warn(`[redis] setCachedJsonIfAbsent failed:`, data?.error ?? `HTTP ${resp.status}`);
      return false;
    }
    return data?.result === 'OK';
  } catch (err) {
    // sentry-coverage-ok: onError receives the original exception before the fail-closed return.
    onError?.(err);
    console.warn('[redis] setCachedJsonIfAbsent failed:', errMsg(err));
    return false;
  } finally {
    redisSignal.release();
  }
}

/** Read a bounded Redis list whose members are independently JSON encoded. */
export async function readCachedJsonList(
  key: string,
  limit: number,
  raw = false,
): Promise<CacheReadResult> {
  const boundedLimit = Number.isFinite(limit)
    ? Math.max(1, Math.floor(limit))
    : 1;
  if (process.env.LOCAL_API_MODE === 'tauri-sidecar') {
    try {
      const { sidecarCacheGet } = await import('./sidecar-cache.js');
      const value = sidecarCacheGet(key);
      if (!Array.isArray(value) || value.length === 0) return { status: 'miss' };
      return { status: 'hit', value: value.slice(0, boundedLimit) };
    } catch (error) {
      return { status: 'error', error };
    }
  }

  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return { status: 'miss' };

  const finalKey = raw ? key : prefixKey(key);
  try {
    const response = await fetch(`${url}/`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'worldmonitor-server/1.0 (redis)',
      },
      body: JSON.stringify(['LRANGE', finalKey, '0', String(boundedLimit - 1)]),
      signal: AbortSignal.timeout(REDIS_PIPELINE_TIMEOUT_MS),
    });
    const data = (await response.json().catch(() => null)) as {
      result?: unknown;
      error?: string;
    } | null;
    if (!response.ok || data?.error) {
      return {
        status: 'error',
        error: new Error(data?.error ?? `Redis HTTP ${response.status}`),
      };
    }
    if (!Array.isArray(data?.result)) {
      return {
        status: 'error',
        error: new Error('Redis LRANGE returned a malformed result'),
      };
    }
    if (data.result.length === 0) return { status: 'miss' };
    return {
      status: 'hit',
      value: data.result.map((item) => {
        if (typeof item !== 'string') return item;
        try {
          return JSON.parse(item) as unknown;
        } catch {
          return item;
        }
      }),
    };
  } catch (error) {
    return { status: 'error', error };
  }
}

/**
 * Atomically deduplicate, prepend, trim, and expire a JSON list. The transaction
 * avoids lost updates across concurrent edge isolates without requiring Lua,
 * which the self-hosted Redis proxy intentionally blocks.
 */
export async function prependCachedJsonList(
  key: string,
  value: unknown,
  limit: number,
  ttlSeconds: number,
  raw = false,
): Promise<boolean> {
  const boundedLimit = Number.isFinite(limit)
    ? Math.max(1, Math.floor(limit))
    : 1;
  const boundedTtlSeconds = Number.isFinite(ttlSeconds)
    ? Math.max(1, Math.floor(ttlSeconds))
    : 1;
  let encoded: string;
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) return false;
    encoded = serialized;
  } catch {
    return false;
  }

  if (process.env.LOCAL_API_MODE === 'tauri-sidecar') {
    try {
      const { sidecarCacheGet, sidecarCacheSet } = await import('./sidecar-cache.js');
      const existing = sidecarCacheGet(key);
      const retained = Array.isArray(existing)
        ? existing.filter((item) => JSON.stringify(item) !== encoded)
        : [];
      return sidecarCacheSet(key, [value, ...retained].slice(0, boundedLimit), boundedTtlSeconds);
    } catch (err) {
      // sentry-coverage-ok: this helper returns false to its caller, and a
      // history write must never fail the current response it will inform.
      console.warn('[redis] prependCachedJsonList failed:', errMsg(err));
      return false;
    }
  }

  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return false;
  const finalKey = raw ? key : prefixKey(key);
  const commands = [
    ['LREM', finalKey, '0', encoded],
    ['LPUSH', finalKey, encoded],
    ['LTRIM', finalKey, '0', String(boundedLimit - 1)],
    ['EXPIRE', finalKey, String(boundedTtlSeconds)],
  ];
  try {
    const response = await fetch(`${url}/multi-exec`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'worldmonitor-server/1.0 (redis)',
      },
      body: JSON.stringify(commands),
      signal: AbortSignal.timeout(REDIS_PIPELINE_TIMEOUT_MS),
    });
    const data = (await response.json().catch(() => null)) as
      | Array<{ result?: unknown; error?: string }>
      | { error?: string }
      | null;
    const failedCommand = Array.isArray(data)
      ? data.find((item) => item.error || item.result === 'ERR')
      : undefined;
    if (
      !response.ok
      || !Array.isArray(data)
      || data.length !== commands.length
      || failedCommand !== undefined
    ) {
      console.warn('[redis] prependCachedJsonList failed:',
        Array.isArray(data)
          ? failedCommand?.error ?? failedCommand?.result ?? `HTTP ${response.status}`
          : data?.error ?? `HTTP ${response.status}`);
      return false;
    }
    return true;
  } catch (err) {
    // sentry-coverage-ok: this helper returns false to its caller, and a
    // history write must never fail the current response it will inform.
    console.warn('[redis] prependCachedJsonList failed:', errMsg(err));
    return false;
  }
}

const NEG_SENTINEL = '__WM_NEG__';
/** Default negative-cache window for a fetcher that returned null. */
export const CACHED_FETCH_NEGATIVE_TTL_SECONDS = 120;
const FETCH_ERROR_NEGATIVE_TTL_SECONDS = 30;
/** Short isolate-local backoff when error negative-caching is disabled. Distinct from NEG_SENTINEL. */
const FETCH_ERROR_UNAVAILABLE_BACKOFF_SECONDS = 3;
const REDIS_FAILURE_POSITIVE_TTL_SECONDS = 30;
const LOCAL_FALLBACK_MAX_ENTRIES = 5000;

const localNegativeUntil = new Map<string, number>();
/** Per-key unavailable backoff used only when `cacheFetcherErrors: false` (no Redis NEG_SENTINEL). */
const localUnavailableUntil = new Map<string, number>();
const localPositiveFallback = new Map<string, { value: unknown; expiresAt: number }>();

function evictOldestLocalFallbackEntries<T>(map: Map<string, T>): void {
  while (map.size > LOCAL_FALLBACK_MAX_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) return;
    map.delete(oldestKey);
  }
}

function effectiveFetchErrorNegativeTtlSeconds(negativeTtlSeconds: number): number {
  return Math.max(1, Math.min(negativeTtlSeconds, FETCH_ERROR_NEGATIVE_TTL_SECONDS));
}

function armLocalNegativeCooldown(key: string, ttlSeconds: number): void {
  localNegativeUntil.set(key, Date.now() + ttlSeconds * 1000);
  evictOldestLocalFallbackEntries(localNegativeUntil);
}

function hasLocalNegativeCooldown(key: string): boolean {
  const expiresAt = localNegativeUntil.get(key);
  if (expiresAt === undefined) return false;
  if (expiresAt > Date.now()) return true;
  localNegativeUntil.delete(key);
  return false;
}

function armLocalUnavailableBackoff(key: string, ttlSeconds: number): void {
  localUnavailableUntil.set(key, Date.now() + ttlSeconds * 1000);
  evictOldestLocalFallbackEntries(localUnavailableUntil);
}

function hasLocalUnavailableBackoff(key: string): boolean {
  const expiresAt = localUnavailableUntil.get(key);
  if (expiresAt === undefined) return false;
  if (expiresAt > Date.now()) return true;
  localUnavailableUntil.delete(key);
  return false;
}

// Test-only: clear the short unavailable backoff so recovery paths can be exercised
// without sleeping FETCH_ERROR_UNAVAILABLE_BACKOFF_SECONDS.
export function __clearLocalUnavailableBackoffForTests(): void {
  localUnavailableUntil.clear();
}

function effectiveRedisFailurePositiveTtlSeconds(ttlSeconds: number): number {
  return Math.max(1, Math.min(ttlSeconds, REDIS_FAILURE_POSITIVE_TTL_SECONDS));
}

// Positive fallback is only a short isolate-local bridge for Redis outages.
// Keep it capped and clamp caller TTLs so stale fresh data never lingers.
function armLocalPositiveFallback(key: string, value: unknown, ttlSeconds: number): void {
  const effectiveTtlSeconds = effectiveRedisFailurePositiveTtlSeconds(ttlSeconds);
  localPositiveFallback.set(key, {
    value,
    expiresAt: Date.now() + effectiveTtlSeconds * 1000,
  });
  evictOldestLocalFallbackEntries(localPositiveFallback);
}

function readLocalPositiveFallback(key: string): unknown | undefined {
  const cached = localPositiveFallback.get(key);
  if (cached === undefined) return undefined;
  if (cached.expiresAt > Date.now()) return cached.value;
  localPositiveFallback.delete(key);
  return undefined;
}

/**
 * Max keys per MGET command in batch reads. Upstash enforces its 50 MiB limit
 * per command (not per pipeline), and bills each MGET as 1 command regardless of
 * key count. At 100 keys/chunk, even multi-KB feed/bootstrap values stay well
 * under the 50 MiB ceiling while cutting billed commands up to 100x.
 */
const MGET_CHUNK_SIZE = 100;
/**
 * Max concurrent per-chunk MGET HTTP requests in `getCachedJsonBatchWithStatus`.
 * Sending each 100-key chunk in its own `/pipeline` POST keeps the same Upstash
 * billed command count (`ceil(N / 100)`), shrinks each HTTP response ~10x on
 * large batches (such as `full:en` feed prefetching), and isolates a single
 * timeout or HTTP error to its 100-key chunk instead of invalidating the batch.
 */
const MGET_MAX_CONCURRENCY = 4;

export interface BatchJsonReadResult {
  /** Parsed values for keys that hit in cache (misses, sentinels, and failed chunks omitted). */
  values: Map<string, unknown>;
  /**
   * Keys whose cache lookup succeeded (hit or confirmed miss). Keys omitted
   * from this set belong to a failed chunk or failed batch request and should
   * fall back to an individual read rather than being treated as absent.
   */
  confirmed: Set<string>;
}

export interface BatchJsonReadOptions {
  /** Total wall-clock budget across all MGET waves (defaults to REDIS_PIPELINE_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Optional caller abort signal (for example, a request or digest deadline). */
  signal?: AbortSignal;
}

/**
 * Batch GET using Upstash pipeline API with chunked MGET — billed as
 * ceil(N / 100) commands instead of N. Each 100-key chunk runs in its own
 * bounded-concurrency HTTP request so a timeout or HTTP failure on one chunk
 * cannot invalidate the remaining chunks, while all waves share a single total
 * batch deadline (`options.timeoutMs ?? REDIS_PIPELINE_TIMEOUT_MS`) and
 * optional caller `signal`.
 */
export async function getCachedJsonBatchWithStatus(
  keys: string[],
  raw = false,
  options?: BatchJsonReadOptions,
): Promise<BatchJsonReadResult> {
  const values = new Map<string, unknown>();
  const confirmed = new Set<string>();
  if (keys.length === 0 || options?.signal?.aborted) return { values, confirmed };

  if (process.env.LOCAL_API_MODE === 'tauri-sidecar') {
    try {
      const { sidecarCacheGet } = await import('./sidecar-cache.js');
      for (const key of keys) {
        const value = sidecarCacheGet(key);
        confirmed.add(key);
        if (value != null) values.set(key, value);
      }
    } catch (error) {
      console.warn('[redis] getCachedJsonBatch failed:', errMsg(error));
    }
    return { values, confirmed };
  }

  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    for (const key of keys) confirmed.add(key);
    return { values, confirmed };
  }

  const batchTimeoutMs = resolvePipelineTimeoutMs(options?.timeoutMs);
  const callerSignal = options?.signal;
  const batchTimeoutSignal = AbortSignal.timeout(batchTimeoutMs);
  const { signal: fetchSignal, release: releaseFetchSignal } = linkAbortSignals([batchTimeoutSignal, callerSignal]);

  const chunks: string[][] = [];
  for (let offset = 0; offset < keys.length; offset += MGET_CHUNK_SIZE) {
    chunks.push(keys.slice(offset, offset + MGET_CHUNK_SIZE));
  }

  const fetchChunk = async (chunk: string[]): Promise<void> => {
    if (fetchSignal.aborted) return;

    const pipeline = [['MGET', ...chunk.map((k) => (raw ? k : prefixKey(k)))]];
    try {
      const resp = await fetch(`${url}/pipeline`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'User-Agent': 'worldmonitor-server/1.0 (redis)',
        },
        body: JSON.stringify(pipeline),
        signal: fetchSignal,
      });
      if (!resp.ok) {
        discardResponseBody(resp);
        console.warn(`[redis] getCachedJsonBatch HTTP ${resp.status} chunkKeys=${chunk.length}`);
        return;
      }

      const data = (await resp.json()) as Array<{ result?: unknown; error?: string }>;
      if (!Array.isArray(data)) {
        console.warn(`[redis] getCachedJsonBatch malformed response chunkKeys=${chunk.length}`);
        return;
      }
      const entry = data[0];
      if (!entry || entry.error || !Array.isArray(entry.result) || entry.result.length !== chunk.length) {
        console.warn(
          `[redis] getCachedJsonBatch invalid chunk result chunkKeys=${chunk.length} error=${entry?.error ?? 'shape-mismatch'}`,
        );
        return;
      }
      const chunkValues = entry.result as Array<string | null | undefined>;
      for (let i = 0; i < chunk.length; i++) {
        const key = chunk[i]!;
        confirmed.add(key);
        const rawResult = chunkValues[i];
        if (typeof rawResult !== 'string' || rawResult.length === 0) continue;
        try {
          const parsed = JSON.parse(rawResult);
          if (parsed === NEG_SENTINEL) continue;
          // Envelope-aware: unwrap contract-mode canonical keys; legacy values
          // pass through.
          values.set(key, unwrapEnvelope(parsed).data);
        } catch {
          /* skip malformed */
        }
      }
    } catch (err) {
      // sentry-coverage-ok: failed chunk leaves keys omitted from confirmed so
      // callers fall back to per-key reads without silently treating them as absent.
      const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      if (isTimeout) {
        console.error(`[REDIS-TIMEOUT] getCachedJsonBatch keys=${chunk.length} timeoutMs=${batchTimeoutMs}`);
      } else {
        console.warn('[redis] getCachedJsonBatch failed:', errMsg(err));
      }
    }
  };

  if (chunks.length === 1) {
    await fetchChunk(chunks[0]!);
  } else {
    let nextChunk = 0;
    const workerCount = Math.min(MGET_MAX_CONCURRENCY, chunks.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (nextChunk < chunks.length) {
        if (fetchSignal.aborted) break;
        const chunk = chunks[nextChunk++]!;
        await fetchChunk(chunk);
      }
    }));
  }
  releaseFetchSignal();
  return { values, confirmed };
}

/**
 * Batch GET using Upstash pipeline API with chunked MGET — billed as
 * ceil(N / 100) commands instead of N, sharing one total batch deadline across
 * all chunk waves (`options.timeoutMs ?? REDIS_PIPELINE_TIMEOUT_MS`).
 * Returns a Map of key → parsed JSON value (missing/failed/sentinel keys omitted).
 */
export async function getCachedJsonBatch(
  keys: string[],
  raw = false,
  options?: BatchJsonReadOptions,
): Promise<Map<string, unknown>> {
  return (await getCachedJsonBatchWithStatus(keys, raw, options)).values;
}

/**
 * Is there a Redis to talk to at all?
 *
 * Callers that must distinguish "no store exists here" from "the store failed"
 * need this, because every command helper below collapses both into an empty
 * result. Reading it through this function rather than process.env directly
 * keeps it stubbable alongside the command helpers in tests.
 */
export function isRedisConfigured(): boolean {
  if (process.env.LOCAL_API_MODE === 'tauri-sidecar') return true;
  return Boolean(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);
}

export type RedisPipelineCommand = Array<string | number>;
export type RedisCommandResult = { result?: unknown; error?: string };

function prefixPipelineArg(item: string | number): string | number {
  return typeof item === 'string' ? prefixKey(item) : item;
}

function normalizePipelineCommand(command: RedisPipelineCommand, raw: boolean): RedisPipelineCommand {
  if (raw || command.length < 2) return [...command];
  const [verb, key, ...rest] = command;
  if (typeof verb !== 'string' || typeof key !== 'string') return [...command];
  const upperVerb = verb.toUpperCase();
  if (upperVerb === 'EVAL') {
    const keyCount = Number(rest[0]);
    if (!Number.isInteger(keyCount) || keyCount < 0 || rest.length < keyCount + 1) return [...command];
    const keys = rest.slice(1, keyCount + 1).map(prefixPipelineArg);
    return [verb, key, rest[0]!, ...keys, ...rest.slice(keyCount + 1)];
  }
  return [verb, prefixKey(key), ...(upperVerb === 'MGET' ? rest.map(prefixPipelineArg) : rest)];
}

function resolvePipelineTimeoutMs(timeoutMs?: number): number {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return REDIS_PIPELINE_TIMEOUT_MS;
  }
  return Math.min(REDIS_PIPELINE_TIMEOUT_MS, Math.max(1, Math.ceil(timeoutMs)));
}

/**
 * Execute allowlisted Redis commands through Upstash's pipeline endpoint.
 *
 * `timeoutMs` can tighten, but never extend, the shared pipeline timeout. It
 * lets callers with an absolute response deadline abort the request inside
 * their remaining budget instead of either starting a full five-second call
 * or leaving work behind after their response has completed.
 */
export async function runRedisPipeline(
  commands: RedisPipelineCommand[],
  raw = false,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<RedisCommandResult[]> {
  if (signal?.aborted) return [];
  if (process.env.LOCAL_API_MODE === 'tauri-sidecar') return [];
  if (commands.length === 0) return [];

  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return [];

  const redisSignal = buildRedisFetchSignal(REDIS_PIPELINE_TIMEOUT_MS, { timeoutMs, signal });
  try {
    const response = await fetch(`${url}/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(commands.map((command) => normalizePipelineCommand(command, raw))),
      signal: redisSignal.signal,
    });
    if (!response.ok) {
      discardResponseBody(response);
      console.warn(`[redis] runRedisPipeline HTTP ${response.status}`);
      return [];
    }
    return (await response.json()) as RedisCommandResult[];
  } catch (err) {
    // sentry-coverage-ok: callers treat an empty result as an unconfirmed pipeline.
    console.warn('[redis] runRedisPipeline failed:', errMsg(err));
    return [];
  } finally {
    redisSignal.release();
  }
}

/**
 * Execute allowlisted Redis commands in one MULTI/EXEC transaction.
 * `timeoutMs` can tighten, but never extend, the shared pipeline timeout.
 */
export async function runRedisTransaction(
  commands: RedisPipelineCommand[],
  raw = false,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<RedisCommandResult[]> {
  if (signal?.aborted) return [];
  if (process.env.LOCAL_API_MODE === 'tauri-sidecar') return [];
  if (commands.length === 0) return [];

  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return [];

  const redisSignal = buildRedisFetchSignal(REDIS_PIPELINE_TIMEOUT_MS, { timeoutMs, signal });
  try {
    const response = await fetch(`${url}/multi-exec`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'worldmonitor-server/1.0 (redis)',
      },
      body: JSON.stringify(commands.map((command) => normalizePipelineCommand(command, raw))),
      signal: redisSignal.signal,
    });
    if (!response.ok) {
      discardResponseBody(response);
      console.warn(`[redis] runRedisTransaction HTTP ${response.status}`);
      return [];
    }
    const data = (await response.json().catch(() => null)) as RedisCommandResult[] | null;
    if (!Array.isArray(data)) {
      console.warn('[redis] runRedisTransaction returned an invalid response');
      return [];
    }
    return data;
  } catch (err) {
    // sentry-coverage-ok: callers treat an empty result as an unconfirmed
    // transaction and preserve the previous cache generation.
    console.warn('[redis] runRedisTransaction failed:', errMsg(err));
    return [];
  } finally {
    redisSignal.release();
  }
}

export async function compareAndDeleteRedisKey(key: string, expectedValue: string, raw = false): Promise<boolean> {
  if (process.env.LOCAL_API_MODE === 'tauri-sidecar') return false;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token || !expectedValue) return false;

  const finalKey = raw ? key : prefixKey(key);
  try {
    const response = await fetch(`${url}/`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(['EVAL', COMPARE_AND_DELETE_SCRIPT, '1', finalKey, expectedValue]),
      signal: AbortSignal.timeout(REDIS_PIPELINE_TIMEOUT_MS),
    });
    if (!response.ok) {
      console.warn(`[redis] compareAndDeleteRedisKey HTTP ${response.status}`);
      return false;
    }
    const data = (await response.json().catch(() => null)) as {
      result?: unknown;
      error?: string;
    } | null;
    if (data?.error) {
      console.warn('[redis] compareAndDeleteRedisKey failed:', data.error);
      return false;
    }
    return data?.result === 1;
  } catch (err) {
    console.warn('[redis] compareAndDeleteRedisKey failed:', errMsg(err));
    return false;
  }
}

/**
 * In-flight request coalescing map.
 * When multiple concurrent requests hit the same cache key during a miss,
 * only the first triggers the upstream fetch — others await the same promise.
 * This eliminates duplicate upstream API calls within a single Edge Function invocation.
 */
const inflight = new Map<string, Promise<unknown>>();

/**
 * Default upper bound on how long a single fetcher may run before its
 * inflight entry is forced to settle (#3539).
 *
 * Without this, a fetcher with no internal timeout (no AbortController, no
 * `fetch` `signal`) that truly never settles persists in the inflight Map
 * for the lifetime of the Vercel isolate — every subsequent caller for that
 * key gets handed the same unresolved promise, permanently poisoning it.
 *
 * 30s comfortably exceeds well-behaved HTTP fetchers (UPSTREAM_TIMEOUT_MS is
 * typically 5–15s), so this only fires on misbehaving callers. Callers whose
 * fetcher legitimately runs longer (LLM reasoning, multi-stage aggregations)
 * MUST pass an explicit `opts.timeoutMs` set above their internal budget,
 * otherwise the cache layer will pre-empt the caller's own timeout/fallback.
 */
const FETCHER_TIMEOUT_MS_DEFAULT = 30_000;
let fetcherTimeoutDefaultMs = FETCHER_TIMEOUT_MS_DEFAULT;

/** Identifies the cache layer's own fetcher backstop without matching text. */
export class CachedFetchTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CachedFetchTimeoutError';
  }
}

// Test-only: override the DEFAULT inflight timeout so unit tests can exercise
// the timeout branch without sleeping for 30s. Per-call `opts.timeoutMs` still
// wins. No production caller should ever invoke this.
export function __setFetcherTimeoutForTests(ms: number): void {
  fetcherTimeoutDefaultMs = ms;
}
export function __resetFetcherTimeoutForTests(): void {
  fetcherTimeoutDefaultMs = FETCHER_TIMEOUT_MS_DEFAULT;
}

/**
 * Loader for a cache miss. `signal` aborts when the cache-layer timeout
 * fires. A loader that ignores the argument behaves as before.
 */
export type CachedJsonFetcher<T extends object> = (signal: AbortSignal) => Promise<T | null>;

/**
 * Race the fetcher promise against a setTimeout so the inflight slot is
 * guaranteed to settle even if the fetcher hangs forever. The timer is
 * cleared as soon as either side settles so we don't leak handles or keep
 * the isolate awake unnecessarily.
 *
 * The fetcher may take an AbortSignal. When the timeout fires, this aborts
 * that signal with a CachedFetchTimeoutError so an opt-in fetcher can cancel
 * its own upstream work. Fetchers that ignore the argument keep running until
 * they settle. Call sites can adopt the signal over time.
 */
function withFetcherTimeout<T>(
  fetcher: (signal: AbortSignal) => Promise<T>,
  key: string,
  timeoutMs: number,
  callerName: 'cachedFetchJson' | 'cachedFetchJsonWithMeta',
): Promise<T> {
  const controller = new AbortController();
  // Start the fetcher before the timer. A synchronous throw must leave no
  // timer behind, matching the previous call-site order.
  const fetcherPromise = fetcher(controller.signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new CachedFetchTimeoutError(`${callerName} timeout after ${timeoutMs}ms for "${key}"`);
      // Settle the race before aborting. An abort listener that settles the
      // fetcher must not replace the cache-layer timeout error.
      reject(error);
      controller.abort(error);
    }, timeoutMs);
  });
  return Promise.race([fetcherPromise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/**
 * Per-call cache-helper options.
 *
 * - `timeoutMs`: Hard upper bound on the fetcher. Defaults to 30s. Pass a
 *   value above the caller's internal timeout (LLM `timeoutMs`, aggregated
 *   `UPSTREAM_TIMEOUT_MS` sum) so the cache layer doesn't pre-empt the
 *   caller's own bound. The cache safety net should be the LAST resort.
 * - `cacheFetcherErrors`: Cache a short negative sentinel when the fetcher
 *   rejects. Defaults to true. Disable only when an upstream error must remain
 *   distinguishable from a definitive negative result. The disabled path also
 *   delegates error logging to the caller so sensitive cache keys are not
 *   exposed by the helper's default log, and arms a short isolate-local
 *   unavailable backoff (not NEG_SENTINEL) so a sustained outage does not
 *   re-fan-out to upstream at full request rate. Applies to both
 *   `cachedFetchJson` and `cachedFetchJsonWithMeta`.
 */
export interface CachedFetchOpts {
  timeoutMs?: number;
  cacheFetcherErrors?: boolean;
  /**
   * Cache a payload whose only no-store marker is `upstreamUnavailable`.
   * Use this only when the payload contains useful partial data. Null results
   * and all other no-store markers keep the normal negative-cache behavior.
   */
  cacheUpstreamUnavailablePayloads?: boolean;
}

/**
 * Check cache, then fetch with coalescing on miss.
 * Concurrent callers for the same key share a single upstream fetch + Redis write.
 * When fetcher returns null, a sentinel is cached for negativeTtlSeconds to prevent request storms.
 *
 * The fetcher is force-rejected after `opts.timeoutMs` (default 30s, #3539)
 * so a misbehaving fetcher cannot poison the inflight Map for the isolate
 * lifetime. Callers with legitimately long-running fetchers (LLM, multi-stage
 * upstream aggregation) MUST pass `opts.timeoutMs` above their internal bound.
 */
export async function cachedFetchJson<T extends object>(
  key: string,
  ttlSeconds: number,
  fetcher: CachedJsonFetcher<T>,
  negativeTtlSeconds = CACHED_FETCH_NEGATIVE_TTL_SECONDS,
  opts?: CachedFetchOpts,
): Promise<T | null> {
  // Rebuild the public option shape so structurally assignable objects cannot
  // leak cachedFetchJsonWithMeta-only fields into the shared implementation.
  const coreOpts = opts === undefined
    ? undefined
    : {
        timeoutMs: opts.timeoutMs,
        cacheFetcherErrors: opts.cacheFetcherErrors,
        cacheUpstreamUnavailablePayloads: opts.cacheUpstreamUnavailablePayloads,
      };
  const result = await cachedFetchJsonCore(key, ttlSeconds, fetcher, negativeTtlSeconds, coreOpts, 'cachedFetchJson');
  return result.data;
}

/**
 * Per-call usage-telemetry hook for upstream event emission (issue #3381).
 *
 * The only required field is `provider` — its presence is what tells the
 * helper "emit an upstream event for this call." Everything else is filled
 * in by the gateway-set UsageScope (request_id, customer_id, route, tier,
 * ctx) via AsyncLocalStorage. Pass overrides explicitly if you need to.
 *
 * Use this when calling fetchJson / cachedFetchJsonWithMeta from a code
 * path that runs inside a gateway-handled request. For helpers used
 * outside any request (cron, scripts), no scope exists and emission is
 * skipped silently.
 */
export interface UsageHook {
  provider: string;
  operation?: string;
  host?: string;
  // Overrides — leave unset to inherit from gateway-set UsageScope.
  ctx?: { waitUntil: (p: Promise<unknown>) => void };
  requestId?: string;
  customerId?: string | null;
  route?: string;
  tier?: number;
}

/**
 * Like cachedFetchJson but reports the data source.
 * Use when callers need to distinguish cache hits from fresh fetches
 * (e.g. to set provider/cached metadata on responses).
 *
 * Returns { data, source, leader } where source is:
 *   'cache'  — served from Redis
 *   'fresh'  — fetcher ran (leader) or joined an in-flight fetch (follower)
 *   'skipped' — caller-local gate prevented a fetch after cache/in-flight miss
 * and leader is true only for the caller that actually ran the fetcher.
 *
 * If `opts.usage` is supplied, an upstream event is emitted on the fresh
 * path (issue #3381). Pass-through for callers that don't care about
 * telemetry — backwards-compatible.
 *
 * If `opts.shouldFetch` resolves false after all cache and in-flight checks,
 * the fetcher is skipped without writing a negative sentinel. Use this for
 * caller-local availability gates whose result must not poison a shared key.
 * `opts.cacheFailures: false` similarly makes nulls, no-store payloads, and
 * thrown fetches non-cacheable. `opts.inflightKey` lets callers share positive
 * cache entries while isolating provider-local work and failures.
 * `opts.onPositiveResult` keeps the in-flight slot open for a caller-owned
 * commit phase after a valid fetch result.
 * `opts.isCallerLocalError` identifies admission failures that belong only to
 * the fetch leader. These errors do not arm shared cache backoff, and an
 * in-flight follower re-enters admission under its own request instead of
 * inheriting any preceding leader's failure.
 */
type CachedFetchWithMetaOpts<T extends object = object> = CachedFetchOpts & {
  usage?: UsageHook;
  shouldFetch?: () => boolean | Promise<boolean>;
  cacheFailures?: boolean;
  cachePositiveResult?: boolean;
  onPositiveResult?: (result: T) => Promise<void>;
  inflightKey?: string;
  isCallerLocalError?: (error: unknown) => boolean;
};

export async function cachedFetchJsonWithMeta<T extends object>(
  key: string,
  ttlSeconds: number,
  fetcher: CachedJsonFetcher<T>,
  negativeTtlSeconds = CACHED_FETCH_NEGATIVE_TTL_SECONDS,
  opts?: CachedFetchWithMetaOpts<T>,
): Promise<{ data: T | null; source: 'cache' | 'fresh' | 'skipped'; leader: boolean }> {
  return cachedFetchJsonCore(key, ttlSeconds, fetcher, negativeTtlSeconds, opts, 'cachedFetchJsonWithMeta');
}

// Shared implementation behind cachedFetchJson / cachedFetchJsonWithMeta.
// cachedFetchJson is the WithMeta behavior with every WithMeta-only opt left
// at its default (no inflightKey override, no shouldFetch gate, no
// per-fetch usage telemetry, cacheFailures/isCallerLocalError unset) and
// { data, source, leader } narrowed down to plain `data`. `callerName`
// keeps the timeout/backoff/log messages attributed to whichever public
// entry point the caller actually used, matching withFetcherTimeout's
// existing per-caller message convention.
async function cachedFetchJsonCore<T extends object>(
  key: string,
  ttlSeconds: number,
  fetcher: CachedJsonFetcher<T>,
  negativeTtlSeconds: number,
  opts: CachedFetchWithMetaOpts<T> | undefined,
  callerName: 'cachedFetchJson' | 'cachedFetchJsonWithMeta',
): Promise<{ data: T | null; source: 'cache' | 'fresh' | 'skipped'; leader: boolean }> {
  const cached = await readCachedJson(key);
  if (cached.status === 'hit') {
    if (cached.value === NEG_SENTINEL) return { data: null, source: 'cache', leader: false };
    return { data: cached.value as T, source: 'cache', leader: false };
  }
  const localPositive = readLocalPositiveFallback(key);
  if (localPositive !== undefined) return { data: localPositive as T, source: 'cache', leader: false };
  const hadCacheReadError = cached.status === 'error';
  if (cached.status === 'error') {
    logCacheReadError(key, cached.error);
    if (hasLocalNegativeCooldown(key)) return { data: null, source: 'cache', leader: false };
  }
  if (hasLocalUnavailableBackoff(key)) {
    throw new Error(`${callerName} unavailable backoff active for "${key}"`);
  }

  const inflightKey = opts?.inflightKey ?? key;
  const shouldFetch = opts?.shouldFetch;
  let admissionChecked = shouldFetch == null;
  while (true) {
    const existing = inflight.get(inflightKey);
    if (existing) {
      try {
        const data = (await existing) as T | null;
        return { data, source: 'fresh', leader: false };
      } catch (error) {
        if (!opts?.isCallerLocalError?.(error)) throw error;
        // The leader's promise removes itself from `inflight` before its
        // rejection reaches followers. Loop so one follower becomes the next
        // leader and the rest coalesce behind that request's own admission. If
        // several caller-local leaders fail in sequence, each waiter keeps its
        // own outcome instead of inheriting the last failed principal's error.
        continue;
      }
    }

    if (!admissionChecked) {
      admissionChecked = true;
      if (!(await shouldFetch!())) return { data: null, source: 'skipped', leader: false };
      // Async admission yields before a leader is registered. Recheck the
      // per-key promise so simultaneous admitted callers still share one
      // upstream request.
      continue;
    }

    break;
  }

  const fetchT0 = Date.now();
  let upstreamStatus = 0;
  let cacheStatus: 'miss' | 'neg-sentinel' = 'miss';

  const timeoutMs = opts?.timeoutMs ?? fetcherTimeoutDefaultMs;
  const promise = withFetcherTimeout(fetcher, key, timeoutMs, callerName)
    .then(async (result) => {
      // Only count an upstream call as a 200 when it actually returned data.
      // A null result triggers the neg-sentinel branch below — these are
      // empty/failed upstream calls and must NOT show up as `status=200` in
      // dashboards (would poison the cache-hit-ratio recipe and per-provider
      // error rates). Use status=0 for the empty branch; cache_status carries
      // the structural detail.
      if (result != null) {
        const noStoreReason = getRpcNoStoreReasonFromPayload(result, { includeAvailableFalse: false });
        const cachePartialUpstreamResult = noStoreReason === 'upstream-unavailable'
          && opts?.cacheUpstreamUnavailablePayloads === true
          && getRpcNoStoreReasonFromPayload(
            { ...result, upstreamUnavailable: false },
            { includeAvailableFalse: false },
          ) === null;
        if (noStoreReason && !cachePartialUpstreamResult) {
          upstreamStatus = 0;
          if (opts?.cacheFailures !== false) {
            cacheStatus = 'neg-sentinel';
            armLocalNegativeCooldown(key, negativeTtlSeconds);
            await setCachedJson(key, NEG_SENTINEL, negativeTtlSeconds);
          }
        } else {
          upstreamStatus = 200;
          const wrote = opts?.cachePositiveResult === false
            ? true
            : await setCachedJson(key, result, ttlSeconds);
          // See cachedFetchJson(): this short in-process bridge is only for
          // remote Redis outages, not local sidecar cache writes.
          if (opts?.cachePositiveResult !== false
            && (hadCacheReadError || (!wrote && hasRemoteRedisConfig()))) {
            armLocalPositiveFallback(key, result, ttlSeconds);
          }
          if (opts?.cachePositiveResult === false) await opts.onPositiveResult?.(result);
        }
      } else {
        upstreamStatus = 0;
        if (opts?.cacheFailures !== false) {
          cacheStatus = 'neg-sentinel';
          armLocalNegativeCooldown(key, negativeTtlSeconds);
          await setCachedJson(key, NEG_SENTINEL, negativeTtlSeconds);
        }
      }
      return result;
    })
    .catch(async (err: unknown) => {
      upstreamStatus = 0;
      if (opts?.isCallerLocalError?.(err)) {
        // Caller-local admission failures must not mutate provider-independent
        // cache or backoff state shared by other principals.
      } else if (opts?.cacheFailures === false) {
        // Provider-local failures must not mutate a provider-independent key.
      } else if (opts?.cacheFetcherErrors !== false) {
        cacheStatus = 'neg-sentinel';
        const errorTtlSeconds = effectiveFetchErrorNegativeTtlSeconds(negativeTtlSeconds);
        armLocalNegativeCooldown(key, errorTtlSeconds);
        await setCachedJson(key, NEG_SENTINEL, errorTtlSeconds);
        console.warn(`[redis] ${callerName} fetcher failed for "${key}":`, errMsg(err));
      } else {
        armLocalUnavailableBackoff(key, FETCH_ERROR_UNAVAILABLE_BACKOFF_SECONDS);
      }
      throw err;
    })
    .finally(() => {
      inflight.delete(inflightKey);
    });

  inflight.set(inflightKey, promise);
  let data: T | null;
  try {
    data = await promise;
  } finally {
    emitUpstreamFromHook(opts?.usage, upstreamStatus, Date.now() - fetchT0, cacheStatus);
  }
  return { data, source: 'fresh', leader: true };
}

function emitUpstreamFromHook(usage: UsageHook | undefined, status: number, durationMs: number, cacheStatus: 'miss' | 'fresh' | 'stale-while-revalidate' | 'neg-sentinel'): void {
  // Emit only when caller labels the provider — avoids "unknown" pollution.
  if (!usage?.provider) return;
  // Single waitUntil() registered synchronously here — no nested
  // ctx.waitUntil() inside Axiom delivery. Static import keeps the call
  // synchronous so the runtime registers it during the request phase.
  const scope = getUsageScope();
  const ctx = usage.ctx ?? scope?.ctx;
  if (!ctx) return;
  const event = buildUpstreamEvent({
    requestId: usage.requestId ?? scope?.requestId ?? '',
    customerId: usage.customerId ?? scope?.customerId ?? null,
    route: usage.route ?? scope?.route ?? '',
    tier: usage.tier ?? scope?.tier ?? 0,
    provider: usage.provider,
    operation: usage.operation ?? 'fetch',
    host: usage.host ?? '',
    status,
    durationMs,
    requestBytes: 0,
    responseBytes: 0,
    cacheStatus,
  });
  try {
    ctx.waitUntil(sendToAxiom([event]));
  } catch {
    /* telemetry must never throw */
  }
}

export async function geoSearchByBox(...args: Parameters<typeof geoSearchByBoxStrict>): Promise<string[]> {
  try {
    return await geoSearchByBoxStrict(...args);
  } catch (error) {
    logCacheReadError(args[0], error);
    return [];
  }
}

export async function getHashFieldsBatch(...args: Parameters<typeof getHashFieldsBatchStrict>): Promise<Map<string, string>> {
  try {
    return await getHashFieldsBatchStrict(...args);
  } catch (error) {
    logCacheReadError(args[0], error);
    return new Map();
  }
}

export async function geoSearchByBoxStrict(key: string, lon: number, lat: number, widthKm: number, heightKm: number, count: number, raw = false): Promise<string[]> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Redis unavailable');
  const finalKey = raw ? key : prefixKey(key);
  const pipeline = [['GEOSEARCH', finalKey, 'FROMLONLAT', String(lon), String(lat), 'BYBOX', String(widthKm), String(heightKm), 'km', 'ASC', 'COUNT', String(count)]];
  const resp = await fetch(`${url}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'worldmonitor-server/1.0 (redis)',
    },
    body: JSON.stringify(pipeline),
    signal: AbortSignal.timeout(REDIS_PIPELINE_TIMEOUT_MS),
  });
  if (!resp.ok) throw new Error(`Redis HTTP ${resp.status}`);
  const data = (await resp.json()) as Array<{ result?: string[]; error?: string }>;
  if (data[0]?.error || !Array.isArray(data[0]?.result) || !data[0].result.every(value => typeof value === 'string')) throw new Error('Invalid GEOSEARCH result');
  return data[0].result;
}

export async function getHashFieldsBatchStrict(
  key: string,
  fields: string[],
  raw = false,
  timeoutMs?: number,
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (fields.length === 0) return result;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Redis unavailable');
  const finalKey = raw ? key : prefixKey(key);
  const pipeline = [['HMGET', finalKey, ...fields]];
  const resp = await fetch(`${url}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'worldmonitor-server/1.0 (redis)',
    },
    body: JSON.stringify(pipeline),
    signal: AbortSignal.timeout(resolvePipelineTimeoutMs(timeoutMs)),
  });
  if (!resp.ok) throw new Error(`Redis HTTP ${resp.status}`);
  const data = (await resp.json()) as Array<{ result?: (string | null)[]; error?: string }>;
  const values = data[0]?.result;
  if (data[0]?.error || !Array.isArray(values) || values.length !== fields.length || !values.every(value => value === null || typeof value === 'string')) throw new Error('Invalid HMGET result');
  for (let i = 0; i < fields.length; i++) {
    // Empty strings are legitimate Redis hash values (see #3530).
    if (values[i] != null) result.set(fields[i]!, values[i]!);
  }
  return result;
}

/**
 * Deletes a single Redis key via Upstash REST API.
 *
 * @param key - The key to delete
 * @param raw - When true, skips the environment prefix (use for global keys like entitlements)
 */
export async function deleteRedisKey(key: string, raw = false): Promise<void> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return;

  try {
    const finalKey = raw ? key : prefixKey(key);
    await fetch(`${url}/del/${encodeURIComponent(finalKey)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(REDIS_OP_TIMEOUT_MS),
    });
  } catch (err) {
    console.warn('[redis] deleteRedisKey failed:', errMsg(err));
  }
}

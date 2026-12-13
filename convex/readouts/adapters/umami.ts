import type { AdapterResult } from "../types";
import {
  AdapterFetchError,
  type DaySlice,
  type FetchLike,
  errorAdapterResult,
  fetchJsonWithPolicy,
  okAdapterResult,
  sliceUtcDays,
  toAdapterError,
} from "./index";

export const UMAMI_ORIGIN = "https://abacus.worldmonitor.app";
export const UMAMI_WEBSITE_ID = "e8800335-c853-46a8-8497-c993ed2f58bc";
const UMAMI_UA = "worldmonitor-convex/1.0 (readout-umami)";

export interface UmamiSurfaceCounts {
  dashboard: number;
  proPage: number;
}

export interface UmamiPathMetrics {
  visits: number;
  visitors: number;
  pageviews: number;
}

export interface UmamiPropertySplitSpec {
  event: string;
  propertyName: string;
}

export interface UmamiJointPropertyFilterSpec {
  /** Caller-chosen key under `totalsByJointFilter[id]` / `row.byJointFilter[id]`. */
  id: string;
  event: string;
  /** Every key/value pair must match on the same event instance (logical AND). */
  match: Record<string, string>;
}

export interface UmamiDailyEventRow {
  day: string;
  startMs: number;
  endMs: number;
  isFullDay: boolean;
  counts: Record<string, number>;
  bySurface: Record<string, UmamiSurfaceCounts>;
  byProperty?: Record<string, Record<string, Record<string, number>>>;
  byJointFilter?: Record<string, number>;
  pathMetrics?: Record<string, UmamiPathMetrics>;
}

export interface UmamiEventsSnapshot {
  windowStartMs: number;
  windowEndMs: number;
  days: UmamiDailyEventRow[];
  totals: Record<string, number>;
  totalsBySurface: Record<string, UmamiSurfaceCounts>;
  totalsByProperty?: Record<string, Record<string, Record<string, number>>>;
  totalsByJointFilter?: Record<string, number>;
  totalsByPath?: Record<string, UmamiPathMetrics>;
}

export interface FetchUmamiDailyEventsParams {
  windowStartMs: number;
  windowEndMs: number;
  eventNames: readonly string[];
  includeSurfaceSplit?: boolean;
  propertySplits?: readonly UmamiPropertySplitSpec[];
  jointPropertyFilters?: readonly UmamiJointPropertyFilterSpec[];
  exactPaths?: readonly string[];
  origin?: string;
  websiteId?: string;
  username?: string;
  password?: string;
  fetchImpl?: FetchLike;
  coordinator?: UmamiRequestCoordinator;
  budgetMs?: number;
  perRequestTimeoutMs?: number;
  now?: number;
}

interface UmamiMetricItem {
  x?: unknown;
  y?: unknown;
}

interface UmamiExpandedPathItem {
  name?: unknown;
  visits?: unknown;
  visitors?: unknown;
  pageviews?: unknown;
}

interface UmamiPropertyItem {
  value?: unknown;
  total?: unknown;
}

interface UmamiEventDataProperty {
  dataKey?: unknown;
  stringValue?: unknown;
  numberValue?: unknown;
  dateValue?: unknown;
  dataType?: unknown;
}

interface UmamiEventDataItem {
  eventId?: unknown;
  eventName?: unknown;
  eventProperties?: unknown;
}

interface UmamiEventDataPageResponse {
  data?: unknown;
  count?: unknown;
  page?: unknown;
  pageSize?: unknown;
}

function extractEventPropertyValue(prop: UmamiEventDataProperty): string | null {
  if (prop.dataType === 2) {
    if (prop.numberValue !== null && prop.numberValue !== undefined) {
      return String(prop.numberValue);
    }
    if (typeof prop.stringValue === "string") {
      return prop.stringValue.replace(/\.0000$/, "");
    }
    return null;
  }
  if (typeof prop.stringValue === "string") return prop.stringValue;
  if (prop.numberValue !== null && prop.numberValue !== undefined) return String(prop.numberValue);
  if (typeof prop.dateValue === "string") return prop.dateValue;
  return null;
}

function requireNonNegativeFinite(val: unknown, label: string): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
    throw new AdapterFetchError("unexpected_shape", `${label} non-numeric count: ${String(val)}`, false);
  }
  return val;
}

/**
 * Umami `metrics/expanded` returns `pageviews` as a numeric string (`"5002"`)
 * and `visits` / `visitors` as integers (mirroring `scripts/seo-umami-collect.mjs`).
 */
function requireNonNegativeExpandedCount(val: unknown, label: string): number {
  if (typeof val === "string" && /^\d+$/.test(val)) {
    const parsed = Number(val);
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return requireNonNegativeFinite(val, label);
}

const SLICE_CONCURRENCY = 2;
const SUBQUERY_CONCURRENCY = 2;
const EVENT_DATA_PAGE_SIZE = 2000;
const MAX_EVENT_DATA_PAGES = 15;
/**
 * Maximum concurrent HTTP requests against Umami across all specs sharing a
 * dispatch-scoped coordinator. Prevents multi-spec dispatches from fanning out
 * to 5 specs x 4 concurrent Postgres queries and saturating abacus.worldmonitor.app.
 */
export const UMAMI_SHARED_MAX_CONCURRENCY = 3;

export interface UmamiAuthSession {
  token: string;
  /** Opaque coordinator-local identifier for the authenticated credential tuple. */
  authScopeId: number;
}

export interface UmamiRequestCoordinator {
  getToken(opts: {
    origin: string;
    username: string;
    password: string;
    fetchImpl?: FetchLike;
    deadlineMs: number;
    perRequestTimeoutMs: number;
    signal?: AbortSignal;
  }): Promise<UmamiAuthSession>;
  fetchCachedJson<T>(opts: {
    url: string;
    headers: Record<string, string>;
    authScopeId?: number;
    label: string;
    fetchImpl?: FetchLike;
    deadlineMs: number;
    perRequestTimeoutMs: number;
    signal?: AbortSignal;
    /** Shared endpoint-level shape check run inside the single-flight operation. */
    validateShared?: (raw: unknown) => unknown;
    /** Caller-specific validation run per waiter so one caller's rejection never fails another. */
    validate?: (raw: unknown) => T;
  }): Promise<T>;
  runQueued<T>(opts: {
    deadlineMs: number;
    label: string;
    signal?: AbortSignal;
    fn: () => Promise<T>;
  }): Promise<T>;
}

interface SharedInFlightEntry<T> {
  promise: Promise<T>;
  abortController: AbortController;
  waiters: number;
  settled: boolean;
}

/**
 * Dispatch-scoped Umami request coordinator:
 * - Caps total concurrent Umami HTTP requests across all parallel specs (`maxConcurrency`).
 * - Shares one single-flight `/api/auth/login` bearer token per `(origin, username)`.
 * - Deduplicates identical read-only GETs (`/metrics`, `/metrics/expanded`, `/event-data/values`)
 *   via single-flight + success-only caching, with reference-counted waiter isolation so one
 *   spec aborting never cancels a shared request another spec is still awaiting.
 * - Keeps raw multi-MB `/event-data` pages uncached (via `runQueued`) to stay light on memory.
 */
export function createUmamiCoordinator(opts?: {
  maxConcurrency?: number;
  deadlineMs?: number;
}): UmamiRequestCoordinator {
  const rawMax = opts?.maxConcurrency;
  const maxConcurrency =
    typeof rawMax === "number" && Number.isFinite(rawMax)
      ? Math.max(1, Math.floor(rawMax))
      : UMAMI_SHARED_MAX_CONCURRENCY;
  const coordinatorDeadlineMs = opts?.deadlineMs;
  const clampTimeoutMs = (ms: number) => Math.min(2_147_483_647, Math.max(1, ms));

  let active = 0;
  const queue: Array<() => void> = [];

  const release = (): void => {
    const next = queue.shift();
    if (next) {
      next();
    } else {
      active = Math.max(0, active - 1);
    }
  };

  const acquire = (deadlineMs: number, label: string, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) {
      return Promise.reject(new AdapterFetchError("aborted", `${label} aborted`, false));
    }
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) {
      return Promise.reject(
        new AdapterFetchError("deadline_exceeded", `${label} exceeded time budget`, true),
      );
    }
    if (active < maxConcurrency) {
      active++;
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      let done = false;

      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };

      const removeFromQueue = () => {
        const idx = queue.indexOf(grant);
        if (idx >= 0) queue.splice(idx, 1);
      };

      const grant = () => {
        if (done) {
          release();
          return;
        }
        done = true;
        cleanup();
        resolve();
      };

      const onAbort = () => {
        if (done) return;
        done = true;
        removeFromQueue();
        cleanup();
        reject(new AdapterFetchError("aborted", `${label} aborted`, false));
      };

      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        removeFromQueue();
        cleanup();
        reject(new AdapterFetchError("deadline_exceeded", `${label} exceeded time budget`, true));
      }, clampTimeoutMs(remaining));

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      queue.push(grant);
    });
  };

  const runQueued = async <T>(callOpts: {
    deadlineMs: number;
    label: string;
    signal?: AbortSignal;
    fn: () => Promise<T>;
  }): Promise<T> => {
    await acquire(callOpts.deadlineMs, callOpts.label, callOpts.signal);
    try {
      return await callOpts.fn();
    } finally {
      release();
    }
  };

  const awaitShared = <T>(
    inFlightMap: Map<string, SharedInFlightEntry<T>>,
    key: string,
    callOpts: { deadlineMs: number; label: string; signal?: AbortSignal },
    start: (sharedSignal: AbortSignal, sharedDeadlineMs: number) => Promise<T>,
    onSuccess: (val: T) => void,
  ): Promise<T> => {
    if (callOpts.signal?.aborted) {
      return Promise.reject(new AdapterFetchError("aborted", `${callOpts.label} aborted`, false));
    }
    const remaining = callOpts.deadlineMs - Date.now();
    if (remaining <= 0) {
      return Promise.reject(
        new AdapterFetchError("deadline_exceeded", `${callOpts.label} exceeded time budget`, true),
      );
    }

    let entry = inFlightMap.get(key);
    if (!entry) {
      const abortController = new AbortController();
      const sharedDeadlineMs =
        coordinatorDeadlineMs !== undefined
          ? Math.max(callOpts.deadlineMs, coordinatorDeadlineMs)
          : callOpts.deadlineMs;
      const created: SharedInFlightEntry<T> = {
        promise: null as unknown as Promise<T>,
        abortController,
        waiters: 0,
        settled: false,
      };
      inFlightMap.set(key, created);
      created.promise = start(abortController.signal, sharedDeadlineMs).then(
        (val) => {
          const isCurrent = inFlightMap.get(key) === created;
          created.settled = true;
          if (isCurrent) {
            inFlightMap.delete(key);
            if (!abortController.signal.aborted && Date.now() < sharedDeadlineMs) {
              onSuccess(val);
            }
          }
          return val;
        },
        (err) => {
          created.settled = true;
          if (inFlightMap.get(key) === created) inFlightMap.delete(key);
          throw err;
        },
      );
      // Prevent UnhandledPromiseRejection if all waiters detach before rejection settles.
      created.promise.catch(() => {});
      entry = created;
    }

    const activeEntry = entry;
    activeEntry.waiters++;

    return new Promise<T>((resolve, reject) => {
      let settled = false;

      const detach = () => {
        clearTimeout(timer);
        callOpts.signal?.removeEventListener("abort", onAbort);
        activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
        if (activeEntry.waiters === 0 && !activeEntry.settled) {
          if (inFlightMap.get(key) === activeEntry) {
            inFlightMap.delete(key);
          }
          activeEntry.abortController.abort(
            new AdapterFetchError("aborted", `${callOpts.label} aborted`, false),
          );
        }
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        detach();
        reject(new AdapterFetchError("aborted", `${callOpts.label} aborted`, false));
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        detach();
        reject(
          new AdapterFetchError("deadline_exceeded", `${callOpts.label} exceeded time budget`, true),
        );
      }, clampTimeoutMs(remaining));

      if (callOpts.signal) {
        callOpts.signal.addEventListener("abort", onAbort, { once: true });
      }

      activeEntry.promise.then(
        (val) => {
          if (settled) return;
          settled = true;
          detach();
          if (Date.now() >= callOpts.deadlineMs) {
            reject(
              new AdapterFetchError(
                "deadline_exceeded",
                `${callOpts.label} exceeded time budget`,
                true,
              ),
            );
            return;
          }
          resolve(val);
        },
        (err) => {
          if (settled) return;
          settled = true;
          detach();
          reject(err);
        },
      );
    });
  };

  const tokenCache = new Map<string, Map<string, UmamiAuthSession>>();
  const tokenInFlight = new Map<string, Map<string, SharedInFlightEntry<UmamiAuthSession>>>();
  const authScopeIds = new Map<string, Map<string, number>>();
  const headerScopeIds = new Map<string, number>();
  const fetchScopeIds = new WeakMap<FetchLike, number>();
  let nextAuthScopeId = 1;
  let nextHeaderScopeId = 1;
  let nextFetchScopeId = 1;
  const jsonCache = new Map<string, unknown>();
  const jsonInFlight = new Map<string, SharedInFlightEntry<{ value: unknown; cacheable: boolean }>>();
  const rejectedPayloads = new WeakSet<object>();

  const getFetchScopeId = (fetchImpl?: FetchLike): number => {
    if (!fetchImpl) return 0;
    let id = fetchScopeIds.get(fetchImpl);
    if (id === undefined) {
      id = nextFetchScopeId++;
      fetchScopeIds.set(fetchImpl, id);
    }
    return id;
  };

  const getAuthScopeId = (scopeKey: string, password: string): number => {
    let byPassword = authScopeIds.get(scopeKey);
    if (!byPassword) {
      byPassword = new Map<string, number>();
      authScopeIds.set(scopeKey, byPassword);
    }
    let id = byPassword.get(password);
    if (id === undefined) {
      id = nextAuthScopeId++;
      byPassword.set(password, id);
    }
    return id;
  };

  const getHeaderScopeId = (headers: Record<string, string>): number => {
    const normalized = Object.keys(headers)
      .sort()
      .map((k) => `${k.toLowerCase()}:${headers[k] ?? ""}`)
      .join("\0");
    let id = headerScopeIds.get(normalized);
    if (id === undefined) {
      id = nextHeaderScopeId++;
      headerScopeIds.set(normalized, id);
    }
    return id;
  };

  const doLogin = async (callOpts: {
    origin: string;
    username: string;
    password: string;
    authScopeId: number;
    fetchImpl?: FetchLike;
    deadlineMs: number;
    perRequestTimeoutMs: number;
    signal?: AbortSignal;
  }): Promise<UmamiAuthSession> => {
    const login = await runQueued({
      deadlineMs: callOpts.deadlineMs,
      label: "umami login",
      signal: callOpts.signal,
      fn: () =>
        fetchJsonWithPolicy<{ token?: unknown }>({
          url: `${callOpts.origin}/api/auth/login`,
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username: callOpts.username, password: callOpts.password }),
          label: "umami login",
          fetchImpl: callOpts.fetchImpl,
          deadlineMs: callOpts.deadlineMs,
          perRequestTimeoutMs: callOpts.perRequestTimeoutMs,
          userAgent: UMAMI_UA,
          signal: callOpts.signal,
        }),
    });
    if (typeof login?.token !== "string" || !login.token) {
      throw new AdapterFetchError("invalid_token", "umami login returned no token", false);
    }
    return { token: login.token, authScopeId: callOpts.authScopeId };
  };

  return {
    getToken(callOpts) {
      if (callOpts.signal?.aborted) {
        return Promise.reject(new AdapterFetchError("aborted", "umami login aborted", false));
      }
      if (callOpts.deadlineMs - Date.now() <= 0) {
        return Promise.reject(
          new AdapterFetchError("deadline_exceeded", "umami login exceeded time budget", true),
        );
      }
      const fetchScopeId = getFetchScopeId(callOpts.fetchImpl);
      const scopeKey = `${fetchScopeId}\0${callOpts.origin}\0${callOpts.username}`;
      const authScopeId = getAuthScopeId(scopeKey, callOpts.password);
      const cached = tokenCache.get(scopeKey)?.get(callOpts.password);
      if (cached !== undefined) {
        return Promise.resolve(cached);
      }
      let scopeInFlight = tokenInFlight.get(scopeKey);
      if (!scopeInFlight) {
        scopeInFlight = new Map<string, SharedInFlightEntry<UmamiAuthSession>>();
        tokenInFlight.set(scopeKey, scopeInFlight);
      }
      return awaitShared(
        scopeInFlight,
        callOpts.password,
        { deadlineMs: callOpts.deadlineMs, label: "umami login", signal: callOpts.signal },
        (sharedSignal, sharedDeadlineMs) =>
          doLogin({
            ...callOpts,
            authScopeId,
            deadlineMs: sharedDeadlineMs,
            signal: sharedSignal,
          }),
        (session) => {
          let scopeCache = tokenCache.get(scopeKey);
          if (!scopeCache) {
            scopeCache = new Map<string, UmamiAuthSession>();
            tokenCache.set(scopeKey, scopeCache);
          }
          scopeCache.set(callOpts.password, session);
        },
      );
    },

    fetchCachedJson<T>(callOpts: {
      url: string;
      headers: Record<string, string>;
      authScopeId?: number;
      label: string;
      fetchImpl?: FetchLike;
      deadlineMs: number;
      perRequestTimeoutMs: number;
      signal?: AbortSignal;
      validateShared?: (raw: unknown) => unknown;
      validate?: (raw: unknown) => T;
    }): Promise<T> {
      if (callOpts.signal?.aborted) {
        return Promise.reject(new AdapterFetchError("aborted", `${callOpts.label} aborted`, false));
      }
      if (callOpts.deadlineMs - Date.now() <= 0) {
        return Promise.reject(
          new AdapterFetchError("deadline_exceeded", `${callOpts.label} exceeded time budget`, true),
        );
      }
      // Include opaque transport, credential, and header scope IDs so separate
      // logins, headers, or injected fetchImpls never share cached responses and
      // no secrets enter cache keys.
      const fetchScopeId = getFetchScopeId(callOpts.fetchImpl);
      const scopedKey = `${fetchScopeId}\0${callOpts.authScopeId ?? 0}\0${getHeaderScopeId(callOpts.headers)}\0${callOpts.url}`;
      const markRejected = (val: unknown) => {
        if (val !== null && typeof val === "object") {
          rejectedPayloads.add(val);
        }
        if (jsonCache.get(scopedKey) === val) {
          jsonCache.delete(scopedKey);
        }
      };

      if (jsonCache.has(scopedKey)) {
        const cached = jsonCache.get(scopedKey);
        if (callOpts.validate) {
          try {
            return Promise.resolve(callOpts.validate(cached));
          } catch (err) {
            markRejected(cached);
            return Promise.reject(err);
          }
        }
        return Promise.resolve(cached as T);
      }

      return awaitShared(
        jsonInFlight,
        scopedKey,
        { deadlineMs: callOpts.deadlineMs, label: callOpts.label, signal: callOpts.signal },
        (sharedSignal, sharedDeadlineMs) =>
          runQueued({
            deadlineMs: sharedDeadlineMs,
            label: callOpts.label,
            signal: sharedSignal,
            fn: async () => {
              const raw = await fetchJsonWithPolicy<unknown>({
                url: callOpts.url,
                headers: callOpts.headers,
                label: callOpts.label,
                fetchImpl: callOpts.fetchImpl,
                deadlineMs: sharedDeadlineMs,
                perRequestTimeoutMs: callOpts.perRequestTimeoutMs,
                userAgent: UMAMI_UA,
                signal: sharedSignal,
              });
              const value = callOpts.validateShared ? callOpts.validateShared(raw) : raw;
              return { value, cacheable: false };
            },
          }),
        (settled) => {
          settled.cacheable = true;
        },
      ).then((settled) => {
        const raw = settled.value;
        let validated: T;
        if (callOpts.validate) {
          try {
            validated = callOpts.validate(raw);
          } catch (err) {
            markRejected(raw);
            throw err;
          }
        } else {
          validated = raw as T;
        }
        const isRejected = raw !== null && typeof raw === "object" && rejectedPayloads.has(raw);
        if (settled.cacheable && !isRejected) {
          jsonCache.set(scopedKey, raw);
        }
        return validated;
      });
    },

    runQueued,
  };
}

interface CompiledJointFilterGroup {
  wantedKeys: Set<string>;
  filters: Array<{ id: string; entries: Array<[string, string]> }>;
}

function buildJointFilterGroups(
  jointPropertyFilters: readonly UmamiJointPropertyFilterSpec[],
): {
  totalsByJointFilter: Record<string, number>;
  jointFiltersByEvent: Map<string, CompiledJointFilterGroup>;
} {
  const totalsByJointFilter: Record<string, number> = {};
  const seenIds = new Set<string>();
  const jointFiltersByEvent = new Map<string, CompiledJointFilterGroup>();

  for (const filter of jointPropertyFilters) {
    if (!filter.id || seenIds.has(filter.id)) {
      throw new AdapterFetchError(
        "invalid_filter",
        `umami jointPropertyFilters invalid or duplicate id: "${filter.id}"`,
        false,
      );
    }
    const entries = Object.entries(filter.match);
    if (!filter.event || entries.length === 0) {
      throw new AdapterFetchError(
        "invalid_filter",
        `umami jointPropertyFilters "${filter.id}" must specify event and non-empty match`,
        false,
      );
    }
    seenIds.add(filter.id);
    totalsByJointFilter[filter.id] = 0;
    let group = jointFiltersByEvent.get(filter.event);
    if (!group) {
      group = { wantedKeys: new Set<string>(), filters: [] };
      jointFiltersByEvent.set(filter.event, group);
    }
    for (const [key] of entries) {
      group.wantedKeys.add(key);
    }
    group.filters.push({ id: filter.id, entries });
  }

  return { totalsByJointFilter, jointFiltersByEvent };
}

async function fetchSliceJointFilterCounts(opts: {
  origin: string;
  websiteId: string;
  authHeaders: Record<string, string>;
  day: string;
  startAt: number;
  endAt: number;
  eventName: string;
  group: CompiledJointFilterGroup;
  byJointFilter: Record<string, number>;
  fetchImpl?: FetchLike;
  coordinator?: UmamiRequestCoordinator;
  deadlineMs: number;
  perRequestTimeoutMs: number;
  signal: AbortSignal;
}): Promise<{ truncated: boolean; note?: string }> {
  const seenEventIds = new Set<string>();
  const props = new Map<string, string>();
  let page = 1;
  let rowsRead = 0;

  while (!opts.signal.aborted && page <= MAX_EVENT_DATA_PAGES) {
    const eventDataUrl =
      `${opts.origin}/api/websites/${encodeURIComponent(opts.websiteId)}/event-data` +
      `?startAt=${opts.startAt}&endAt=${opts.endAt}&event=${encodeURIComponent(opts.eventName)}` +
      `&page=${page}&pageSize=${EVENT_DATA_PAGE_SIZE}`;
    const label = `umami event-data (${opts.day} ${opts.eventName} page=${page})`;
    const fetchPage = () =>
      fetchJsonWithPolicy<unknown>({
        url: eventDataUrl,
        headers: opts.authHeaders,
        label,
        fetchImpl: opts.fetchImpl,
        deadlineMs: opts.deadlineMs,
        perRequestTimeoutMs: opts.perRequestTimeoutMs,
        userAgent: UMAMI_UA,
        signal: opts.signal,
      });
    const body = opts.coordinator
      ? await opts.coordinator.runQueued({
          deadlineMs: opts.deadlineMs,
          label,
          signal: opts.signal,
          fn: fetchPage,
        })
      : await fetchPage();
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new AdapterFetchError(
        "unexpected_shape",
        `umami event-data (${opts.day} ${opts.eventName}) not an object`,
        false,
      );
    }
    const record = body as UmamiEventDataPageResponse;
    if (!Array.isArray(record.data)) {
      throw new AdapterFetchError(
        "unexpected_shape",
        `umami event-data (${opts.day} ${opts.eventName}) missing data array`,
        false,
      );
    }
    const reportedCount = requireNonNegativeExpandedCount(
      record.count,
      `umami event-data (${opts.day} ${opts.eventName}) count`,
    );
    if (record.page !== undefined && record.page !== null) {
      const returnedPage = requireNonNegativeExpandedCount(
        record.page,
        `umami event-data (${opts.day} ${opts.eventName}) page`,
      );
      if (returnedPage !== page) {
        return {
          truncated: true,
          note: `umami event-data (${opts.day} ${opts.eventName}) returned page=${returnedPage} when requesting page=${page}`,
        };
      }
    }
    if (reportedCount === 0) {
      if (record.data.length === 0) {
        return { truncated: false };
      }
      return {
        truncated: true,
        note: `umami event-data (${opts.day} ${opts.eventName}) returned ${record.data.length} rows with count=0`,
      };
    }
    if (record.data.length === 0) {
      return {
        truncated: true,
        note: `umami event-data (${opts.day} ${opts.eventName}) returned empty page ${page} before count=${reportedCount}`,
      };
    }

    let newEventsOnPage = 0;
    for (const item of record.data as UmamiEventDataItem[]) {
      if (
        !item ||
        typeof item !== "object" ||
        typeof item.eventId !== "string" ||
        !Array.isArray(item.eventProperties)
      ) {
        throw new AdapterFetchError(
          "unexpected_shape",
          `umami event-data (${opts.day} ${opts.eventName}) malformed event item`,
          false,
        );
      }
      if (typeof item.eventName === "string" && item.eventName !== opts.eventName) continue;
      if (seenEventIds.has(item.eventId)) continue;
      seenEventIds.add(item.eventId);
      newEventsOnPage++;
      props.clear();
      for (const prop of item.eventProperties as UmamiEventDataProperty[]) {
        if (!prop || typeof prop !== "object" || typeof prop.dataKey !== "string") {
          throw new AdapterFetchError(
            "unexpected_shape",
            `umami event-data (${opts.day} ${opts.eventName}) malformed eventProperty`,
            false,
          );
        }
        if (!opts.group.wantedKeys.has(prop.dataKey)) continue;
        const val = extractEventPropertyValue(prop);
        if (val !== null) props.set(prop.dataKey, val);
      }
      for (const filter of opts.group.filters) {
        if (filter.entries.every(([k, expected]) => props.get(k) === expected)) {
          opts.byJointFilter[filter.id] = (opts.byJointFilter[filter.id] ?? 0) + 1;
        }
      }
    }

    if (newEventsOnPage === 0) {
      return {
        truncated: true,
        note: `umami event-data (${opts.day} ${opts.eventName}) page ${page} yielded 0 new events before count=${reportedCount}`,
      };
    }
    rowsRead += record.data.length;
    if (seenEventIds.size >= reportedCount) {
      return { truncated: false };
    }
    if (rowsRead >= reportedCount) {
      return {
        truncated: true,
        note: `umami event-data (${opts.day} ${opts.eventName}) saw ${seenEventIds.size} unique events across ${rowsRead} rows before count=${reportedCount} (page overlap or filtered rows)`,
      };
    }
    if (page >= MAX_EVENT_DATA_PAGES) {
      return {
        truncated: true,
        note: `umami event-data (${opts.day} ${opts.eventName}) hit ${MAX_EVENT_DATA_PAGES}-page cap (seen=${seenEventIds.size}, read=${rowsRead}, total=${reportedCount})`,
      };
    }
    page++;
  }

  return { truncated: false };
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  abortController: AbortController,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (abortController.signal.aborted) {
    throw abortController.signal.reason ?? new AdapterFetchError("aborted", "umami batch aborted", false);
  }
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);

  return new Promise<R[]>((resolve, reject) => {
    let settled = false;
    let activeWorkers = workerCount;

    const fail = (err: unknown) => {
      if (!abortController.signal.aborted) {
        abortController.abort(err);
      }
      if (!settled) {
        settled = true;
        reject(abortController.signal.reason ?? err);
      }
    };

    const runWorker = async () => {
      try {
        while (!abortController.signal.aborted) {
          const idx = nextIdx++;
          if (idx >= items.length) break;
          const value = await fn(items[idx]!, idx);
          if (abortController.signal.aborted) break;
          results[idx] = value;
        }
      } catch (err) {
        fail(err);
      } finally {
        activeWorkers--;
        if (activeWorkers === 0 && !settled) {
          if (abortController.signal.aborted) {
            settled = true;
            reject(
              abortController.signal.reason ??
                new AdapterFetchError("aborted", "umami batch aborted", false),
            );
          } else {
            settled = true;
            resolve(results);
          }
        }
      }
    };

    for (let w = 0; w < workerCount; w++) {
      void runWorker();
    }
  });
}

/**
 * Fetches Umami event counts (and optional `surface`, custom property splits,
 * joint multi-property filters via paginated `/event-data`, and exact path
 * metrics) one UTC day at a time, running day slices and per-day secondary
 * reads with small bounded concurrency so multi-day interactive MCP queries
 * stay well inside Edge/Convex time budgets without overloading Umami Postgres.
 * Umami's `endAt` is inclusive, so every slice requests
 * `endAt = slice.endMs - 1` to avoid double-counting boundary ms.
 * Fails all-or-nothing on any slice error so partial numbers never leak.
 */
export async function fetchUmamiDailyEvents(
  params: FetchUmamiDailyEventsParams,
): Promise<AdapterResult<UmamiEventsSnapshot>> {
  const now = params.now ?? Date.now();
  const username = params.username ?? process.env.UMAMI_API_USERNAME;
  const password = params.password ?? process.env.UMAMI_API_PASSWORD;
  if (!username || !password) {
    return errorAdapterResult("umami", {
      code: "missing_credentials",
      message: "umami credentials missing (UMAMI_API_USERNAME / UMAMI_API_PASSWORD)",
      retryable: false,
    });
  }

  const origin = (params.origin ?? UMAMI_ORIGIN).replace(/\/+$/, "");
  const websiteId = params.websiteId ?? UMAMI_WEBSITE_ID;
  const slices: DaySlice[] = sliceUtcDays(params.windowStartMs, params.windowEndMs);
  const deadlineMs = Date.now() + (params.budgetMs ?? 180_000);
  const perReqTimeoutMs = params.perRequestTimeoutMs ?? 30_000;
  const wantedSet = new Set(params.eventNames);

  const coordinator = params.coordinator;

  try {
    let token: string;
    let authScopeId: number | undefined;
    if (coordinator) {
      const session = await coordinator.getToken({
        origin,
        username,
        password,
        fetchImpl: params.fetchImpl,
        deadlineMs,
        perRequestTimeoutMs: perReqTimeoutMs,
      });
      token = session.token;
      authScopeId = session.authScopeId;
    } else {
      const login = await fetchJsonWithPolicy<{ token?: unknown }>({
        url: `${origin}/api/auth/login`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
        label: "umami login",
        fetchImpl: params.fetchImpl,
        deadlineMs,
        perRequestTimeoutMs: perReqTimeoutMs,
        userAgent: UMAMI_UA,
      });
      if (typeof login?.token !== "string" || !login.token) {
        throw new AdapterFetchError("invalid_token", "umami login returned no token", false);
      }
      token = login.token;
    }
    const authHeaders = { Authorization: `Bearer ${token}` };

    const fetchCachedGet = async <T>(
      url: string,
      label: string,
      signal: AbortSignal,
      validate: (raw: unknown) => T,
    ): Promise<T> => {
      if (coordinator) {
        return coordinator.fetchCachedJson<T>({
          url,
          headers: authHeaders,
          authScopeId,
          label,
          fetchImpl: params.fetchImpl,
          deadlineMs,
          perRequestTimeoutMs: perReqTimeoutMs,
          signal,
          validateShared: (raw) => {
            if (!Array.isArray(raw)) {
              throw new AdapterFetchError("unexpected_shape", `${label} not an array`, false);
            }
            return raw;
          },
          validate,
        });
      }
      const raw = await fetchJsonWithPolicy<unknown>({
        url,
        headers: authHeaders,
        label,
        fetchImpl: params.fetchImpl,
        deadlineMs,
        perRequestTimeoutMs: perReqTimeoutMs,
        userAgent: UMAMI_UA,
        signal,
      });
      return validate(raw);
    };

    const days: UmamiDailyEventRow[] = [];
    const totals: Record<string, number> = Object.fromEntries(params.eventNames.map((e) => [e, 0]));
    const totalsBySurface: Record<string, UmamiSurfaceCounts> = Object.fromEntries(
      params.eventNames.map((e) => [e, { dashboard: 0, proPage: 0 }]),
    );
    const propertySplits = params.propertySplits ?? [];
    const jointPropertyFilters = params.jointPropertyFilters ?? [];
    const exactPaths = params.exactPaths ?? [];
    const wantedPathSet = new Set(exactPaths);
    const totalsByProperty: Record<string, Record<string, Record<string, number>>> = {};
    for (const split of propertySplits) {
      totalsByProperty[split.event] ??= {};
      totalsByProperty[split.event]![split.propertyName] ??= {};
    }
    const { totalsByJointFilter, jointFiltersByEvent } = buildJointFilterGroups(jointPropertyFilters);
    const totalsByPath: Record<string, UmamiPathMetrics> = Object.fromEntries(
      exactPaths.map((p) => [p, { visits: 0, visitors: 0, pageviews: 0 }]),
    );
    let paginationTruncated = false;
    const truncationNotes: string[] = [];
    const PATH_PAGE_LIMIT = 500;
    const MAX_PATH_PAGES = 10;

    const batchAbort = new AbortController();
    const sliceResults = await runWithConcurrency(slices, SLICE_CONCURRENCY, batchAbort, async (slice) => {
      const startAt = slice.startMs;
      const endAt = Math.max(slice.startMs, slice.endMs - 1);
      const metricsUrl =
        `${origin}/api/websites/${encodeURIComponent(websiteId)}/metrics` +
        `?type=event&startAt=${startAt}&endAt=${endAt}&limit=500`;
      const rows = await fetchCachedGet(
        metricsUrl,
        `umami metrics (${slice.day})`,
        batchAbort.signal,
        (raw): UmamiMetricItem[] => {
          if (!Array.isArray(raw)) {
            throw new AdapterFetchError("unexpected_shape", `umami metrics (${slice.day}) not an array`, false);
          }
          for (const item of raw as UmamiMetricItem[]) {
            if (typeof item?.x === "string" && wantedSet.has(item.x)) {
              requireNonNegativeFinite(item.y, `umami metrics (${slice.day}) ${item.x}`);
            }
          }
          return raw as UmamiMetricItem[];
        },
      );

      const counts: Record<string, number> = Object.fromEntries(params.eventNames.map((e) => [e, 0]));
      for (const item of rows) {
        if (typeof item?.x === "string" && wantedSet.has(item.x)) {
          const y = requireNonNegativeFinite(item.y, `umami metrics (${slice.day}) ${item.x}`);
          counts[item.x] = (counts[item.x] ?? 0) + y;
        }
      }

      const bySurface: Record<string, UmamiSurfaceCounts> = Object.fromEntries(
        params.eventNames.map((e) => [e, { dashboard: 0, proPage: 0 }]),
      );
      const byProperty: Record<string, Record<string, Record<string, number>>> = {};
      for (const split of propertySplits) {
        byProperty[split.event] ??= {};
        byProperty[split.event]![split.propertyName] ??= {};
      }
      const byJointFilter: Record<string, number> = Object.fromEntries(
        jointPropertyFilters.map((f) => [f.id, 0]),
      );
      const pathMetrics: Record<string, UmamiPathMetrics> = Object.fromEntries(
        exactPaths.map((p) => [p, { visits: 0, visitors: 0, pageviews: 0 }]),
      );

      let sliceTruncated = false;
      const sliceTruncationNotes: string[] = [];

      const subTasks: Array<() => Promise<void>> = [];

      // Schedule multi-page /event-data scans first so they start immediately
      // under SUBQUERY_CONCURRENCY instead of queuing behind single-RTT splits.
      for (const [eventName, group] of jointFiltersByEvent) {
        if (wantedSet.has(eventName) && (counts[eventName] ?? 0) <= 0) continue;
        subTasks.push(async () => {
          const outcome = await fetchSliceJointFilterCounts({
            origin,
            websiteId,
            authHeaders,
            day: slice.day,
            startAt,
            endAt,
            eventName,
            group,
            byJointFilter,
            fetchImpl: params.fetchImpl,
            coordinator,
            deadlineMs,
            perRequestTimeoutMs: perReqTimeoutMs,
            signal: batchAbort.signal,
          });
          if (outcome.truncated) {
            sliceTruncated = true;
            if (outcome.note) sliceTruncationNotes.push(outcome.note);
          }
        });
      }

      if (params.includeSurfaceSplit) {
        for (const eventName of params.eventNames) {
          if ((counts[eventName] ?? 0) <= 0) continue;
          subTasks.push(async () => {
            const surfUrl =
              `${origin}/api/websites/${encodeURIComponent(websiteId)}/event-data/values` +
              `?startAt=${startAt}&endAt=${endAt}&event=${encodeURIComponent(eventName)}&propertyName=surface`;
            const surfRows = await fetchCachedGet(
              surfUrl,
              `umami surface (${slice.day} ${eventName})`,
              batchAbort.signal,
              (raw): UmamiPropertyItem[] => {
                if (!Array.isArray(raw)) {
                  throw new AdapterFetchError(
                    "unexpected_shape",
                    `umami surface (${slice.day} ${eventName}) not an array`,
                    false,
                  );
                }
                for (const entry of raw as UmamiPropertyItem[]) {
                  requireNonNegativeFinite(entry?.total, `umami surface (${slice.day} ${eventName})`);
                }
                return raw as UmamiPropertyItem[];
              },
            );
            for (const entry of surfRows) {
              const total = requireNonNegativeFinite(
                entry?.total,
                `umami surface (${slice.day} ${eventName})`,
              );
              if (entry?.value === "dashboard") {
                bySurface[eventName]!.dashboard += total;
              } else if (entry?.value === "pro-page") {
                bySurface[eventName]!.proPage += total;
              }
            }
          });
        }
      }

      for (const split of propertySplits) {
        if ((counts[split.event] ?? 0) <= 0) continue;
        subTasks.push(async () => {
          const propUrl =
            `${origin}/api/websites/${encodeURIComponent(websiteId)}/event-data/values` +
            `?startAt=${startAt}&endAt=${endAt}&event=${encodeURIComponent(split.event)}` +
            `&propertyName=${encodeURIComponent(split.propertyName)}`;
          const propRows = await fetchCachedGet(
            propUrl,
            `umami prop (${slice.day} ${split.event}.${split.propertyName})`,
            batchAbort.signal,
            (raw): UmamiPropertyItem[] => {
              if (!Array.isArray(raw)) {
                throw new AdapterFetchError(
                  "unexpected_shape",
                  `umami prop (${slice.day} ${split.event}.${split.propertyName}) not an array`,
                  false,
                );
              }
              for (const entry of raw as UmamiPropertyItem[]) {
                if (entry?.value === undefined || entry?.value === null) continue;
                const valType = typeof entry.value;
                if (valType !== "string" && valType !== "number" && valType !== "boolean") {
                  throw new AdapterFetchError(
                    "unexpected_shape",
                    `umami prop (${slice.day} ${split.event}.${split.propertyName}) non-scalar property value`,
                    false,
                  );
                }
                requireNonNegativeFinite(
                  entry.total,
                  `umami prop (${slice.day} ${split.event}.${split.propertyName})`,
                );
              }
              return raw as UmamiPropertyItem[];
            },
          );
          const dayBucket = byProperty[split.event]![split.propertyName]!;
          for (const entry of propRows) {
            if (entry?.value === undefined || entry?.value === null) continue;
            const total = requireNonNegativeFinite(
              entry.total,
              `umami prop (${slice.day} ${split.event}.${split.propertyName})`,
            );
            const key = String(entry.value);
            dayBucket[key] = (dayBucket[key] ?? 0) + total;
          }
        });
      }

      if (exactPaths.length > 0) {
        subTasks.push(async () => {
          const foundPaths = new Set<string>();
          let page = 0;
          let lastPageFull = false;
          while (!batchAbort.signal.aborted && page < MAX_PATH_PAGES && foundPaths.size < wantedPathSet.size) {
            const offset = page * PATH_PAGE_LIMIT;
            const offsetParam = offset > 0 ? `&offset=${offset}` : "";
            const pathUrl =
              `${origin}/api/websites/${encodeURIComponent(websiteId)}/metrics/expanded` +
              `?type=path&startAt=${startAt}&endAt=${endAt}&limit=${PATH_PAGE_LIMIT}${offsetParam}`;
            const pathRows = await fetchCachedGet(
              pathUrl,
              `umami path (${slice.day}${offset > 0 ? ` offset=${offset}` : ""})`,
              batchAbort.signal,
              (raw): UmamiExpandedPathItem[] => {
                if (!Array.isArray(raw)) {
                  throw new AdapterFetchError(
                    "unexpected_shape",
                    `umami path (${slice.day}) not an array`,
                    false,
                  );
                }
                for (const row of raw as UmamiExpandedPathItem[]) {
                  if (typeof row?.name !== "string" || !wantedPathSet.has(row.name)) continue;
                  requireNonNegativeExpandedCount(row.visits, `umami path (${slice.day} ${row.name}) visits`);
                  requireNonNegativeExpandedCount(row.visitors, `umami path (${slice.day} ${row.name}) visitors`);
                  requireNonNegativeExpandedCount(row.pageviews, `umami path (${slice.day} ${row.name}) pageviews`);
                }
                return raw as UmamiExpandedPathItem[];
              },
            );
            for (const row of pathRows) {
              if (typeof row?.name !== "string" || !wantedPathSet.has(row.name)) continue;
              foundPaths.add(row.name);
              const visits = requireNonNegativeExpandedCount(row.visits, `umami path (${slice.day} ${row.name}) visits`);
              const visitors = requireNonNegativeExpandedCount(row.visitors, `umami path (${slice.day} ${row.name}) visitors`);
              const pageviews = requireNonNegativeExpandedCount(row.pageviews, `umami path (${slice.day} ${row.name}) pageviews`);
              const dayEntry = pathMetrics[row.name]!;
              dayEntry.visits += visits;
              dayEntry.visitors += visitors;
              dayEntry.pageviews += pageviews;
            }
            lastPageFull = pathRows.length >= PATH_PAGE_LIMIT;
            if (!lastPageFull) break;
            page++;
          }
          if (lastPageFull && foundPaths.size < wantedPathSet.size) {
            sliceTruncated = true;
            const missing = exactPaths.filter((p) => !foundPaths.has(p)).join(", ");
            sliceTruncationNotes.push(
              `umami path (${slice.day}) hit ${MAX_PATH_PAGES * PATH_PAGE_LIMIT}-row cap without finding: ${missing}`,
            );
          }
        });
      }

      await runWithConcurrency(subTasks, SUBQUERY_CONCURRENCY, batchAbort, (task) => task());

      return {
        row: {
          day: slice.day,
          startMs: slice.startMs,
          endMs: slice.endMs,
          isFullDay: slice.isFullDay,
          counts,
          bySurface,
          ...(propertySplits.length > 0 ? { byProperty } : {}),
          ...(jointPropertyFilters.length > 0 ? { byJointFilter } : {}),
          ...(exactPaths.length > 0 ? { pathMetrics } : {}),
        },
        sliceTruncated,
        sliceTruncationNotes,
      };
    });

    for (const { row, sliceTruncated, sliceTruncationNotes } of sliceResults) {
      days.push(row);
      for (const eventName of params.eventNames) {
        totals[eventName] = (totals[eventName] ?? 0) + (row.counts[eventName] ?? 0);
        totalsBySurface[eventName]!.dashboard += row.bySurface[eventName]?.dashboard ?? 0;
        totalsBySurface[eventName]!.proPage += row.bySurface[eventName]?.proPage ?? 0;
      }
      if (row.byProperty) {
        for (const split of propertySplits) {
          const dayBucket = row.byProperty[split.event]?.[split.propertyName] ?? {};
          const totalBucket = totalsByProperty[split.event]![split.propertyName]!;
          for (const [k, v] of Object.entries(dayBucket)) {
            totalBucket[k] = (totalBucket[k] ?? 0) + v;
          }
        }
      }
      if (row.byJointFilter) {
        for (const filter of jointPropertyFilters) {
          totalsByJointFilter[filter.id] =
            (totalsByJointFilter[filter.id] ?? 0) + (row.byJointFilter[filter.id] ?? 0);
        }
      }
      if (row.pathMetrics) {
        for (const p of exactPaths) {
          const dayEntry = row.pathMetrics[p];
          if (!dayEntry) continue;
          const totalEntry = totalsByPath[p]!;
          totalEntry.visits += dayEntry.visits;
          totalEntry.visitors += dayEntry.visitors;
          totalEntry.pageviews += dayEntry.pageviews;
        }
      }
      if (sliceTruncated) {
        paginationTruncated = true;
        truncationNotes.push(...sliceTruncationNotes);
      }
    }

    return okAdapterResult(
      "umami",
      {
        windowStartMs: params.windowStartMs,
        windowEndMs: params.windowEndMs,
        days,
        totals,
        totalsBySurface,
        ...(propertySplits.length > 0 ? { totalsByProperty } : {}),
        ...(jointPropertyFilters.length > 0 ? { totalsByJointFilter } : {}),
        ...(exactPaths.length > 0 ? { totalsByPath } : {}),
      },
      {
        complete: !paginationTruncated,
        partial: paginationTruncated,
        truncated: paginationTruncated,
        slicesRead: slices.length,
        slicesTotal: slices.length,
        ...(truncationNotes.length > 0 ? { notes: truncationNotes } : {}),
      },
      { asOfMs: now, ageMs: 0, stale: false },
    );
  } catch (err) {
    return errorAdapterResult("umami", toAdapterError(err, "umami"), {
      slicesTotal: slices.length,
    });
  }
}

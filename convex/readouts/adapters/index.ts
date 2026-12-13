import type { AdapterCoverage, AdapterError, AdapterFreshness, AdapterKind, AdapterResult } from "../types";

export const DEFAULT_USER_AGENT = "worldmonitor-convex/1.0 (readout-adapters)";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class AdapterFetchError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable: boolean, status?: number) {
    super(message);
    this.name = "AdapterFetchError";
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

export interface DaySlice {
  day: string;
  startMs: number;
  endMs: number;
  isFullDay: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Splits [windowStartMs, windowEndMs) along UTC midnight boundaries.
 * First and last slices may be partial; isFullDay is true iff slice === 24h.
 */
export function sliceUtcDays(windowStartMs: number, windowEndMs: number): DaySlice[] {
  if (windowEndMs <= windowStartMs) return [];
  const slices: DaySlice[] = [];
  let cursor = windowStartMs;
  while (cursor < windowEndMs) {
    const day = new Date(cursor).toISOString().slice(0, 10);
    const nextMidnight = Date.parse(`${day}T00:00:00Z`) + DAY_MS;
    const endMs = Math.min(nextMidnight, windowEndMs);
    slices.push({
      day,
      startMs: cursor,
      endMs,
      isFullDay: endMs - cursor === DAY_MS,
    });
    cursor = endMs;
  }
  return slices;
}

/**
 * Strips invisible Unicode format characters (bidi overrides, zero-width joins)
 * and control/line-separator characters from untrusted RSS/external text before
 * storing or rendering in HTML/plain text.
 */
export function normalizeFeedText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .normalize("NFKC")
    .replace(/\p{Cf}+/gu, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F\u0080-\u009F\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function okAdapterResult<T>(
  source: AdapterKind,
  value: T,
  coverage: Partial<AdapterCoverage> = {},
  freshness: Partial<AdapterFreshness> = {},
): AdapterResult<T> {
  return {
    source,
    value,
    coverage: {
      complete: coverage.complete ?? true,
      partial: coverage.partial ?? false,
      truncated: coverage.truncated ?? false,
      slicesRead: coverage.slicesRead,
      slicesTotal: coverage.slicesTotal,
      malformedRows: coverage.malformedRows,
      notes: coverage.notes ?? [],
    },
    freshness: {
      asOfMs: freshness.asOfMs ?? Date.now(),
      ageMs: freshness.ageMs ?? 0,
      stale: freshness.stale ?? false,
    },
    error: null,
  };
}

export function errorAdapterResult<T>(
  source: AdapterKind,
  error: AdapterError,
  coverage: Partial<AdapterCoverage> = {},
): AdapterResult<T> {
  return {
    source,
    value: null,
    coverage: {
      complete: false,
      partial: false,
      truncated: false,
      slicesRead: coverage.slicesRead,
      slicesTotal: coverage.slicesTotal,
      malformedRows: coverage.malformedRows,
      notes: coverage.notes ?? [],
    },
    freshness: {
      asOfMs: null,
      ageMs: null,
      stale: true,
    },
    error,
  };
}

export function toAdapterError(err: unknown, fallbackPrefix: string): AdapterError {
  if (err instanceof AdapterFetchError) {
    return {
      code: err.code,
      status: err.status,
      message: err.message,
      retryable: err.retryable,
    };
  }
  const name = err instanceof Error ? err.name : "Error";
  const msg = err instanceof Error ? err.message : String(err);
  return {
    code: name === "TimeoutError" || name === "AbortError" ? "timeout" : "unexpected_error",
    message: `${fallbackPrefix}: ${msg}`,
    retryable: name === "TimeoutError" || name === "AbortError",
  };
}

export interface FetchJsonOptions {
  url: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  label: string;
  fetchImpl?: FetchLike;
  deadlineMs: number;
  perRequestTimeoutMs?: number;
  maxRetries?: number;
  userAgent?: string;
  signal?: AbortSignal;
}

const ERROR_BODY_CANCEL_TIMEOUT_MS = 1_000;

async function cancelErrorBodyBounded(res: Response, deadlineMs: number): Promise<void> {
  const cancel = res.body?.cancel?.bind(res.body);
  if (!cancel) return;
  const budget = Math.min(ERROR_BODY_CANCEL_TIMEOUT_MS, Math.max(10, deadlineMs - Date.now()));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const cancelPromise = Promise.resolve()
      .then(() => cancel())
      .catch(() => {});
    await Promise.race([
      cancelPromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, budget);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Fetches JSON under a shared deadline budget:
 * - Retries up to `maxRetries` (default 1) on network errors, timeouts,
 *   HTTP >= 500, and mid-body read failures.
 * - NEVER retries HTTP 4xx (checked before reading body so tokens/secrets in
 *   error responses are never read or leaked).
 * - NEVER retries JSON parse errors or caller-initiated aborts.
 */
export async function fetchJsonWithPolicy<T = unknown>(opts: FetchJsonOptions): Promise<T> {
  const fetchImpl = opts.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  const maxRetries = opts.maxRetries ?? 1;
  const perReqTimeout = opts.perRequestTimeoutMs ?? 30_000;
  const userAgent = opts.userAgent ?? DEFAULT_USER_AGENT;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (opts.signal?.aborted) {
      throw new AdapterFetchError("aborted", `${opts.label} aborted`, false);
    }
    const remaining = opts.deadlineMs - Date.now();
    if (remaining <= 0) {
      throw new AdapterFetchError("deadline_exceeded", `${opts.label} exceeded time budget`, true);
    }
    const timeoutMs = Math.max(50, Math.min(perReqTimeout, remaining));
    let requestSignal: AbortSignal;
    let cleanupSignal: (() => void) | undefined;
    if (opts.signal) {
      if (typeof AbortSignal.any === "function") {
        requestSignal = AbortSignal.any([AbortSignal.timeout(timeoutMs), opts.signal]);
      } else {
        const ctrl = new AbortController();
        const onAbort = () => ctrl.abort(opts.signal?.reason);
        const timer = setTimeout(() => ctrl.abort(new DOMException("Timeout", "TimeoutError")), timeoutMs);
        opts.signal.addEventListener("abort", onAbort, { once: true });
        cleanupSignal = () => {
          clearTimeout(timer);
          opts.signal?.removeEventListener("abort", onAbort);
        };
        requestSignal = ctrl.signal;
      }
    } else {
      requestSignal = AbortSignal.timeout(timeoutMs);
    }

    try {
      let res: Response;
      try {
        res = await fetchImpl(opts.url, {
          method: opts.method ?? "GET",
          headers: {
            "User-Agent": userAgent,
            ...(opts.headers ?? {}),
          },
          body: opts.body,
          signal: requestSignal,
        });
      } catch (err) {
        if (opts.signal?.aborted) {
          throw new AdapterFetchError("aborted", `${opts.label} aborted`, false);
        }
        const errName = err instanceof Error ? err.name : "Error";
        const isTimeout = errName === "TimeoutError" || errName === "AbortError";
        if (attempt < maxRetries && opts.deadlineMs - Date.now() > 100) {
          continue;
        }
        throw new AdapterFetchError(
          isTimeout ? "timeout" : "network_error",
          `${opts.label} ${isTimeout ? "timed out" : `network error (${errName})`}`,
          true,
        );
      }

      if (res.status >= 400 && res.status < 500) {
        // Never retry 4xx and never echo response body (prevents auth token leaks).
        await cancelErrorBodyBounded(res, opts.deadlineMs);
        throw new AdapterFetchError(
          `http_${res.status}`,
          `${opts.label} returned HTTP ${res.status}`,
          false,
          res.status,
        );
      }

      if (!res.ok) {
        await cancelErrorBodyBounded(res, opts.deadlineMs);
        if (opts.signal?.aborted) {
          throw new AdapterFetchError("aborted", `${opts.label} aborted`, false);
        }
        if (attempt < maxRetries && opts.deadlineMs - Date.now() > 100) {
          continue;
        }
        throw new AdapterFetchError(
          `http_${res.status}`,
          `${opts.label} returned HTTP ${res.status}`,
          true,
          res.status,
        );
      }

      let text: string;
      try {
        text = await res.text();
      } catch (err) {
        if (opts.signal?.aborted) {
          throw new AdapterFetchError("aborted", `${opts.label} aborted`, false);
        }
        const errName = err instanceof Error ? err.name : "Error";
        if (attempt < maxRetries && opts.deadlineMs - Date.now() > 100) {
          continue;
        }
        throw new AdapterFetchError(
          "body_read_error",
          `${opts.label} response read failed (${errName})`,
          true,
        );
      }

      try {
        return JSON.parse(text) as T;
      } catch {
        throw new AdapterFetchError("invalid_json", `${opts.label} returned invalid JSON`, false);
      }
    } finally {
      cleanupSignal?.();
    }
  }

  throw new AdapterFetchError("exhausted", `${opts.label} failed after retries`, true);
}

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

export interface UmamiDailyEventRow {
  day: string;
  startMs: number;
  endMs: number;
  isFullDay: boolean;
  counts: Record<string, number>;
  bySurface: Record<string, UmamiSurfaceCounts>;
}

export interface UmamiEventsSnapshot {
  windowStartMs: number;
  windowEndMs: number;
  days: UmamiDailyEventRow[];
  totals: Record<string, number>;
  totalsBySurface: Record<string, UmamiSurfaceCounts>;
}

export interface FetchUmamiDailyEventsParams {
  windowStartMs: number;
  windowEndMs: number;
  eventNames: readonly string[];
  includeSurfaceSplit?: boolean;
  origin?: string;
  websiteId?: string;
  username?: string;
  password?: string;
  fetchImpl?: FetchLike;
  budgetMs?: number;
  perRequestTimeoutMs?: number;
  now?: number;
}

interface UmamiMetricItem {
  x?: unknown;
  y?: unknown;
}

interface UmamiPropertyItem {
  value?: unknown;
  total?: unknown;
}

/**
 * Fetches Umami event counts (and optional `surface` property splits) one UTC
 * day at a time. Umami's `endAt` is inclusive, so every slice requests
 * `endAt = slice.endMs - 1` to avoid double-counting boundary milliseconds.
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

  try {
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
    const authHeaders = { Authorization: `Bearer ${login.token}` };

    const days: UmamiDailyEventRow[] = [];
    const totals: Record<string, number> = Object.fromEntries(params.eventNames.map((e) => [e, 0]));
    const totalsBySurface: Record<string, UmamiSurfaceCounts> = Object.fromEntries(
      params.eventNames.map((e) => [e, { dashboard: 0, proPage: 0 }]),
    );

    for (const slice of slices) {
      const startAt = slice.startMs;
      const endAt = Math.max(slice.startMs, slice.endMs - 1);
      const metricsUrl =
        `${origin}/api/websites/${encodeURIComponent(websiteId)}/metrics` +
        `?type=event&startAt=${startAt}&endAt=${endAt}&limit=500`;
      const rows = await fetchJsonWithPolicy<unknown>({
        url: metricsUrl,
        headers: authHeaders,
        label: `umami metrics (${slice.day})`,
        fetchImpl: params.fetchImpl,
        deadlineMs,
        perRequestTimeoutMs: perReqTimeoutMs,
        userAgent: UMAMI_UA,
      });

      if (!Array.isArray(rows)) {
        throw new AdapterFetchError("unexpected_shape", `umami metrics (${slice.day}) not an array`, false);
      }

      const counts: Record<string, number> = Object.fromEntries(params.eventNames.map((e) => [e, 0]));
      for (const item of rows as UmamiMetricItem[]) {
        if (typeof item?.x === "string" && wantedSet.has(item.x)) {
          if (typeof item.y !== "number" || !Number.isFinite(item.y) || item.y < 0) {
            throw new AdapterFetchError(
              "unexpected_shape",
              `umami metrics (${slice.day}) non-numeric count for ${item.x}: ${String(item.y)}`,
              false,
            );
          }
          counts[item.x] = (counts[item.x] ?? 0) + item.y;
        }
      }

      const bySurface: Record<string, UmamiSurfaceCounts> = {};
      for (const eventName of params.eventNames) {
        const eventCount = counts[eventName] ?? 0;
        totals[eventName] = (totals[eventName] ?? 0) + eventCount;
        bySurface[eventName] = { dashboard: 0, proPage: 0 };

        if (params.includeSurfaceSplit && eventCount > 0) {
          const surfUrl =
            `${origin}/api/websites/${encodeURIComponent(websiteId)}/event-data/values` +
            `?startAt=${startAt}&endAt=${endAt}&event=${encodeURIComponent(eventName)}&propertyName=surface`;
          const surfRows = await fetchJsonWithPolicy<unknown>({
            url: surfUrl,
            headers: authHeaders,
            label: `umami surface (${slice.day} ${eventName})`,
            fetchImpl: params.fetchImpl,
            deadlineMs,
            perRequestTimeoutMs: perReqTimeoutMs,
            userAgent: UMAMI_UA,
          });
          if (!Array.isArray(surfRows)) {
            throw new AdapterFetchError(
              "unexpected_shape",
              `umami surface (${slice.day} ${eventName}) not an array`,
              false,
            );
          }
          for (const entry of surfRows as UmamiPropertyItem[]) {
            const total = typeof entry?.total === "number" && Number.isFinite(entry.total) ? entry.total : 0;
            if (entry?.value === "dashboard") {
              bySurface[eventName].dashboard += total;
              totalsBySurface[eventName]!.dashboard += total;
            } else if (entry?.value === "pro-page") {
              bySurface[eventName].proPage += total;
              totalsBySurface[eventName]!.proPage += total;
            }
          }
        }
      }

      days.push({
        day: slice.day,
        startMs: slice.startMs,
        endMs: slice.endMs,
        isFullDay: slice.isFullDay,
        counts,
        bySurface,
      });
    }

    return okAdapterResult(
      "umami",
      {
        windowStartMs: params.windowStartMs,
        windowEndMs: params.windowEndMs,
        days,
        totals,
        totalsBySurface,
      },
      {
        complete: true,
        partial: false,
        truncated: false,
        slicesRead: slices.length,
        slicesTotal: slices.length,
      },
      { asOfMs: now, ageMs: 0, stale: false },
    );
  } catch (err) {
    return errorAdapterResult("umami", toAdapterError(err, "umami"), {
      slicesTotal: slices.length,
    });
  }
}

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

export interface UmamiDailyEventRow {
  day: string;
  startMs: number;
  endMs: number;
  isFullDay: boolean;
  counts: Record<string, number>;
  bySurface: Record<string, UmamiSurfaceCounts>;
  byProperty?: Record<string, Record<string, Record<string, number>>>;
  pathMetrics?: Record<string, UmamiPathMetrics>;
}

export interface UmamiEventsSnapshot {
  windowStartMs: number;
  windowEndMs: number;
  days: UmamiDailyEventRow[];
  totals: Record<string, number>;
  totalsBySurface: Record<string, UmamiSurfaceCounts>;
  totalsByProperty?: Record<string, Record<string, Record<string, number>>>;
  totalsByPath?: Record<string, UmamiPathMetrics>;
}

export interface FetchUmamiDailyEventsParams {
  windowStartMs: number;
  windowEndMs: number;
  eventNames: readonly string[];
  includeSurfaceSplit?: boolean;
  propertySplits?: readonly UmamiPropertySplitSpec[];
  exactPaths?: readonly string[];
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
    const propertySplits = params.propertySplits ?? [];
    const exactPaths = params.exactPaths ?? [];
    const wantedPathSet = new Set(exactPaths);
    const totalsByProperty: Record<string, Record<string, Record<string, number>>> = {};
    for (const split of propertySplits) {
      totalsByProperty[split.event] ??= {};
      totalsByProperty[split.event]![split.propertyName] ??= {};
    }
    const totalsByPath: Record<string, UmamiPathMetrics> = Object.fromEntries(
      exactPaths.map((p) => [p, { visits: 0, visitors: 0, pageviews: 0 }]),
    );
    let pathPaginationTruncated = false;
    const pathTruncationNotes: string[] = [];
    const PATH_PAGE_LIMIT = 500;
    const MAX_PATH_PAGES = 10;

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
          const y = requireNonNegativeFinite(item.y, `umami metrics (${slice.day}) ${item.x}`);
          counts[item.x] = (counts[item.x] ?? 0) + y;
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
            const total = requireNonNegativeFinite(
              entry?.total,
              `umami surface (${slice.day} ${eventName})`,
            );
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

      const byProperty: Record<string, Record<string, Record<string, number>>> = {};
      for (const split of propertySplits) {
        byProperty[split.event] ??= {};
        byProperty[split.event]![split.propertyName] ??= {};
        const eventCount = counts[split.event] ?? 0;
        if (eventCount <= 0) continue;
        const propUrl =
          `${origin}/api/websites/${encodeURIComponent(websiteId)}/event-data/values` +
          `?startAt=${startAt}&endAt=${endAt}&event=${encodeURIComponent(split.event)}` +
          `&propertyName=${encodeURIComponent(split.propertyName)}`;
        const propRows = await fetchJsonWithPolicy<unknown>({
          url: propUrl,
          headers: authHeaders,
          label: `umami prop (${slice.day} ${split.event}.${split.propertyName})`,
          fetchImpl: params.fetchImpl,
          deadlineMs,
          perRequestTimeoutMs: perReqTimeoutMs,
          userAgent: UMAMI_UA,
        });
        if (!Array.isArray(propRows)) {
          throw new AdapterFetchError(
            "unexpected_shape",
            `umami prop (${slice.day} ${split.event}.${split.propertyName}) not an array`,
            false,
          );
        }
        const dayBucket = byProperty[split.event]![split.propertyName]!;
        const totalBucket = totalsByProperty[split.event]![split.propertyName]!;
        for (const entry of propRows as UmamiPropertyItem[]) {
          if (entry?.value === undefined || entry?.value === null) continue;
          const total = requireNonNegativeFinite(
            entry.total,
            `umami prop (${slice.day} ${split.event}.${split.propertyName})`,
          );
          const key = String(entry.value);
          dayBucket[key] = (dayBucket[key] ?? 0) + total;
          totalBucket[key] = (totalBucket[key] ?? 0) + total;
        }
      }

      const pathMetrics: Record<string, UmamiPathMetrics> = {};
      if (exactPaths.length > 0) {
        for (const p of exactPaths) {
          pathMetrics[p] = { visits: 0, visitors: 0, pageviews: 0 };
        }
        const foundPaths = new Set<string>();
        let page = 0;
        let lastPageFull = false;
        while (page < MAX_PATH_PAGES && foundPaths.size < wantedPathSet.size) {
          const offset = page * PATH_PAGE_LIMIT;
          const offsetParam = offset > 0 ? `&offset=${offset}` : "";
          const pathUrl =
            `${origin}/api/websites/${encodeURIComponent(websiteId)}/metrics/expanded` +
            `?type=path&startAt=${startAt}&endAt=${endAt}&limit=${PATH_PAGE_LIMIT}${offsetParam}`;
          const pathRows = await fetchJsonWithPolicy<unknown>({
            url: pathUrl,
            headers: authHeaders,
            label: `umami path (${slice.day}${offset > 0 ? ` offset=${offset}` : ""})`,
            fetchImpl: params.fetchImpl,
            deadlineMs,
            perRequestTimeoutMs: perReqTimeoutMs,
            userAgent: UMAMI_UA,
          });
          if (!Array.isArray(pathRows)) {
            throw new AdapterFetchError(
              "unexpected_shape",
              `umami path (${slice.day}) not an array`,
              false,
            );
          }
          for (const row of pathRows as UmamiExpandedPathItem[]) {
            if (typeof row?.name !== "string" || !wantedPathSet.has(row.name)) continue;
            foundPaths.add(row.name);
            const visits = requireNonNegativeExpandedCount(row.visits, `umami path (${slice.day} ${row.name}) visits`);
            const visitors = requireNonNegativeExpandedCount(row.visitors, `umami path (${slice.day} ${row.name}) visitors`);
            const pageviews = requireNonNegativeExpandedCount(row.pageviews, `umami path (${slice.day} ${row.name}) pageviews`);
            const dayEntry = pathMetrics[row.name]!;
            dayEntry.visits += visits;
            dayEntry.visitors += visitors;
            dayEntry.pageviews += pageviews;
            const totalEntry = totalsByPath[row.name]!;
            totalEntry.visits += visits;
            totalEntry.visitors += visitors;
            totalEntry.pageviews += pageviews;
          }
          lastPageFull = pathRows.length >= PATH_PAGE_LIMIT;
          if (!lastPageFull) break;
          page++;
        }
        if (lastPageFull && foundPaths.size < wantedPathSet.size) {
          pathPaginationTruncated = true;
          const missing = exactPaths.filter((p) => !foundPaths.has(p)).join(", ");
          pathTruncationNotes.push(
            `umami path (${slice.day}) hit ${MAX_PATH_PAGES * PATH_PAGE_LIMIT}-row cap without finding: ${missing}`,
          );
        }
      }

      days.push({
        day: slice.day,
        startMs: slice.startMs,
        endMs: slice.endMs,
        isFullDay: slice.isFullDay,
        counts,
        bySurface,
        ...(propertySplits.length > 0 ? { byProperty } : {}),
        ...(exactPaths.length > 0 ? { pathMetrics } : {}),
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
        ...(propertySplits.length > 0 ? { totalsByProperty } : {}),
        ...(exactPaths.length > 0 ? { totalsByPath } : {}),
      },
      {
        complete: !pathPaginationTruncated,
        partial: pathPaginationTruncated,
        truncated: pathPaginationTruncated,
        slicesRead: slices.length,
        slicesTotal: slices.length,
        ...(pathTruncationNotes.length > 0 ? { notes: pathTruncationNotes } : {}),
      },
      { asOfMs: now, ageMs: 0, stale: false },
    );
  } catch (err) {
    return errorAdapterResult("umami", toAdapterError(err, "umami"), {
      slicesTotal: slices.length,
    });
  }
}

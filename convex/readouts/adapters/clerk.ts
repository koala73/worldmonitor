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

export const CLERK_API_ORIGIN = "https://api.clerk.com";
const CLERK_UA = "worldmonitor-convex/1.0 (readout-clerk)";

export interface ClerkDailySignupRow {
  day: string;
  startMs: number;
  endMs: number;
  isFullDay: boolean;
  newAccounts: number;
}

export interface ClerkSignupsSnapshot {
  windowStartMs: number;
  windowEndMs: number;
  days: ClerkDailySignupRow[];
  totalAccounts: number;
  fullDaysCount: number;
  fullDaysAccounts: number;
}

export interface FetchClerkDailySignupsParams {
  windowStartMs: number;
  windowEndMs: number;
  origin?: string;
  secretKey?: string;
  fetchImpl?: FetchLike;
  budgetMs?: number;
  perRequestTimeoutMs?: number;
  now?: number;
}

/**
 * Fetches Clerk daily new account counts via `/v1/users/count`.
 * Clerk's `created_at_after` and `created_at_before` are exclusive timestamps,
 * so each slice [startMs, endMs) queries `created_at_after = startMs - 1` and
 * `created_at_before = endMs`. Fails all-or-nothing on any slice error.
 */
export async function fetchClerkDailySignups(
  params: FetchClerkDailySignupsParams,
): Promise<AdapterResult<ClerkSignupsSnapshot>> {
  const now = params.now ?? Date.now();
  const secretKey = params.secretKey ?? process.env.CLERK_SECRET_KEY;
  if (!secretKey) {
    return errorAdapterResult("clerk", {
      code: "missing_credentials",
      message: "clerk credentials missing (CLERK_SECRET_KEY)",
      retryable: false,
    });
  }

  const origin = (params.origin ?? CLERK_API_ORIGIN).replace(/\/+$/, "");
  const slices: DaySlice[] = sliceUtcDays(params.windowStartMs, params.windowEndMs);
  const deadlineMs = Date.now() + (params.budgetMs ?? 180_000);
  const perReqTimeoutMs = params.perRequestTimeoutMs ?? 30_000;
  const authHeaders = { Authorization: `Bearer ${secretKey}` };

  try {
    const days: ClerkDailySignupRow[] = [];
    let totalAccounts = 0;
    let fullDaysCount = 0;
    let fullDaysAccounts = 0;

    for (const slice of slices) {
      const url =
        `${origin}/v1/users/count` +
        `?created_at_after=${slice.startMs - 1}&created_at_before=${slice.endMs}`;
      const body = await fetchJsonWithPolicy<{ total_count?: unknown }>({
        url,
        headers: authHeaders,
        label: `clerk users/count (${slice.day})`,
        fetchImpl: params.fetchImpl,
        deadlineMs,
        perRequestTimeoutMs: perReqTimeoutMs,
        userAgent: CLERK_UA,
      });

      if (typeof body?.total_count !== "number" || !Number.isFinite(body.total_count)) {
        throw new AdapterFetchError(
          "unexpected_shape",
          `clerk users/count (${slice.day}) missing total_count`,
          false,
        );
      }

      days.push({
        day: slice.day,
        startMs: slice.startMs,
        endMs: slice.endMs,
        isFullDay: slice.isFullDay,
        newAccounts: body.total_count,
      });
      totalAccounts += body.total_count;
      if (slice.isFullDay) {
        fullDaysCount++;
        fullDaysAccounts += body.total_count;
      }
    }

    return okAdapterResult(
      "clerk",
      {
        windowStartMs: params.windowStartMs,
        windowEndMs: params.windowEndMs,
        days,
        totalAccounts,
        fullDaysCount,
        fullDaysAccounts,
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
    return errorAdapterResult("clerk", toAdapterError(err, "clerk"), {
      slicesTotal: slices.length,
    });
  }
}

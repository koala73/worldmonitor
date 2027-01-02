import type { AdapterResult } from "../types";
import {
  AdapterFetchError,
  type FetchLike,
  errorAdapterResult,
  fetchJsonWithPolicy,
  okAdapterResult,
  toAdapterError,
} from "./index";

export const OPENROUTER_CREDITS_URL = "https://openrouter.ai/api/v1/credits";
export const OPENROUTER_KEY_URL = "https://openrouter.ai/api/v1/key";
const OPENROUTER_UA = "worldmonitor-convex/1.0 (readout-openrouter)";

export interface OpenRouterCreditSnapshot {
  /** Credits bought on the account, from GET /api/v1/credits. */
  totalCredits: number;
  totalUsage: number;
  /** The relay key's all-time spend, from GET /api/v1/key. Sampled daily for the run rate. */
  keyUsage: number;
  /** Spend in the current UTC week (starting Monday 00:00 UTC), from GET /api/v1/key. */
  usageWeekly: number;
  /** The key's own remaining limit. It can stay high after the account is empty. */
  limitRemaining: number | null;
  limit: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isMoney = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

export function parseOpenRouterCredits(body: unknown): { totalCredits: number; totalUsage: number } | null {
  if (!isRecord(body) || !isRecord(body.data)) return null;
  const { total_credits: totalCredits, total_usage: totalUsage } = body.data;
  if (!isMoney(totalCredits) || !isMoney(totalUsage)) return null;
  return { totalCredits, totalUsage };
}

export function parseOpenRouterKey(
  body: unknown,
): { keyUsage: number; usageWeekly: number; limitRemaining: number | null; limit: number | null } | null {
  if (!isRecord(body) || !isRecord(body.data)) return null;
  const data = body.data;
  // `usage` is all-time. `usage_weekly` restarts every Monday 00:00 UTC, not a
  // rolling seven days, so the readout samples `usage` day by day instead.
  if (!isMoney(data.usage) || !isMoney(data.usage_weekly)) return null;
  const optionalMoney = (value: unknown) => (isMoney(value) ? value : null);
  return {
    keyUsage: data.usage,
    usageWeekly: data.usage_weekly,
    limitRemaining: optionalMoney(data.limit_remaining),
    limit: optionalMoney(data.limit),
  };
}

/** Credits need a management key when the API refuses a normal key; it falls back to OPENROUTER_API_KEY. */
export function resolveOpenRouterTokens(env?: Record<string, string | undefined>): {
  relayKey: string | undefined;
  managementKey: string | undefined;
} {
  const relayKey = env?.OPENROUTER_API_KEY || process.env.OPENROUTER_API_KEY || undefined;
  const managementKey =
    env?.OPENROUTER_MANAGEMENT_API_KEY ||
    process.env.OPENROUTER_MANAGEMENT_API_KEY ||
    relayKey;
  return { relayKey, managementKey };
}

/** Reads the account balance and the relay key's all-time spend. Both are needed to report days left. */
export async function fetchOpenRouterCreditSnapshot(params: {
  env?: Record<string, string | undefined>;
  fetchImpl?: FetchLike;
  budgetMs?: number;
}): Promise<AdapterResult<OpenRouterCreditSnapshot>> {
  const { relayKey, managementKey } = resolveOpenRouterTokens(params.env);
  if (!relayKey || !managementKey) {
    return errorAdapterResult("openrouter", {
      code: "missing_credentials",
      message: "openrouter credentials missing (OPENROUTER_API_KEY in the Convex environment)",
      retryable: false,
    });
  }
  try {
    const deadlineMs = Date.now() + (params.budgetMs ?? 60_000);
    const [creditsBody, keyBody] = await Promise.all([
      fetchJsonWithPolicy<unknown>({
        url: OPENROUTER_CREDITS_URL,
        headers: { Authorization: `Bearer ${managementKey}` },
        label: "openrouter credits",
        fetchImpl: params.fetchImpl,
        deadlineMs,
        userAgent: OPENROUTER_UA,
      }),
      fetchJsonWithPolicy<unknown>({
        url: OPENROUTER_KEY_URL,
        headers: { Authorization: `Bearer ${relayKey}` },
        label: "openrouter key",
        fetchImpl: params.fetchImpl,
        deadlineMs,
        userAgent: OPENROUTER_UA,
      }),
    ]);
    const credits = parseOpenRouterCredits(creditsBody);
    if (!credits) {
      throw new AdapterFetchError("unexpected_shape", "openrouter credits returned an unexpected body", false);
    }
    const key = parseOpenRouterKey(keyBody);
    if (!key) {
      throw new AdapterFetchError("unexpected_shape", "openrouter key returned an unexpected body", false);
    }
    return okAdapterResult("openrouter", { ...credits, ...key });
  } catch (err) {
    return errorAdapterResult("openrouter", toAdapterError(err, "openrouter"));
  }
}

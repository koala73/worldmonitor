import { getKeyPrefix } from './redis';
import { PRO_DAILY_QUOTA_TTL_SECONDS, secondsUntilUtcMidnight } from './pro-mcp-token';

/**
 * Daily uncached Yahoo daily-candle budget for WM Analyst stock technicals.
 *
 * This is provider-work, not LLM spend: it must stay independent of
 * `llm:direct-usage` so cancelling a turn before the LLM streams cannot refund
 * upstream Yahoo work, and rotating distinct symbols at the route's IP rate
 * limit cannot monopolise the shared 600 ms `yahooGate`.
 *
 * Cache hits (`market:stock-candles:v1:<sym>:2y`, 15 min TTL) and in-flight
 * coalesced followers do not consume this budget. 60 uncached fetches/day
 * covers 10 full 6-ticker technical questions on cold symbols per user per UTC
 * day while capping worst-case daily gate occupancy to ~36 seconds.
 */
export const ANALYST_STOCK_DAILY_PROVIDER_QUOTA_LIMIT = 60;
export const ANALYST_STOCK_REDIS_UNAVAILABLE_RETRY_AFTER_SECONDS = 30;

export type AnalystStockQuotaReservation =
  | { ok: true; newCount: number; rollback: () => Promise<void> }
  | {
      ok: false;
      reason: 'cap-exceeded' | 'redis-unavailable' | 'missing-identity';
      floor?: number;
      retryAfterSec: number;
    };

export type AnalystStockQuotaPipeline = (
  commands: Array<Array<string | number>>,
) => Promise<Array<{ result?: unknown; error?: unknown }>>;

export function analystStockProviderQuotaKey(userId: string, date?: Date): string {
  const trimmed = userId.trim();
  if (!trimmed) return '';
  const d = date ?? new Date();
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${getKeyPrefix()}provider:analyst-yahoo:${trimmed}:${yyyy}-${mm}-${dd}`;
}

export async function reserveAnalystStockProviderQuota(opts: {
  userId: string | null | undefined;
  pipeline: AnalystStockQuotaPipeline;
  limit?: number;
  date?: Date;
}): Promise<AnalystStockQuotaReservation> {
  const trimmedUserId = typeof opts.userId === 'string' ? opts.userId.trim() : '';
  if (!trimmedUserId) {
    return {
      ok: false,
      reason: 'missing-identity',
      retryAfterSec: ANALYST_STOCK_REDIS_UNAVAILABLE_RETRY_AFTER_SECONDS,
    };
  }

  const limit = opts.limit ?? ANALYST_STOCK_DAILY_PROVIDER_QUOTA_LIMIT;
  const retryAfterSec = secondsUntilUtcMidnight(opts.date);
  const key = analystStockProviderQuotaKey(trimmedUserId, opts.date);

  let pipeResult: Array<{ result?: unknown; error?: unknown }> | null;
  try {
    pipeResult = await opts.pipeline([
      ['INCR', key],
      ['EXPIRE', key, PRO_DAILY_QUOTA_TTL_SECONDS],
    ]);
  } catch {
    pipeResult = null;
  }

  if (!pipeResult || !Array.isArray(pipeResult) || pipeResult.length === 0) {
    return {
      ok: false,
      reason: 'redis-unavailable',
      retryAfterSec: ANALYST_STOCK_REDIS_UNAVAILABLE_RETRY_AFTER_SECONDS,
    };
  }

  const incrEntry = pipeResult[0];
  if (incrEntry?.error != null) {
    return {
      ok: false,
      reason: 'redis-unavailable',
      retryAfterSec: ANALYST_STOCK_REDIS_UNAVAILABLE_RETRY_AFTER_SECONDS,
    };
  }

  const incrRaw = incrEntry?.result;
  const newCount = typeof incrRaw === 'number' ? incrRaw : Number(incrRaw);
  if (!Number.isFinite(newCount) || newCount < 1) {
    return {
      ok: false,
      reason: 'redis-unavailable',
      retryAfterSec: ANALYST_STOCK_REDIS_UNAVAILABLE_RETRY_AFTER_SECONDS,
    };
  }

  let rolledBack = false;
  const rollback = async (restoreExpiry = false): Promise<void> => {
    if (rolledBack) return;
    rolledBack = true;
    try {
      await opts.pipeline([
        ['DECR', key],
        ...(restoreExpiry ? [['EXPIRE', key, PRO_DAILY_QUOTA_TTL_SECONDS]] : []),
      ]);
    } catch {
      // Best-effort: over-counting by one is the cost-protection-correct direction.
    }
  };

  const expireEntry = pipeResult[1];
  const expireSucceeded =
    pipeResult.length === 2
    && expireEntry?.error == null
    && (expireEntry?.result === 1 || expireEntry?.result === '1');
  if (!expireSucceeded) {
    await rollback(true);
    return {
      ok: false,
      reason: 'redis-unavailable',
      retryAfterSec: ANALYST_STOCK_REDIS_UNAVAILABLE_RETRY_AFTER_SECONDS,
    };
  }

  if (newCount > limit) {
    await rollback();
    return {
      ok: false,
      reason: 'cap-exceeded',
      floor: limit,
      retryAfterSec,
    };
  }

  return { ok: true, newCount, rollback: () => rollback() };
}

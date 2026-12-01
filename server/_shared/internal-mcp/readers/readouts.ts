import type { FetchLike } from '../audit';

export interface ReaderEnv {
  CONVEX_SITE_URL?: string;
  CONVEX_INTERNAL_MCP_SECRET?: string;
  UPSTASH_REDIS_REST_URL?: string;
  UPSTASH_REDIS_REST_TOKEN?: string;
  SENTRY_READ_TOKEN?: string;
  RESEND_READ_API_KEY?: string;
  RESEND_BROADCASTS_API_KEY?: string;
  VERCEL_ENV?: string;
  VERCEL_GIT_COMMIT_SHA?: string;
  INTERNAL_MCP_OWNER_EMAILS?: string;
}

export interface ReaderDeps {
  fetchImpl?: FetchLike;
  env?: ReaderEnv;
  now?: number;
}

export class InternalMcpToolError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly details?: unknown;
  constructor(code: string, message: string, status?: number, details?: unknown) {
    super(message);
    this.name = 'InternalMcpToolError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

const QUERY_METRIC_LIMIT_PER_MIN = 20;
// 5s headroom over Convex INTERACTIVE_METRIC_BUDGET_MS (15s); combined with
// RATE_LIMIT_TIMEOUT_MS (2.5s) stays under Vercel Edge's 25s first-byte limit.
export const QUERY_METRIC_TIMEOUT_MS = 20_000;
export const RATE_LIMIT_TIMEOUT_MS = 2_500;
const READOUT_TIMEOUT_MS = 10_000;
const USER_AGENT = 'worldmonitor-edge/1.0 (internal-mcp)';

function resolveEnv(deps: ReaderDeps, key: keyof ReaderEnv): string | undefined {
  return deps.env?.[key] ?? process.env[key];
}

function getFetch(deps: ReaderDeps): FetchLike {
  return deps.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
}

export async function callConvexInternalBridge<T>(
  path: string,
  body: Record<string, unknown>,
  deps: ReaderDeps,
  timeoutMs = READOUT_TIMEOUT_MS,
): Promise<T> {
  const baseUrl = resolveEnv(deps, 'CONVEX_SITE_URL')?.replace(/\/+$/, '');
  const secret = resolveEnv(deps, 'CONVEX_INTERNAL_MCP_SECRET');
  if (!baseUrl || !secret) {
    throw new InternalMcpToolError(
      'unconfigured',
      'CONVEX_SITE_URL and CONVEX_INTERNAL_MCP_SECRET are required',
      503,
    );
  }

  const fetchImpl = getFetch(deps);
  let res: Response;
  try {
    res = await fetchImpl(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const errName = err instanceof Error ? err.name : '';
    if (errName === 'TimeoutError' || errName === 'AbortError') {
      throw new InternalMcpToolError(
        'upstream_timeout',
        `Convex bridge ${path} timed out after ${timeoutMs}ms`,
        504,
      );
    }
    throw err;
  }

  if (!res.ok) {
    const payload = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    const errCode = typeof payload?.error === 'string' ? payload.error : `http_${res.status}`;
    const errMsg =
      typeof payload?.message === 'string'
        ? payload.message
        : `Convex bridge ${path} returned ${res.status}: ${errCode}`;
    const details = payload && 'result' in payload ? payload.result : undefined;
    throw new InternalMcpToolError(errCode, errMsg, res.status, details);
  }
  try {
    const payload = (await res.json()) as unknown;
    if (payload === null || typeof payload !== 'object') {
      throw new InternalMcpToolError(
        'invalid_upstream_json',
        `Convex bridge ${path} returned non-object JSON payload`,
        502,
      );
    }
    return payload as T;
  } catch (err) {
    if (err instanceof InternalMcpToolError) throw err;
    const errName = err instanceof Error ? err.name : '';
    if (errName === 'TimeoutError' || errName === 'AbortError') {
      throw new InternalMcpToolError(
        'upstream_timeout',
        `Convex bridge ${path} timed out reading response body`,
        504,
      );
    }
    throw new InternalMcpToolError(
      'invalid_upstream_json',
      `Convex bridge ${path} returned invalid JSON`,
      502,
    );
  }
}

async function checkQueryMetricRateLimit(deps: ReaderDeps): Promise<void> {
  const redisUrl = resolveEnv(deps, 'UPSTASH_REDIS_REST_URL')?.replace(/\/+$/, '');
  const redisToken = resolveEnv(deps, 'UPSTASH_REDIS_REST_TOKEN');
  if (!redisUrl || !redisToken) return;

  const now = deps.now ?? Date.now();
  const minuteBucket = Math.floor(now / 60_000);
  const key = `ratelimit:internal-mcp:query-metric:${minuteBucket}`;
  const fetchImpl = getFetch(deps);

  let res: Response;
  try {
    res = await fetchImpl(`${redisUrl}/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${redisToken}`,
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
      },
      body: JSON.stringify([
        ['INCR', key],
        ['EXPIRE', key, '120'],
      ]),
      signal: AbortSignal.timeout(RATE_LIMIT_TIMEOUT_MS),
    });
  } catch {
    // Fail open on transient Redis rate-limit timeout (same as !res.ok below)
    return;
  }
  if (!res.ok) return;
  const rows = (await res.json().catch(() => null)) as Array<{ result?: unknown }> | null;
  const count = typeof rows?.[0]?.result === 'number' ? rows[0].result : 0;
  if (count > QUERY_METRIC_LIMIT_PER_MIN) {
    throw new InternalMcpToolError(
      'rate_limited',
      `query_metric rate limit exceeded (${QUERY_METRIC_LIMIT_PER_MIN} calls/min)`,
      429,
    );
  }
}

export async function readListExperiments(
  args: Record<string, unknown>,
  deps: ReaderDeps = {},
): Promise<unknown> {
  return callConvexInternalBridge(
    '/api/internal-mcp-readouts',
    {
      action: 'list_experiments',
      ...(typeof args.status === 'string' ? { status: args.status } : {}),
      ...(typeof args.cadence === 'string' ? { cadence: args.cadence } : {}),
    },
    deps,
  );
}

export async function readGetReadout(
  args: Record<string, unknown>,
  deps: ReaderDeps = {},
): Promise<unknown> {
  return callConvexInternalBridge(
    '/api/internal-mcp-readouts',
    {
      action: 'get_readout',
      experimentId: args.experimentId,
      ...(typeof args.period === 'string' ? { period: args.period } : {}),
    },
    deps,
  );
}

export async function readGetDigest(
  args: Record<string, unknown>,
  deps: ReaderDeps = {},
): Promise<unknown> {
  return callConvexInternalBridge(
    '/api/internal-mcp-readouts',
    {
      action: 'get_digest',
      ...(typeof args.date === 'string' ? { date: args.date } : {}),
      ...(typeof args.includeHtml === 'boolean' ? { includeHtml: args.includeHtml } : {}),
    },
    deps,
  );
}

export async function readQueryMetric(
  args: Record<string, unknown>,
  deps: ReaderDeps = {},
): Promise<unknown> {
  await checkQueryMetricRateLimit(deps);
  return callConvexInternalBridge(
    '/api/internal-mcp-metric',
    {
      metric: args.metric,
      ...(typeof args.startDate === 'string' ? { startDate: args.startDate } : {}),
      ...(typeof args.endDate === 'string' ? { endDate: args.endDate } : {}),
      ...(typeof args.snapshotDate === 'string' ? { snapshotDate: args.snapshotDate } : {}),
    },
    deps,
    QUERY_METRIC_TIMEOUT_MS,
  );
}

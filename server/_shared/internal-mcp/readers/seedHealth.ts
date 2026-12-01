import { InternalMcpToolError, type ReaderDeps } from './readouts';

const REDIS_UA = 'worldmonitor-edge/1.0 (internal-mcp-seed-health)';
const HEALTH_VERDICT_BASE = 'health:verdict:v2';
const READOUT_DIGEST_META_KEY = 'seed-meta:readout:digest';
/** Mirrors `SEED_META.readoutDigest.maxStaleMin` (`26 * 60`) in `api/health.js`. */
export const READOUT_DIGEST_MAX_STALE_MS = 26 * 60 * 60 * 1000;

/** Mirrors `dataStatusFromSummary` in `api/health.js` because `health:verdict:v2` persists `summary` rather than `dataStatus`. */
export function deriveDataStatus(verdict: Record<string, unknown> | null): string | null {
  if (!verdict) return null;
  if (typeof verdict.dataStatus === 'string') return verdict.dataStatus;
  const summary =
    verdict.summary && typeof verdict.summary === 'object' && !Array.isArray(verdict.summary)
      ? (verdict.summary as Record<string, unknown>)
      : null;
  if (!summary) return null;
  if (typeof summary.crit === 'number' && summary.crit > 0) return 'CRITICAL';
  if (typeof summary.warn === 'number' && summary.warn > 0) return 'DEGRADED';
  return 'OK';
}

/** Mirrors `healthVerdictRedisKey` in `api/health.js` so preview/dev deployments read their scoped key. */
export function resolveHealthVerdictKey(
  baseKey: string,
  vercelEnv?: string,
  commitSha?: string,
): string {
  if (!vercelEnv || vercelEnv === 'production') return baseKey;
  return `${vercelEnv}:${commitSha?.slice(0, 8) || 'dev'}:${baseKey}`;
}

function parseJsonSafe(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export async function readGetSeedHealth(
  args: Record<string, unknown>,
  deps: ReaderDeps = {},
): Promise<unknown> {
  const redisUrl = (deps.env?.UPSTASH_REDIS_REST_URL ?? process.env.UPSTASH_REDIS_REST_URL)?.replace(/\/+$/, '');
  const redisToken = deps.env?.UPSTASH_REDIS_REST_TOKEN ?? process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!redisUrl || !redisToken) {
    throw new InternalMcpToolError(
      'unconfigured',
      'UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN are required',
      503,
    );
  }

  const vercelEnv = deps.env?.VERCEL_ENV ?? process.env.VERCEL_ENV;
  const commitSha = deps.env?.VERCEL_GIT_COMMIT_SHA ?? process.env.VERCEL_GIT_COMMIT_SHA;
  const liveKey = resolveHealthVerdictKey(HEALTH_VERDICT_BASE, vercelEnv, commitSha);
  const lastKnownKey = `${liveKey}:last-known`;

  const fetchImpl =
    deps.fetchImpl ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a));

  const res = await fetchImpl(`${redisUrl}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${redisToken}`,
      'Content-Type': 'application/json',
      'User-Agent': REDIS_UA,
    },
    body: JSON.stringify([['MGET', liveKey, lastKnownKey, READOUT_DIGEST_META_KEY]]),
    signal: AbortSignal.timeout(10_000),
  });

  if (!res.ok) {
    throw new InternalMcpToolError(
      `redis_http_${res.status}`,
      `Redis seed-health read failed (HTTP ${res.status})`,
      res.status,
    );
  }

  let pipeline: Array<{ result?: unknown; error?: string }>;
  try {
    pipeline = (await res.json()) as Array<{ result?: unknown; error?: string }>;
  } catch (err) {
    const errName = err instanceof Error ? err.name : '';
    if (errName === 'TimeoutError' || errName === 'AbortError') {
      throw new InternalMcpToolError('upstream_timeout', 'Redis seed-health read timed out', 504);
    }
    throw new InternalMcpToolError('invalid_upstream_json', 'Redis seed-health read returned invalid JSON', 502);
  }
  const firstEntry = Array.isArray(pipeline) ? pipeline[0] : undefined;
  if (!firstEntry || typeof firstEntry.error === 'string' || !Array.isArray(firstEntry.result)) {
    throw new InternalMcpToolError(
      'redis_error',
      `Redis seed-health MGET failed: ${firstEntry?.error ?? 'unexpected pipeline response shape'}`,
      502,
    );
  }
  const values = firstEntry.result as unknown[];
  const liveVerdict = parseJsonSafe(values[0]);
  const lastKnownVerdict = parseJsonSafe(values[1]);
  const readoutDigestMeta = parseJsonSafe(values[2]);

  const verdict = liveVerdict ?? lastKnownVerdict;
  const source: 'live' | 'last_known' | 'cold_cache' = liveVerdict
    ? 'live'
    : lastKnownVerdict
      ? 'last_known'
      : 'cold_cache';

  const domainFilter = typeof args.domain === 'string' ? args.domain.trim().toLowerCase() : '';
  const includeHealthy = args.includeHealthy === true;

  const rawChecks =
    verdict?.checks && typeof verdict.checks === 'object' && !Array.isArray(verdict.checks)
      ? (verdict.checks as Record<string, Record<string, unknown>>)
      : {};

  const checks: Record<string, Record<string, unknown>> = {};
  let omittedHealthyCount = 0;
  for (const [name, entry] of Object.entries(rawChecks)) {
    if (domainFilter && !name.toLowerCase().includes(domainFilter)) continue;
    const status = typeof entry?.status === 'string' ? entry.status : 'UNKNOWN';
    const isHealthy = status === 'OK' || status === 'EMPTY_ON_DEMAND';
    if (!includeHealthy && isHealthy) {
      omittedHealthyCount++;
      continue;
    }
    checks[name] = entry;
  }

  const now = deps.now ?? Date.now();
  const digestFetchedAt =
    typeof readoutDigestMeta?.fetchedAt === 'number' && Number.isFinite(readoutDigestMeta.fetchedAt)
      ? readoutDigestMeta.fetchedAt
      : null;
  const digestAgeMs = digestFetchedAt !== null ? now - digestFetchedAt : null;
  const readoutDigestStale = digestAgeMs !== null && digestAgeMs > READOUT_DIGEST_MAX_STALE_MS;
  const readoutDigestHealthy =
    readoutDigestMeta !== null &&
    readoutDigestMeta.status !== 'error' &&
    digestAgeMs !== null &&
    !readoutDigestStale;

  return {
    ok: true,
    source,
    cold_cache: source === 'cold_cache',
    includeHealthy,
    omittedHealthyCount,
    status: verdict?.status ?? null,
    dataStatus: deriveDataStatus(verdict),
    checkedAt: verdict?.checkedAt ?? null,
    summary: verdict?.summary ?? null,
    checks,
    readoutDigest: {
      key: READOUT_DIGEST_META_KEY,
      healthy: readoutDigestHealthy,
      stale: readoutDigestStale,
      ageMinutes: digestAgeMs !== null ? Math.round(digestAgeMs / 60_000) : null,
      meta: readoutDigestMeta,
    },
  };
}

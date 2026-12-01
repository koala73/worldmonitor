import { InternalMcpToolError, type ReaderDeps } from './readouts';

const REDIS_UA = 'worldmonitor-edge/1.0 (internal-mcp-seed-health)';
const HEALTH_VERDICT_BASE = 'health:verdict:v2';
const READOUT_DIGEST_META_KEY = 'seed-meta:readout:digest';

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

  const pipeline = (await res.json()) as Array<{ result?: unknown; error?: string }>;
  const values = Array.isArray(pipeline?.[0]?.result) ? (pipeline[0].result as unknown[]) : [];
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
  for (const [name, entry] of Object.entries(rawChecks)) {
    if (domainFilter && !name.toLowerCase().includes(domainFilter)) continue;
    const status = typeof entry?.status === 'string' ? entry.status : 'UNKNOWN';
    const isHealthy = status === 'OK' || status === 'EMPTY_ON_DEMAND';
    if (!includeHealthy && isHealthy) continue;
    checks[name] = entry;
  }

  const readoutDigestHealthy =
    readoutDigestMeta !== null &&
    readoutDigestMeta.status !== 'error' &&
    typeof readoutDigestMeta.fetchedAt === 'number';

  return {
    ok: true,
    source,
    cold_cache: source === 'cold_cache',
    status: verdict?.status ?? null,
    dataStatus: verdict?.dataStatus ?? null,
    checkedAt: verdict?.checkedAt ?? null,
    summary: verdict?.summary ?? null,
    checks,
    readoutDigest: {
      key: READOUT_DIGEST_META_KEY,
      healthy: readoutDigestHealthy,
      meta: readoutDigestMeta,
    },
  };
}

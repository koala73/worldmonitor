/**
 * Pure Redis batching, cache-hydration, and fail-open prefetch helpers for
 * `scripts/seed-digest-notifications.mjs`.
 *
 * Extracted into `scripts/lib/` so chunking, error-null isolation, entitlement
 * parsing, and U5 cooldown fail-open semantics are directly unit-tested without
 * importing the cron's env-checking entrypoint.
 */

export const MGET_CHUNK_SIZE = 100;
export const ACCESS_LOOKUP_CONCURRENCY = 8;

// Only due, deliverable rules reach this check. A concurrent run may have
// finished since prefetch, or may be sending without a last-sent write yet.
// The claim expires before the next 30-minute tick even if a worker dies.
const CLAIM_DELIVERY = `
local raw = redis.call('GET', KEYS[1])
if raw then
  local sentAt = cjson.decode(raw).sentAt
  if type(sentAt) ~= 'number' then return redis.error_reply('invalid sentAt') end
  if ARGV[1] == '' or sentAt > tonumber(ARGV[1]) then return 0 end
end
if redis.call('SET', KEYS[2], '1', 'NX', 'EX', 900) then return 1 end
return 0
`;

export async function claimDigestDelivery(lastSentKey, lastSentAt, redisPipeline) {
  const replies = await redisPipeline([
    ['EVAL', CLAIM_DELIVERY, '2', lastSentKey, `${lastSentKey}:sending`, String(lastSentAt ?? '')],
  ], 5_000, true);
  const reply = replies?.[0];
  if (reply?.error || (reply?.result !== 0 && reply?.result !== 1)) {
    throw new Error('Digest delivery claim could not be confirmed');
  }
  return reply.result === 1;
}

/**
 * Chunked raw MGET via Upstash pipeline (100 keys/command). Returns a Map of
 * key -> string|null when every chunk succeeds, or null on any chunk/transport
 * failure so callers preserve their fallback/fail-open semantics.
 *
 * @param {readonly string[]} keys
 * @param {(commands: Array<string[]>, timeoutMs?: number, raw?: boolean) => Promise<Array<{ result?: unknown, error?: unknown }> | null>} redisPipelineFn
 * @param {number} [timeoutMs=5000]
 * @returns {Promise<Map<string, string | null> | null>}
 */
export async function mgetStringsRaw(keys, redisPipelineFn, timeoutMs = 5_000) {
  const unique = [...new Set(keys.filter((k) => typeof k === 'string' && k.length > 0))];
  const out = new Map();
  if (unique.length === 0) return out;
  const chunks = [];
  for (let offset = 0; offset < unique.length; offset += MGET_CHUNK_SIZE) {
    chunks.push(unique.slice(offset, offset + MGET_CHUNK_SIZE));
  }
  const results = await redisPipelineFn(
    chunks.map((chunk) => ['MGET', ...chunk]),
    timeoutMs,
    true,
  );
  if (!Array.isArray(results) || results.length !== chunks.length) return null;
  for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx++) {
    const entry = results[chunkIdx];
    const chunk = chunks[chunkIdx];
    if (!entry || entry.error || !Array.isArray(entry.result) || entry.result.length !== chunk.length) {
      return null;
    }
    for (let i = 0; i < chunk.length; i++) {
      const value = entry.result[i];
      out.set(chunk[i], typeof value === 'string' ? value : null);
    }
  }
  return out;
}

/**
 * Parse a `digest:last-sent:v1:<userId>:<variant>` JSON string into its numeric
 * `sentAt` timestamp, or null on miss/malformed payload.
 *
 * @param {unknown} raw
 * @returns {number | null}
 */
export function parseLastSentAtRaw(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed?.sentAt === 'number' ? parsed.sentAt : null;
  } catch {
    return null;
  }
}

/**
 * Parse a `relay:digest-trial:<userId>` cached value (`"none"` sentinel or JSON
 * `{ startedAt, endsAt }`).
 *
 * @param {unknown} raw
 * @returns {{ hit: boolean, digestTrialStartedAt: number | null, digestTrialEndsAt: number | null }}
 */
export function parseTrialCacheValue(raw) {
  if (raw === 'none') return { hit: true, digestTrialStartedAt: null, digestTrialEndsAt: null };
  if (typeof raw !== 'string') return { hit: false, digestTrialStartedAt: null, digestTrialEndsAt: null };
  try {
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.startedAt === 'number' &&
      typeof parsed.endsAt === 'number'
    ) {
      return {
        hit: true,
        digestTrialStartedAt: parsed.startedAt,
        digestTrialEndsAt: parsed.endsAt,
      };
    }
  } catch { /* treat malformed cache entry as miss */ }
  return { hit: false, digestTrialStartedAt: null, digestTrialEndsAt: null };
}

/**
 * Shared parser for cached `relay:entitlement:<userId>` + `relay:digest-trial:<userId>`
 * pairs. Paid tiers (`tier >= 1`) resolve immediately; free/tier-0 accounts
 * require an explicit trial cache hit (including `"none"` sentinel) so an
 * uncached trial key falls through to Convex.
 *
 * @param {unknown} cachedTier
 * @param {unknown} cachedTrial
 * @returns {{ tier: number, digestTrialStartedAt: number | null, digestTrialEndsAt: number | null } | null}
 */
export function parseCachedDigestAccessRecord(cachedTier, cachedTrial) {
  const tierNum = cachedTier !== null && cachedTier !== undefined ? Number(cachedTier) : NaN;
  if (Number.isFinite(tierNum) && tierNum >= 1) {
    return {
      tier: tierNum,
      digestTrialStartedAt: null,
      digestTrialEndsAt: null,
    };
  }
  const trialParsed = parseTrialCacheValue(cachedTrial);
  if (Number.isFinite(tierNum) && trialParsed.hit) {
    return {
      tier: tierNum,
      digestTrialStartedAt: trialParsed.digestTrialStartedAt,
      digestTrialEndsAt: trialParsed.digestTrialEndsAt,
    };
  }
  return null;
}

/**
 * Prefetch `digest:last-sent:v1:*` and `relay:entitlement:*` / `relay:digest-trial:*`
 * keys for all non-brief-only rules in one chunked MGET. Leaves caches untouched
 * when `mgetStrings` returns null or throws so per-key fallbacks stay intact.
 * Returns the users whose access keys were read and did not yield a record
 * (empty when the MGET failed).
 *
 * @param {Array<[string, Array<{ userId?: string, variant?: string, briefOnly?: boolean }>]>} groupedRules
 * @param {{
 *   mgetStrings: (keys: string[], timeoutMs?: number) => Promise<Map<string, string | null> | null>,
 *   lastSentCache: Map<string, number | null>,
 *   accessCache: Map<string, { tier: number, digestTrialStartedAt: number | null, digestTrialEndsAt: number | null }>,
 *   timeoutMs?: number,
 * }} deps
 */
export async function prefetchLastSentAndAccess(groupedRules, {
  mgetStrings,
  lastSentCache,
  accessCache,
  timeoutMs = 5_000,
}) {
  const lastSentKeys = [];
  const accessUserIds = [];
  for (const [userId, candidates] of groupedRules) {
    const allBriefOnly = candidates.every((r) => r.briefOnly);
    if (!allBriefOnly && !accessCache.has(userId)) {
      accessUserIds.push(userId);
    }
    for (const rule of candidates) {
      if (!rule.briefOnly && rule.userId && rule.variant) {
        const key = `digest:last-sent:v1:${rule.userId}:${rule.variant}`;
        if (!lastSentCache.has(key)) lastSentKeys.push(key);
      }
    }
  }
  const allKeys = [
    ...lastSentKeys,
    ...accessUserIds.flatMap((id) => [`relay:entitlement:${id}`, `relay:digest-trial:${id}`]),
  ];
  const accessMisses = new Set();
  if (allKeys.length === 0) return accessMisses;

  try {
    const values = await mgetStrings(allKeys, timeoutMs);
    if (!values) return accessMisses;

    for (const key of lastSentKeys) {
      lastSentCache.set(key, parseLastSentAtRaw(values.get(key) ?? null));
    }
    for (const userId of accessUserIds) {
      const record = parseCachedDigestAccessRecord(
        values.get(`relay:entitlement:${userId}`) ?? null,
        values.get(`relay:digest-trial:${userId}`) ?? null,
      );
      if (record) accessCache.set(userId, record);
      else accessMisses.add(userId);
    }
  } catch { /* best-effort prefetch — per-key fallbacks remain intact */ }
  return accessMisses;
}

/**
 * Resolve access for every non-brief-only user the prefetch left uncached,
 * ACCESS_LOOKUP_CONCURRENCY at a time. `lookup` caches what it resolves and
 * returns null, without rejecting, for an unknown tier. Returns the unknown
 * users: they stay uncached so the send pass retries them, and the caller must
 * not look them up again before composing (an outage would cost twice).
 *
 * @param {Array<[string, Array<{ briefOnly?: boolean }>]>} groupedRules
 * @param {{
 *   accessCache: Map<string, unknown>,
 *   accessMisses: Set<string>,
 *   lookup: (userId: string, opts: { skipCache: boolean }) => Promise<unknown>,
 * }} deps
 * @returns {Promise<Set<string>>}
 */
export async function resolveUncachedAccess(groupedRules, { accessCache, accessMisses, lookup }) {
  const userIds = groupedRules
    .filter(([userId, candidates]) => !accessCache.has(userId) && !candidates.every((r) => r.briefOnly))
    .map(([userId]) => userId);
  const unknown = new Set();
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(ACCESS_LOOKUP_CONCURRENCY, userIds.length) }, async () => {
    while (next < userIds.length) {
      const userId = userIds[next++];
      if (!await lookup(userId, { skipCache: accessMisses.has(userId) })) unknown.add(userId);
    }
  }));
  return unknown;
}

/**
 * Prefetch U5 cooldown delivered-log rows for one user via chunked MGET with
 * single-round-trip fail-open semantics. Always returns a Map: on null return
 * or thrown error from `mgetStrings`, logs one warning and returns an empty Map
 * so the caller treats every (channel, cluster) tuple as no prior delivery
 * instead of triggering up to 60 sequential single-key Redis GETs.
 *
 * @param {readonly string[]} cooldownKeys
 * @param {(keys: string[], timeoutMs?: number) => Promise<Map<string, string | null> | null>} mgetStrings
 * @param {{ userId: string, timeoutMs?: number, warn?: (msg: string) => void }} opts
 * @returns {Promise<Map<string, string | null>>}
 */
export async function prefetchCooldownRowsFailOpen(
  cooldownKeys,
  mgetStrings,
  { userId, timeoutMs = 5_000, warn = console.warn } = {},
) {
  if (!Array.isArray(cooldownKeys) || cooldownKeys.length === 0) return new Map();
  try {
    const rows = await mgetStrings(cooldownKeys, timeoutMs);
    if (rows !== null) return rows;
    warn(
      `[digest] U5 cooldown: MGET failed for user=${userId}: pipeline returned null — treating as no prior delivery`,
    );
    return new Map();
  } catch (err) {
    warn(
      `[digest] U5 cooldown: MGET failed for user=${userId}: ${err?.message ?? err} — treating as no prior delivery`,
    );
    return new Map();
  }
}

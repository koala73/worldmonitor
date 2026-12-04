import type {
  IntelligenceServiceHandler,
  ServerContext,
  GetIntelTimelineRequest,
  GetIntelTimelineResponse,
} from '../../../../src/generated/server/worldmonitor/intelligence/v1/service_server';
import { ApiError, ValidationError } from '../../../../src/generated/server/worldmonitor/intelligence/v1/service_server';
import {
  intelHistoryTimeline,
  resolveLimit,
} from '../../../_shared/intel-history-client';
import { cacheSuccessfulHistoryRead, opaqueCacheKey, validateHistoryScope } from '../../../_shared/intel-history-contract';
import type { ValidatedHistoryScope } from '../../../_shared/intel-history-contract';
import { MAX_REGION_COUNTRIES, mergeRegionalTimeline, resolveRegion, suggestSubRegions } from '../../../_shared/regional-timeline';
import { cachedFetchJsonWithMeta } from '../../../_shared/redis';
import { checkScopedRateLimit, readTrustedRateLimitPrincipal } from '../../../_shared/rate-limit';
import { getClientRateLimitKey } from '../../../_shared/client-ip';

/** Server-side default when the request omits `limit`. */
const DEFAULT_LIMIT = 50;

/** Hard cap — TIMELINE_MAX_LIMIT in convex/intelHistory.ts. */
const MAX_LIMIT = 200;

/** One regional snapshot is served for this long; every country in it is read together. */
const REGION_CACHE_TTL_SECONDS = 10 * 60;

/**
 * Regional cache misses each caller may cause per minute. A miss reads every
 * member country (up to MAX_REGION_COUNTRIES, 22 for the largest readable
 * region), so 5 misses cost at most ~110 country reads: within the route's
 * 120/min single-read policy (ENDPOINT_RATE_POLICIES), which counts a region
 * request once. Cache hits are free, so repeated region reads are not charged.
 */
const REGION_MISS_SCOPE = 'intel-timeline:region-miss';
const REGION_MISSES_PER_CALLER = 5;
const REGION_MISS_WINDOW = '60 s';

class RegionBudgetRefusal extends ApiError {
  constructor() {
    super(429, 'Too many regional timeline reads; retry shortly or narrow to a country', '');
    this.name = 'RegionBudgetRefusal';
  }
}

/** Budget key: the gateway-stamped principal when present, else the client IP. */
function regionCaller(request: Request): string {
  const principal = readTrustedRateLimitPrincipal(request.headers);
  if (principal.principalUserId) return `principal:${principal.principalScope ?? 'session'}:${principal.principalUserId}`;
  return `ip:${getClientRateLimitKey(request)}`;
}

const outage = (): GetIntelTimelineResponse => ({ records: [], partial: false, upstreamUnavailable: true, nextCursor: '' });

/** Read every member country now and merge them into one newest-first page. */
async function readRegion(
  scope: ValidatedHistoryScope,
  countries: string[],
  limit: number,
): Promise<GetIntelTimelineResponse> {
  // Read Convex directly, not through each country's 30-minute success cache:
  // pages of different ages would leave one country's latest events missing
  // from a feed that shows its neighbours' (an undetectable hole). The merged
  // result is cached instead, so a snapshot is internally consistent.
  const results = await Promise.all(countries.map(async (country) => ({
    country,
    page: await intelHistoryTimeline({ ...scope, country, limit, cursor: '' }),
  })));
  // Every country failing is an outage; a partial outage degrades to the rest
  // but is flagged upstreamUnavailable, which keeps it out of both this cache
  // and the gateway's (see cache-contract.ts).
  const live = results.filter((r): r is { country: string; page: NonNullable<typeof r.page> } => !!r.page);
  if (live.length === 0) return outage();
  // Merge uncapped, then cut: only eligible records past `limit` mean truncation
  // (duplicates and out-of-region rows dropped by the merge do not).
  const eligible = mergeRegionalTimeline(
    live.map((r) => ({ country: r.country, records: r.page.records })),
    new Set(countries),
    Number.MAX_SAFE_INTEGER,
  );
  const records = eligible.slice(0, limit);
  const truncated = eligible.length > limit
    || live.some((r) => r.page.partial || r.page.nextCursor !== '');
  return {
    records,
    partial: truncated || live.length < results.length,
    upstreamUnavailable: live.length < results.length,
    nextCursor: '',
  };
}

/**
 * Region-scoped read: one bounded timeline query per member country, merged
 * newest-first, so neighbouring countries' events interleave in one feed.
 * Region reads are a single page (no cursor): per-country cursors cannot be
 * folded into one opaque cursor, so `partial` tells the caller to narrow the
 * window with `from`/`to` instead.
 */
async function getRegionalTimeline(
  ctx: ServerContext,
  req: GetIntelTimelineRequest,
  scope: ValidatedHistoryScope,
  region: string,
  limit: number,
): Promise<GetIntelTimelineResponse> {
  if (scope.country) {
    throw new ValidationError([{ field: 'region', description: 'region cannot be combined with country' }]);
  }
  if (req.cursor) {
    throw new ValidationError([{ field: 'cursor', description: 'cursor is not supported with region; narrow with from/to' }]);
  }
  const resolved = resolveRegion(region);
  if (!resolved) {
    throw new ValidationError([{ field: 'region', description: `Unknown region "${region}"` }]);
  }
  const { id, countries } = resolved;
  if (countries.length > MAX_REGION_COUNTRIES) {
    const hints = suggestSubRegions(countries);
    throw new ValidationError([{
      field: 'region',
      description: `region has ${countries.length} countries (max ${MAX_REGION_COUNTRIES}); use a UN M49 sub-region`
        + (hints.length > 0 ? ` such as ${hints.join(', ')}` : ''),
    }]);
  }
  const key = await opaqueCacheKey('timeline-region', {
    region: id, domain: scope.domain, from: scope.from, to: scope.to, limit,
  });
  const caller = regionCaller(ctx.request);
  try {
    const { data } = await cachedFetchJsonWithMeta<GetIntelTimelineResponse>(
      key,
      REGION_CACHE_TTL_SECONDS,
      async () => {
        // Charged only on a miss, before any Convex read. A limiter that could
        // not decide does not refuse.
        // Redis-degraded scoped limits intentionally stay availability-first here:
        // a self-hosted Redis 6 (no Lua, no EXPIRE NX) or a deployment without
        // Upstash is degraded on every call, so refusing would switch region
        // reads off there for good. The route's own 120/min limit, which also
        // stays availability-first, still caps requests.
        const budget = await checkScopedRateLimit(REGION_MISS_SCOPE, REGION_MISSES_PER_CALLER, REGION_MISS_WINDOW, caller);
        if (!budget.allowed && !budget.degraded) throw new RegionBudgetRefusal();
        return readRegion(scope, countries, limit);
      },
      0,
      {
        // Degraded results (upstreamUnavailable) are returned but never stored,
        // and a failure arms no shared backoff for other callers.
        cacheFailures: false,
        timeoutMs: 12_000,
        isCallerLocalError: (error) => error instanceof RegionBudgetRefusal,
      },
    );
    return data ?? outage();
  } catch (error) {
    if (error instanceof RegionBudgetRefusal) throw error;
    return outage();
  }
}

/**
 * GetIntelTimeline handler.
 *
 * Reverse-chronological read of the durable history store. No embedding and no
 * ranking, so unlike its two siblings this route spends nothing per request
 * beyond one Convex query.
 *
 * SCOPE IS MANDATORY. `domain` and `country` are the two indexed scopes on the
 * table; an unscoped read has no index to serve it and Convex throws, which
 * this layer could only report as an outage. Rejecting it here with a 400
 * (ValidationError naming `domain`, so MCP callers get Invalid params) tells the caller their
 * request was wrong instead of blaming the backend. buf.validate cannot
 * express "at least one of", so the check lives in code.
 *
 * A store failure returns an empty result with `upstreamUnavailable: true`
 * rather than a 5xx, so the gateway does not cache an empty timeline for the
 * slow tier's TTL. Premium-gated at the gateway via PREMIUM_RPC_PATHS +
 * ENDPOINT_ENTITLEMENTS.
 */
export const getIntelTimeline: IntelligenceServiceHandler['getIntelTimeline'] = async (
  ctx: ServerContext,
  req: GetIntelTimelineRequest,
): Promise<GetIntelTimelineResponse> => {
  // Normalize BEFORE the scope check: a whitespace-only country would
  // otherwise satisfy "at least one scope" and then match nothing.
  const scope = validateHistoryScope(req, MAX_LIMIT);
  const { domain, country } = scope;
  // The gateway's proto pattern already admits only lowercase slugs; folding
  // here is defensive, for in-process callers that skip the gateway.
  const region = typeof req.region === 'string' ? req.region.trim().toLowerCase() : '';
  if (!domain && !country && !region) {
    throw new ValidationError([{ field: 'domain', description: 'At least one of domain or country, or a region, is required' }]);
  }

  const limit = resolveLimit(scope.limit, DEFAULT_LIMIT, MAX_LIMIT);
  if (region) return getRegionalTimeline(ctx, req, scope, region, limit);
  const cursor = req.cursor ?? '';
  if (typeof cursor !== 'string' || cursor.length > 4096) {
    throw new ValidationError([{ field: 'cursor', description: 'cursor must be a string of at most 4096 characters' }]);
  }
  const result = await cacheSuccessfulHistoryRead('timeline-page', {
    domain, country, from: scope.from, to: scope.to, limit, cursor,
  }, () => intelHistoryTimeline({ ...scope, limit, cursor }));
  if (!result) {
    return { records: [], partial: false, upstreamUnavailable: true, nextCursor: '' };
  }

  return { records: result.records, partial: result.partial, upstreamUnavailable: false, nextCursor: result.nextCursor };
};

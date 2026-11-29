import type {
  IntelligenceServiceHandler,
  ServerContext,
  GetIntelTimelineRequest,
  GetIntelTimelineResponse,
} from '../../../../src/generated/server/worldmonitor/intelligence/v1/service_server';
import { ValidationError } from '../../../../src/generated/server/worldmonitor/intelligence/v1/service_server';
import {
  intelHistoryTimeline,
  resolveLimit,
} from '../../../_shared/intel-history-client';
import { cacheSuccessfulHistoryRead, validateHistoryScope } from '../../../_shared/intel-history-contract';
import type { ValidatedHistoryScope } from '../../../_shared/intel-history-contract';
import { MAX_REGION_COUNTRIES, mergeRegionalTimeline, resolveRegionCountries } from '../../../_shared/regional-timeline';

/** Server-side default when the request omits `limit`. */
const DEFAULT_LIMIT = 50;

/** Hard cap — TIMELINE_MAX_LIMIT in convex/intelHistory.ts. */
const MAX_LIMIT = 200;

/**
 * Region-scoped read: one bounded timeline query per member country, merged
 * newest-first, so neighbouring countries' events interleave in one feed.
 * Region reads are a single page (no cursor): per-country cursors cannot be
 * folded into one opaque cursor, so `partial` tells the caller to narrow the
 * window with `from`/`to` instead.
 */
async function getRegionalTimeline(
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
  const countries = resolveRegionCountries(region);
  if (!countries) {
    throw new ValidationError([{ field: 'region', description: `Unknown region "${region}"` }]);
  }
  if (countries.length > MAX_REGION_COUNTRIES) {
    throw new ValidationError([{
      field: 'region',
      description: `region has ${countries.length} countries (max ${MAX_REGION_COUNTRIES}); use a sub-region such as western-africa or eastern-africa`,
    }]);
  }
  const results = await Promise.all(countries.map(async (country) => {
    const page = await cacheSuccessfulHistoryRead('timeline-page', {
      domain: scope.domain, country, from: scope.from, to: scope.to, limit, cursor: '',
    }, () => intelHistoryTimeline({ ...scope, country, limit, cursor: '' }));
    return { country, page };
  }));
  // Every country failing is an outage; a partial outage degrades to the rest
  // but is flagged upstreamUnavailable so the gateway does not cache the
  // degraded feed for the slow tier's TTL (see cache-contract.ts).
  if (results.every((r) => !r.page)) {
    return { records: [], partial: false, upstreamUnavailable: true, nextCursor: '' };
  }
  const live = results.filter((r): r is { country: string; page: NonNullable<typeof r.page> } => !!r.page);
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
  _ctx: ServerContext,
  req: GetIntelTimelineRequest,
): Promise<GetIntelTimelineResponse> => {
  // Normalize BEFORE the scope check: a whitespace-only country would
  // otherwise satisfy "at least one scope" and then match nothing.
  const scope = validateHistoryScope(req, MAX_LIMIT);
  const { domain, country } = scope;
  const region = typeof req.region === 'string' ? req.region.trim().toLowerCase() : '';
  if (!domain && !country && !region) {
    throw new ValidationError([{ field: 'domain', description: 'At least one of domain or country, or a region, is required' }]);
  }

  const limit = resolveLimit(scope.limit, DEFAULT_LIMIT, MAX_LIMIT);
  if (region) return getRegionalTimeline(req, scope, region, limit);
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

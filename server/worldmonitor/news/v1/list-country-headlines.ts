import type {
  CountryHeadline,
  ListCountryHeadlinesRequest,
  ListCountryHeadlinesResponse,
  ServerContext,
} from '../../../../src/generated/server/worldmonitor/news/v1/service_server';
import { readRevokedUrlSet } from '../../../_shared/digest-revocations';
import { REDIS_PIPELINE_TIMEOUT_MS, runRedisPipeline } from '../../../_shared/redis';
import { markNoCacheResponse } from '../../../_shared/response-headers';
import { getUsageScope } from '../../../_shared/usage';
import { sha256Hex } from '../../../_shared/hash';
import { COUNTRY_HEADLINE_POOL_SCRIPT } from '../../../../shared/country-headline-pool-script.mjs';
import { countryMentionTerms, mentionsCountry } from '../../../../shared/country-mention.js';
import { publisherFamilyFor } from '../../../../shared/publisher-families.js';
import { isVerifiableArticleUrl } from '../../../../shared/article-url.js';
import { INTEL_SOURCES, isLinkAggregatorFeed, isServerFeedReachableForLanguage, VARIANT_FEEDS } from './_feeds';
import { FUTURE_DATE_TOLERANCE_MS, feedRowsWithCountryItems, readFeedBatch, resolveMaxAgeMs, rssFeedCacheKey, rssFeedCountryCacheKey } from './_rss-cache';

const HEADLINE_LIMIT = 5;
// Every request selects from the same feed rows, so one compressed pool serves
// them all. Each request checks it against the feeds' current version (see
// shared/country-headline-pool-script.mjs), so it is never older than they are.
const POOL_CACHE_KEY = 'news:country-headline-pool:v2';
// Cleanup only: a pool is unusable once any feed is written, and every feed is
// rewritten or expires within the hour.
const POOL_TTL_SECONDS = 3600;
const POOL_VERSION_LENGTH = 40;
// Time a stalled pool read may take. The feed read gets what is left of one
// pipeline timeout, so both together end when the feed read alone used to.
const POOL_READ_TIMEOUT_MS = 1_000;
// Longer than the pool read, the feed read and the decoding together.
const POOL_JOIN_MS = 10_000;

/** One validated feed row, in feed order. `rawLink` is 0 when it equals `link`. */
type PoolRow = [source: string, title: string, link: string, publishedAt: number, rawLink: string | 0, submitted: 0 | 1];
interface Pool {
  feedTotal: number;
  feedCached: number;
  rows: PoolRow[];
}

let held: { version: string; pool: Pool } | null = null;
let pendingPool: { read: Promise<Pool>; startedAt: number } | null = null;

export function __resetCountryHeadlinePoolForTests(): void {
  held = null;
  pendingPool = null;
}

// Age cutoff, future tolerance, revocations and duplicate links depend on the
// request, so the handler applies them to the pool.
function poolRow(value: unknown, source: string, cutoff: number, submitted: 0 | 1): PoolRow | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  if (row.source !== source || typeof row.title !== 'string' || typeof row.link !== 'string') return null;
  const publisher = row.originPublisherTrusted === true
    ? (typeof row.originPublisher === 'string' ? row.originPublisher.trim() : '')
    : source;
  if (!publisher || publisher.length > 200) return null;
  const title = row.title.replace(/\s+/g, ' ').trim();
  if (!title || title.length > 1000 || title.includes('**') || row.link.length > 2048) return null;
  if (typeof row.publishedAt !== 'number' || !Number.isFinite(row.publishedAt)
    || row.publishedAt <= 0 || row.publishedAt < cutoff) return null;
  try {
    const url = new URL(row.link);
    if (!isVerifiableArticleUrl(url.href) || url.username || url.password) return null;
    return [publisher, title, url.href, row.publishedAt, url.href === row.link ? 0 : row.link, submitted];
  } catch {
    return null;
  }
}

async function encodePool(pool: Pool): Promise<string> {
  const stream = new Response(JSON.stringify(pool)).body!.pipeThrough(new CompressionStream('gzip'));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

async function decodePool(encoded: string): Promise<Pool | null> {
  try {
    const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
    const stream = new Response(bytes).body!.pipeThrough(new DecompressionStream('gzip'));
    const pool = await new Response(stream).json() as Pool;
    return Array.isArray(pool?.rows) ? pool : null;
  } catch {
    return null;
  }
}

async function storePool(version: string, pool: Pool): Promise<void> {
  try {
    await runRedisPipeline([['SET', POOL_CACHE_KEY, version + await encodePool(pool), 'EX', POOL_TTL_SECONDS]]);
  } catch (error) {
    // sentry-coverage-ok: the pool is an optional cache; without it the next
    // request reads the feeds again.
    console.warn('[country-headlines] pool not stored:', error instanceof Error ? error.message : error);
  }
}

function countryFeeds() {
  const reachable = [...Object.values(VARIANT_FEEDS.full ?? {}).flat(), ...INTEL_SOURCES]
    .filter(feed => isServerFeedReachableForLanguage(feed, 'en'));
  // Link-sharing feeds go last, so a submitted link never claims an article from its publisher's own feed.
  const linkSharing = new Set(reachable.filter(isLinkAggregatorFeed));
  return { feeds: [...reachable.filter(feed => !linkSharing.has(feed)), ...linkSharing], linkSharing };
}

async function loadPool(): Promise<Pool> {
  const { feeds, linkSharing } = countryFeeds();
  const keys = [...new Set(feeds.flatMap(feed => [rssFeedCacheKey('full', feed.url), rssFeedCountryCacheKey('full', feed.url)]))];
  // Pool rows carry the feed's name and kind, so any change to the list counts.
  const listId = await sha256Hex(JSON.stringify([resolveMaxAgeMs(), feeds.map(feed => [feed.name, feed.url, linkSharing.has(feed)])]));
  const startedAt = performance.now();
  // The version is read before the feeds: a feed written in between leaves the
  // pool with an older version, which no later request accepts.
  const [reply] = await runRedisPipeline(
    [['EVAL', COUNTRY_HEADLINE_POOL_SCRIPT, keys.length + 1, POOL_CACHE_KEY, ...keys, held?.version ?? '', listId]],
    false, POOL_READ_TIMEOUT_MS);
  const [version, present, stored] = (Array.isArray(reply?.result) ? reply.result : []) as [string?, number?, string?];
  if (version && held?.version === version) return held.pool;
  if (version && stored) {
    const pool = await decodePool(stored.slice(POOL_VERSION_LENGTH));
    if (pool) {
      held = { version, pool };
      return pool;
    }
  }

  const pool: Pool = { feedTotal: feeds.length, feedCached: 0, rows: [] };
  let readFailed = false;
  const markFailed = () => { readFailed = true; };
  // Drops only rows too old for every caller: one that joined this read started up to POOL_JOIN_MS ago.
  const cutoff = Date.now() - resolveMaxAgeMs() - POOL_JOIN_MS;
  const cached = await readFeedBatch(
    keys, markFailed, markFailed, Math.max(1, REDIS_PIPELINE_TIMEOUT_MS - (performance.now() - startedAt)));
  for (const feed of feeds) {
    const entry = cached.get(rssFeedCacheKey('full', feed.url));
    if (!entry || typeof entry !== 'object' || !('items' in entry) || !Array.isArray(entry.items)) continue;
    pool.feedCached++;
    const rows = feedRowsWithCountryItems(entry as { items: unknown[] }, cached.get(rssFeedCountryCacheKey('full', feed.url)));
    for (const value of rows) {
      const row = poolRow(value, feed.name, cutoff, linkSharing.has(feed) ? 1 : 0);
      if (row) pool.rows.push(row);
    }
  }
  // A feed that is simply absent is part of the version, so a partial pool is
  // reused, as partial, until that feed is written. A failed or damaged read is not.
  // Nor is one that found an entry the version recorded as absent: once that
  // entry expired, the version would match again without it.
  if (version && !readFailed && pool.rows.length > 0 && cached.size === present) {
    held = { version, pool };
    // After the response: a stalled write must not hold it.
    const write = storePool(version, pool);
    getUsageScope()?.ctx?.waitUntil(write);
  }
  return pool;
}

/** One pool read shared by concurrent callers. */
function readPool(): Promise<Pool> {
  const now = Date.now();
  // A read abandoned with its request must not hold every later caller.
  if (pendingPool && now - pendingPool.startedAt < POOL_JOIN_MS) return pendingPool.read;
  const read = loadPool().finally(() => {
    if (pendingPool?.read === read) pendingPool = null;
  });
  pendingPool = { read, startedAt: now };
  return read;
}

export async function listCountryHeadlines(
  ctx: ServerContext,
  req: ListCountryHeadlinesRequest,
): Promise<ListCountryHeadlinesResponse> {
  const codes = [...new Set(req.countryCodes.map(code => code.trim().toUpperCase()).filter(code => /^[A-Z]{2}$/.test(code)))].slice(0, 250);
  const now = Date.now();
  const response: ListCountryHeadlinesResponse = {
    countries: {}, state: 'unavailable', feedTotal: 0, feedCached: 0, readAt: new Date(now).toISOString(),
  };
  if (codes.length === 0) {
    response.feedTotal = countryFeeds().feeds.length;
    return response;
  }
  const [pool, revoked] = await Promise.all([readPool(), readRevokedUrlSet()]);
  response.feedTotal = pool.feedTotal;
  if (!revoked.readable) {
    markNoCacheResponse(ctx.request);
    return response;
  }
  response.feedCached = pool.feedCached;
  const cutoff = now - resolveMaxAgeMs();
  const items: CountryHeadline[] = [];
  const seen = new Set<string>();
  const submittedLinks = new Set<string>();
  for (const [source, title, link, publishedAt, rawLink, submitted] of pool.rows) {
    if (publishedAt < cutoff || publishedAt > now + FUTURE_DATE_TOLERANCE_MS
      || revoked.urls.has(link) || (rawLink !== 0 && revoked.urls.has(rawLink)) || seen.has(link)) continue;
    seen.add(link);
    if (submitted) submittedLinks.add(link);
    items.push({ source, title, link, publishedAt });
  }
  items.sort((a, b) => b.publishedAt - a.publishedAt || a.link.localeCompare(b.link));
  for (const code of codes) {
    const terms = countryMentionTerms(code);
    const matches = items.filter(item => mentionsCountry(item.title, terms));
    const families = new Set<string>();
    const first: CountryHeadline[] = [];
    const rest: CountryHeadline[] = [];
    const submitted: CountryHeadline[] = [];
    for (const item of matches) {
      if (submittedLinks.has(item.link)) {
        submitted.push(item);
        continue;
      }
      const family = publisherFamilyFor(item.source);
      if (families.has(family)) rest.push(item);
      else {
        families.add(family);
        first.push(item);
      }
    }
    const selected = [...first, ...rest, ...submitted].slice(0, HEADLINE_LIMIT);
    if (selected.length) response.countries[code] = { items: selected };
  }
  response.state = response.feedCached === response.feedTotal ? 'complete' : response.feedCached > 0 ? 'partial' : 'unavailable';
  if (response.state !== 'complete') markNoCacheResponse(ctx.request);
  return response;
}

import type {
  CountryHeadline,
  ListCountryHeadlinesRequest,
  ListCountryHeadlinesResponse,
  ServerContext,
} from '../../../../src/generated/server/worldmonitor/news/v1/service_server';
import { readRevokedUrlSet } from '../../../_shared/digest-revocations';
import { runRedisPipeline } from '../../../_shared/redis';
import { markNoCacheResponse } from '../../../_shared/response-headers';
import { countryMentionTerms, mentionsCountry } from '../../../../shared/country-mention.js';
import { publisherFamilyFor } from '../../../../shared/publisher-families.js';
import { isVerifiableArticleUrl } from '../../../../shared/article-url.js';
import { INTEL_SOURCES, isLinkAggregatorFeed, isServerFeedReachableForLanguage, VARIANT_FEEDS } from './_feeds';
import { FUTURE_DATE_TOLERANCE_MS, feedRowsWithCountryItems, readFeedBatch, resolveMaxAgeMs, rssFeedCacheKey, rssFeedCountryCacheKey } from './_rss-cache';

const HEADLINE_LIMIT = 5;
// Every request selects from the same feed rows, so one compressed pool serves
// them all. Its age bounds how far behind the feed caches a response can be.
const POOL_CACHE_KEY = 'news:country-headline-pool:v1';
const POOL_TTL_SECONDS = 180;
// A stalled pool read or write must not add a whole pipeline timeout to a request.
const POOL_IO_TIMEOUT_MS = 2_000;
// Longer than a pool read, a full feed read and a pool write can take.
const POOL_JOIN_MS = 20_000;

/** One validated feed row, in feed order. `rawLink` is 0 when it equals `link`. */
type PoolRow = [source: string, title: string, link: string, publishedAt: number, rawLink: string | 0, submitted: 0 | 1];
interface Pool {
  readAt: number;
  feedTotal: number;
  feedCached: number;
  rows: PoolRow[];
}

let pooled: Pool | null = null;
let pendingPool: { read: Promise<Pool>; startedAt: number } | null = null;

export function __resetCountryHeadlinePoolForTests(): void {
  pooled = null;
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

async function decodePool(encoded: unknown): Promise<Pool | null> {
  if (typeof encoded !== 'string') return null;
  try {
    const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
    const stream = new Response(bytes).body!.pipeThrough(new DecompressionStream('gzip'));
    const pool = await new Response(stream).json() as Pool;
    return Array.isArray(pool?.rows) && Date.now() - pool.readAt < POOL_TTL_SECONDS * 1000 ? pool : null;
  } catch {
    return null;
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
  // A failed read returns no result, which falls through to a full read.
  const [stored] = await runRedisPipeline([['GET', POOL_CACHE_KEY]], false, POOL_IO_TIMEOUT_MS);
  const shared = await decodePool(stored?.result);
  // A pool from a deployment with another feed list is read again.
  if (shared?.feedTotal === feeds.length) return (pooled = shared);

  const pool: Pool = { readAt: Date.now(), feedTotal: feeds.length, feedCached: 0, rows: [] };
  const keys = [...new Set(feeds.flatMap(feed => [rssFeedCacheKey('full', feed.url), rssFeedCountryCacheKey('full', feed.url)]))];
  let readFailed = false;
  const markFailed = () => { readFailed = true; };
  const cached = await readFeedBatch(keys, markFailed, markFailed);
  // Drops only rows too old for every caller: one that joined this read started up to POOL_JOIN_MS ago.
  const cutoff = pool.readAt - resolveMaxAgeMs() - POOL_JOIN_MS;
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
  // Only a whole read is reused; anything less is read again by the next request.
  // The desktop sidecar has no pipeline, so it keeps reading the feeds.
  if (process.env.LOCAL_API_MODE !== 'tauri-sidecar'
    && !readFailed && pool.feedCached === pool.feedTotal && pool.rows.length > 0) {
    try {
      const [written] = await runRedisPipeline(
        [['SET', POOL_CACHE_KEY, await encodePool(pool), 'EX', POOL_TTL_SECONDS]], false, POOL_IO_TIMEOUT_MS);
      // A failed write keeps nothing on this instance either.
      if (written?.result === 'OK') pooled = pool;
    } catch (error) {
      // sentry-coverage-ok: the pool is an optional cache; this request still
      // serves the rows it read, and the next request reads the feeds again.
      console.warn('[country-headlines] pool not stored:', error instanceof Error ? error.message : error);
    }
  }
  return pool;
}

/** The pool this instance holds, else one read shared by concurrent callers. */
function readPool(): Promise<Pool> {
  const now = Date.now();
  if (pooled && now - pooled.readAt < POOL_TTL_SECONDS * 1000) return Promise.resolve(pooled);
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
  response.readAt = new Date(pool.readAt).toISOString();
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

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  FEED_REFRESH_AFTER_MS,
  fetchAndParseRss,
  isDueForRefresh,
  refreshFeedCache,
  type ParseResult,
  __testing__,
} from '../server/worldmonitor/news/v1/list-feed-digest';
import { feedRowsWithCountryItems, readFeedBatch, rssFeedCacheKey, rssFeedCountryCacheKey } from '../server/worldmonitor/news/v1/_rss-cache';
import { VARIANT_FEEDS } from '../server/worldmonitor/news/v1/_feeds';
import { __resetKeyPrefixCacheForTests, getCachedJson } from '../server/_shared/redis';
import { runWithUsageScope } from '../server/_shared/usage';
import { DigestLifecycle } from '../server/worldmonitor/news/v1/digest-lifecycle';
import { FeedReadMetrics } from '../server/worldmonitor/news/v1/_feed-read-metrics';
import { RSS_BROWSER_UA } from '../api/_rss-fetch-headers.js';
import { createRedisFetch, type FakeRedisState } from './helpers/fake-upstash-redis.mts';

const FEED = { name: 'Reuters World', url: 'https://feeds.example.org/world.xml' };
const VARIANT = 'full';
const KEY = rssFeedCacheKey(VARIANT, FEED.url);
const envKeys = ['RSS_FEED_COMPRESSION', 'RSS_FEED_COUNTRY_COMPRESSION', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'VERCEL_ENV', 'LOCAL_API_MODE', 'WS_RELAY_URL'] as const;
const oldEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
const originalFetch = globalThis.fetch;

const rss = (titles: string[]) => `<?xml version="1.0"?><rss><channel>${titles.map((title, i) => `<item>
  <title>${title}</title><link>https://feeds.example.org/story-${i}</link>
  <pubDate>${new Date(Date.now() - (i + 1) * 3_600_000).toUTCString()}</pubDate></item>`).join('')}</channel></rss>`;

type Upstream = (request: { headers: Headers }) => Response;
let redis: FakeRedisState;
let upstreamCalls: Headers[];

function install(upstream: Upstream, feed = FEED) {
  redis = createRedisFetch({});
  upstreamCalls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (new URL(href).host === 'redis.example') return redis.fetchImpl(input, init);
    if (href === feed.url) {
      const headers = new Headers(init?.headers);
      upstreamCalls.push(headers);
      return upstream({ headers });
    }
    throw new Error(`unexpected fetch ${href}`);
  }) as typeof fetch;
}

function seed(entry: ParseResult) {
  redis.redis.set(KEY, JSON.stringify(entry));
}

function cachedEntry(): ParseResult {
  return JSON.parse(redis.redis.get(KEY)!) as ParseResult;
}

async function parsed(titles: string[], extra: Partial<ParseResult> = {}): Promise<ParseResult> {
  return { ...__testing__.parseRssXml(rss(titles), FEED, VARIANT)!, ...extra };
}

beforeEach(() => {
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'token';
  delete process.env.RSS_FEED_COMPRESSION;
  delete process.env.RSS_FEED_COUNTRY_COMPRESSION;
  delete process.env.VERCEL_ENV;
  delete process.env.LOCAL_API_MODE;
  delete process.env.WS_RELAY_URL;
  __resetKeyPrefixCacheForTests();
});

afterEach(async () => {
  // A deadline-cut fetch probes its feed after the response; finish it on this test's fetch.
  await __testing__.settleFeedProbes();
  globalThis.fetch = originalFetch;
  for (const key of envKeys) {
    if (oldEnv[key] === undefined) delete process.env[key];
    else process.env[key] = oldEnv[key];
  }
  __resetKeyPrefixCacheForTests();
});

describe('digest feed read measurements', () => {
  it('reports nearest-rank stage timings and keeps the slowest read out of p95 for 20 samples', () => {
    const metrics = new FeedReadMetrics();
    for (let i = 20; i > 0; i--) {
      const timing = metrics.begin();
      timing.headersAt = timing.start + i;
      timing.bodyAt = timing.headersAt + 2;
      metrics.finish(timing, {});
      metrics.recordDecode(0.25, true);
    }
    const report = metrics.summary();
    assert.deepEqual(report.headers_ms, { n: 20, p50: 10, p95: 19, max: 20 });
    assert.deepEqual(report.body_json_ms, { n: 20, p50: 2, p95: 2, max: 2 });
    assert.equal(report.gzip_total_ms, 5);
  });

  it('counts overlapping depth and worker GETs per build without retaining feed identifiers', async () => {
    install(() => new Response(null, { status: 503 }));
    seed(await parsed(['Private headline']));
    const metrics = new FeedReadMetrics();
    const other = new FeedReadMetrics();
    const signal = AbortSignal.timeout(1000);
    const entry = { category: 'world', attemptId: 'world:0', feed: { ...FEED, depthUrl: FEED.url } };
    await Promise.all([
      __testing__.warmDepthFeeds([entry], VARIANT, signal, metrics),
      ...Array.from({ length: 20 }, () => fetchAndParseRss(FEED, VARIANT, signal, { metrics })),
      fetchAndParseRss(FEED, VARIANT, signal, { metrics: other }),
    ]);
    await fetchAndParseRss(FEED, VARIANT, signal, { metrics });
    const report = metrics.summary();
    assert.equal(other.summary().peak, 1);
    assert.equal(report.peak, 21);
    assert.deepEqual(report.in_flight_at_start, {
      '1-9': { reads: 10, timeouts: 0 }, '10-19': { reads: 10, timeouts: 0 },
      '20': { reads: 1, timeouts: 0 }, '21+': { reads: 1, timeouts: 0 },
    });
    assert.equal(report.headers_ms?.n, 22);
    assert.equal(report.body_json_ms?.n, 22);
    assert.equal(report.gzip_ms, null);
    assert.equal(upstreamCalls.length, 0);
    assert.doesNotMatch(JSON.stringify(report), /feeds\.example|Private headline|rss:feed/);
  });

  it('separates stalls before headers and in the body from errors and misses', async () => {
    const metrics = new FeedReadMetrics();
    const replies = [
      () => { throw new DOMException('slow', 'TimeoutError'); },
      () => new Response(new ReadableStream({ start(c) { c.error(new DOMException('slow', 'AbortError')); } })),
      () => new Response(null, { status: 503 }),
      () => Response.json({ result: null }),
    ];
    for (const reply of replies) {
      globalThis.fetch = async () => reply();
      const timing = metrics.begin();
      const value = await getCachedJson(KEY, false, timing);
      assert.equal(value, null);
      metrics.finish(timing, value);
    }
    const report = metrics.summary();
    assert.equal(report.peak, 1);
    assert.equal(report.headers_ms?.n, 3);
    assert.equal(report.body_json_ms?.n, 1);
    assert.equal(report.header_timeouts, 1);
    assert.equal(report.body_timeouts, 1);
    assert.equal(report.errors, 1);
    assert.equal(report.misses, 1);
    assert.deepEqual(report.in_flight_at_start['1-9'], { reads: 4, timeouts: 2 });
  });
});

describe('feed cache background refresh', () => {
  it('fetches a feed as the same browser the daily feed validation uses', async () => {
    install(({ headers }) => headers.get('user-agent') === RSS_BROWSER_UA
      ? new Response(rss(['Story']))
      : new Response('refused', { status: 502 }));
    const result = await fetchAndParseRss(FEED, VARIANT, AbortSignal.timeout(1000));
    assert.equal(result.items[0]?.title, 'Story');
  });

  it('sends a host that refuses browsers the headers the relay sends it', async () => {
    const feed = { name: 'Newsroom', url: 'https://newsroom.co.nz/feed/' };
    install(({ headers }) => /Chrome/.test(headers.get('user-agent') ?? '')
      ? new Response('<html>Checking your browser...</html>', { status: 403 })
      : new Response(rss(['Story'])), feed);
    const result = await fetchAndParseRss(feed, VARIANT, AbortSignal.timeout(1000));
    assert.equal(result.items[0]?.title, 'Story');
  });

  it('reads a BOM-less UTF-16 feed when only the relay can reach it', async () => {
    install(() => new Response(null, { status: 403 }));
    process.env.WS_RELAY_URL = 'https://relay.example';
    const origin = globalThis.fetch;
    const title = 'Tin tức Việt Nam';
    globalThis.fetch = (input, init) => String(input).startsWith('https://relay.example/')
      ? Promise.resolve(new Response(Buffer.from(rss([title]), 'utf16le'), {
        headers: { 'content-type': 'application/xml; charset=utf-16' },
      }))
      : origin(input, init);

    const result = await fetchAndParseRss(FEED, VARIANT, AbortSignal.timeout(1000));
    assert.equal(result.items[0]?.title, title);
  });

  it('reads UTF-8 that is mislabelled as ISO-8859-1, and still honors a correct legacy label', async () => {
    const title = 'à l’Alzheimer’s';
    for (const [bytes, charset] of [
      [Buffer.from(rss([title])), 'ISO-8859-1'],
      [Buffer.from(rss([title]).replaceAll('’', '\x92'), 'latin1'), 'windows-1252'],
    ] as const) {
      const feed = () => new Response(bytes, { headers: { 'content-type': `application/xml; charset=${charset}` } });
      install(feed);
      const direct = await fetchAndParseRss(FEED, VARIANT, AbortSignal.timeout(1000));
      assert.equal(direct.items[0]?.title, title, `direct ${charset}`);

      install(() => new Response(null, { status: 403 }));
      process.env.WS_RELAY_URL = 'https://relay.example';
      const origin = globalThis.fetch;
      globalThis.fetch = (input, init) => String(input).startsWith('https://relay.example/')
        ? Promise.resolve(feed())
        : origin(input, init);
      const relayed = await fetchAndParseRss(FEED, VARIANT, AbortSignal.timeout(1000));
      assert.equal(relayed.items[0]?.title, title, `relay ${charset}`);
      delete process.env.WS_RELAY_URL;
    }
  });

  it('cancels unread direct and relay error bodies without waiting for cleanup', async () => {
    const cancelled: string[] = [];
    const unavailable = (leg: string) => new Response(new ReadableStream<Uint8Array>({
      cancel() {
        cancelled.push(leg);
        return new Promise<void>(() => {});
      },
    }), { status: 503 });
    install(() => unavailable('direct'));
    process.env.WS_RELAY_URL = 'https://relay.example';
    const origin = globalThis.fetch;
    globalThis.fetch = async (input, init) =>
      String(input).startsWith('https://relay.example/') ? unavailable('relay') : origin(input, init);
    const entry = await parsed(['Healthy story'], { fetchedAt: Date.now() - 600_000 });
    seed(entry);
    const before = cachedEntry();
    assert.equal(await refreshFeedCache(FEED, VARIANT, entry), 'failed');
    assert.deepEqual(cancelled, ['direct', 'relay']);
    assert.deepEqual(cachedEntry(), before);
  });

  it('reads mixed entries, joins country rows and renews compressed parses across rollback', async () => {
    process.env.RSS_FEED_COMPRESSION = '1';
    const titles = Array.from({ length: 16 }, (_, i) => `Économie mondiale – 東京 ${i}`);
    install(({ headers }) => headers.has('if-none-match')
      ? new Response(null, { status: 304 })
      : new Response(rss(titles), { headers: { etag: '"v1"' } }));
    const fresh = await fetchAndParseRss(FEED, VARIANT, AbortSignal.timeout(1000));
    const packed = JSON.parse(redis.redis.get(KEY)!);
    assert.ok(packed.rssGzipV1);
    assert.equal(packed.parsedAt, fresh.parsedAt);
    const country = rssFeedCountryCacheKey(VARIANT, FEED.url);
    assert.ok(JSON.parse(redis.redis.get(country)!).items, 'feed compression alone leaves the pool plain');
    const plain = await parsed(['Another feed']);
    redis.redis.set(KEY + '2', JSON.stringify(plain));
    redis.redis.set(KEY + '3', JSON.stringify({ ...packed, rssGzipV1: 'broken' }));
    const batch = await readFeedBatch([KEY, country, KEY + '2', KEY + '3']);
    assert.deepEqual(batch.get(KEY + '2'), JSON.parse(JSON.stringify(plain)));
    assert.equal(batch.has(KEY + '3'), false);
    const entry = batch.get(KEY) as ParseResult;
    assert.deepEqual(feedRowsWithCountryItems(entry, batch.get(country)).map(row => (row as { title: string }).title), titles);
    assert.equal(await refreshFeedCache(FEED, VARIANT, entry), 'not-modified');
    assert.ok(JSON.parse(redis.redis.get(KEY)!).rssGzipV1);
    delete process.env.RSS_FEED_COMPRESSION;
    const metrics = new FeedReadMetrics();
    const cached = await fetchAndParseRss(FEED, VARIANT, AbortSignal.timeout(1000), { metrics });
    assert.equal(metrics.summary().gzip_ms?.n, 1);
    assert.equal(metrics.summary().invalid_gzip, 0);
    assert.deepEqual(cached.items, entry.items);
    assert.equal(upstreamCalls.length, 2);
    redis.redis.delete(`rss:feed-refresh-lock:v1:${VARIANT}:${FEED.url}`);
    assert.equal(await refreshFeedCache(FEED, VARIANT, cached), 'not-modified');
    assert.deepEqual(cachedEntry().items, entry.items);
    assert.equal(upstreamCalls[2]?.get('if-none-match'), '"v1"');
  });

  it('reads an independently compressed country pool after rollback and a 304', async () => {
    process.env.RSS_FEED_COUNTRY_COMPRESSION = '1';
    const titles = Array.from({ length: 16 }, (_, i) => `Économie mondiale – 東京 ${i}`);
    install(({ headers }) => headers.has('if-none-match')
      ? new Response(null, { status: 304 })
      : new Response(rss(titles), { headers: { etag: '"v1"' } }));
    const fresh = await fetchAndParseRss(FEED, VARIANT, AbortSignal.timeout(1000));
    const country = rssFeedCountryCacheKey(VARIANT, FEED.url);
    const stored = redis.redis.get(country)!;
    const packed = JSON.parse(stored);
    assert.ok(packed.rssGzipV1);
    assert.equal(packed.parsedAt, fresh.parsedAt);
    assert.deepEqual(cachedEntry().items, fresh.items);

    delete process.env.RSS_FEED_COUNTRY_COMPRESSION;
    assert.equal(await refreshFeedCache(FEED, VARIANT, fresh), 'not-modified');
    assert.equal(redis.redis.get(country), stored);
    const batch = await readFeedBatch([KEY, country]);
    const entry = batch.get(KEY) as ParseResult;
    assert.deepEqual(feedRowsWithCountryItems(entry, batch.get(country)).map(row => (row as { title: string }).title), titles);

    redis.redis.set(country, JSON.stringify({ ...packed, rssGzipV1: 'broken' }));
    const damaged = await readFeedBatch([KEY, country]);
    assert.equal(damaged.has(country), false);
    assert.deepEqual(damaged.get(KEY), entry);
  });

  it('throttles upstream failures after rejecting a corrupt compressed entry', async () => {
    install(() => new Response(null, { status: 503 }));
    redis.redis.set(KEY, JSON.stringify({ parsedAt: 1, rssGzipV1: 'invalid' }));
    const metrics = new FeedReadMetrics();
    await fetchAndParseRss(FEED, VARIANT, AbortSignal.timeout(1000), { metrics });
    assert.equal(metrics.summary().invalid_gzip, 1);
    const next = await fetchAndParseRss(FEED, VARIANT, AbortSignal.timeout(1000));
    assert.equal(upstreamCalls.length, 1);
    assert.equal(next.attempt?.negativeCache, true);
    assert.equal(redis.expires.get(KEY), 300);
  });

  it('keeps a concurrent healthy write when a corrupt entry fails to refresh', async () => {
    const healthy = await parsed(['New story'], { parsedAt: Date.now() });
    install(() => {
      seed(healthy);
      return new Response(null, { status: 503 });
    });
    redis.redis.set(KEY, JSON.stringify({ parsedAt: 1, rssGzipV1: 'invalid' }));
    await fetchAndParseRss(FEED, VARIANT, AbortSignal.timeout(1000));
    assert.equal(redis.redis.get(KEY), JSON.stringify(healthy));
  });

  it('refetches a corrupt compressed entry', async () => {
    install(() => new Response(rss(['Recovered'])));
    redis.redis.set(KEY, JSON.stringify({ parsedAt: 1, rssGzipV1: 'invalid' }));
    const result = await fetchAndParseRss(FEED, VARIANT, AbortSignal.timeout(1000));
    assert.equal(result.items[0]?.title, 'Recovered');
    assert.equal(cachedEntry().items[0]?.title, 'Recovered');
  });

  it('replaces a regional feed parse cached before the region filter', async () => {
    const feed = VARIANT_FEEDS.full!.latam!.find(({ name }) => name === 'Reuters LatAm')!;
    const key = rssFeedCacheKey(VARIANT, feed.url);
    const offRegion = 'Hezbollah chief vows more protests against Lebanese government';
    const onRegion = 'Mexico arrests four mayors';
    const parsedAt = Date.now() - 10 * 60_000;
    const oldEntry = await parsed([offRegion], { parsedAt, fetchedAt: Date.now(), validators: { etag: '"old"' } });
    install(({ headers }) => headers.has('if-none-match')
      ? new Response(null, { status: 304 })
      : new Response(rss([offRegion, onRegion]), { headers: { etag: '"new"' } }), feed);
    redis.redis.set(key, JSON.stringify(oldEntry));

    const warm = await fetchAndParseRss(feed, VARIANT, AbortSignal.timeout(1000));
    assert.deepEqual(warm.items.map(({ title }) => title), [onRegion]);
    assert.equal(upstreamCalls[0]?.get('if-none-match'), null);
    const cached = await fetchAndParseRss(feed, VARIANT, AbortSignal.timeout(1000));
    assert.deepEqual(cached.items.map(({ title }) => title), [onRegion]);
    assert.equal(upstreamCalls.length, 1);

    redis.redis.set(key, JSON.stringify(oldEntry));
    assert.equal(await refreshFeedCache(feed, VARIANT, oldEntry), 'updated');
    assert.equal(upstreamCalls[1]?.get('if-none-match'), null);
    assert.deepEqual(JSON.parse(redis.redis.get(key)!).items.map(({ title }: { title: string }) => title), [onRegion]);
  });

  it('is due only for a healthy parse confirmed more than five minutes ago', async () => {
    const now = Date.now();
    assert.equal(isDueForRefresh(await parsed(['A story']), now), false, 'an entry from before fetchedAt existed ages out instead');
    assert.equal(isDueForRefresh(await parsed(['A story'], { fetchedAt: now - FEED_REFRESH_AFTER_MS + 1000 }), now), false);
    assert.equal(isDueForRefresh(await parsed(['A story'], { fetchedAt: now - FEED_REFRESH_AFTER_MS }), now), true);
    assert.equal(isDueForRefresh({ items: [], parsedTotal: 0, droppedUndated: 0, fetchedAt: 0 }, now), false, 'a cached failure is never refreshed in the background');
  });

  it('stamps fetchedAt and the publisher validators on a foreground fetch', async () => {
    install(() => new Response(rss(['Fresh story']), { status: 200, headers: { etag: '"v1"', 'last-modified': 'Sat, 17 Oct 2026 10:00:00 GMT' } }));
    const before = Date.now();
    const result = await fetchAndParseRss(FEED, VARIANT, new AbortController().signal);
    assert.equal(result.items[0]?.title, 'Fresh story');
    assert.ok(result.fetchedAt! >= before);
    assert.deepEqual(cachedEntry().validators, { etag: '"v1"', lastModified: 'Sat, 17 Oct 2026 10:00:00 GMT' });
  });

  it('a not-modified renewal keeps the parse, not the labels a build wrote on its items (#12282)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    install(() => new Response(null, { status: 304 }));
    const fetchedAt = Date.now() - 10 * 60_000;
    seed(await parsed(['Pożar rurociągu wodorowego'], { parsedAt: fetchedAt, fetchedAt, validators: { etag: '"v1"' } }));
    const origin = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === FEED.url) await gate;
      return origin(input, init);
    }) as typeof fetch;

    const served = await fetchAndParseRss(FEED, VARIANT, new AbortController().signal);
    // A Polish build lifts the headline from its language-scoped label.
    Object.assign(served.items[0]!, { level: 'high', category: 'infrastructure', classSource: 'llm' });
    release();
    for (let i = 0; i < 50 && cachedEntry().fetchedAt === fetchedAt; i += 1) await new Promise((r) => setTimeout(r, 5));
    assert.notEqual(cachedEntry().fetchedAt, fetchedAt, 'the 304 renewed the entry');
    assert.notEqual(cachedEntry().items[0]?.classSource, 'llm', 'an edition label must not reach the feed cache every edition reads');
  });

  it('serves a stale parse without waiting and refreshes it after', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    install(() => new Response(rss(['Newer story']), { status: 200 }));
    seed(await parsed(['Older story'], { fetchedAt: Date.now() - 10 * 60_000 }));
    const origin = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === FEED.url) await gate;
      return origin(input, init);
    }) as typeof fetch;

    const served = await fetchAndParseRss(FEED, VARIANT, new AbortController().signal);
    assert.equal(served.items[0]?.title, 'Older story', 'the build is not held up by upstream');
    release();
    for (let i = 0; i < 50 && cachedEntry().items[0]?.title !== 'Newer story'; i += 1) await new Promise((r) => setTimeout(r, 5));
    assert.equal(cachedEntry().items[0]?.title, 'Newer story', 'the next build reads the refreshed parse');
  });

  it('does not ask upstream when the parse is fresh', async () => {
    install(() => { throw new Error('upstream must not be called'); });
    seed(await parsed(['Story'], { fetchedAt: Date.now() - 60_000 }));
    await fetchAndParseRss(FEED, VARIANT, new AbortController().signal);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(upstreamCalls.length, 0);
  });

  it('sends a conditional GET and only re-dates the entry on 304', async () => {
    install(() => new Response(null, { status: 304 }));
    const stale = await parsed(['Story'], { fetchedAt: Date.now() - 10 * 60_000, validators: { etag: '"v1"', lastModified: 'Sat, 17 Oct 2026 10:00:00 GMT' } });
    seed(stale);
    const before = Date.now();
    assert.equal(await refreshFeedCache(FEED, VARIANT, stale), 'not-modified');
    assert.equal(upstreamCalls[0]!.get('if-none-match'), '"v1"');
    assert.equal(upstreamCalls[0]!.get('if-modified-since'), 'Sat, 17 Oct 2026 10:00:00 GMT');
    const entry = cachedEntry();
    assert.ok(entry.fetchedAt! >= before);
    assert.deepEqual(entry.items, stale.items);
    assert.ok(redis.expires.get(KEY)! > 3000, 'a 304 restores the full healthy TTL');
  });

  it('on 304 re-dates the parse it read, and leaves a newer parse a foreground fetch stored meanwhile', async () => {
    install(() => new Response(null, { status: 304 }));
    const parsedAt = Date.now() - 10 * 60_000;
    const stale = await parsed(['Story'], { fetchedAt: parsedAt, parsedAt, validators: { etag: '"v1"' } });
    seed(stale);
    assert.equal(await refreshFeedCache(FEED, VARIANT, stale), 'not-modified');
    assert.equal(cachedEntry().parsedAt, parsedAt);
    assert.ok(cachedEntry().fetchedAt! > parsedAt, 'the same parse is re-dated');

    // While the conditional request is in flight, the entry expires and a
    // foreground fetch stores a newer parse, whose country pool is keyed to
    // that newer parsedAt.
    redis.redis.delete(`rss:feed-refresh-lock:v1:${VARIANT}:${FEED.url}`);
    const newer = await parsed(['Newer story'], { fetchedAt: Date.now(), parsedAt: Date.now() });
    const origin = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === FEED.url) seed(newer);
      return origin(input, init);
    }) as typeof fetch;
    assert.equal(await refreshFeedCache(FEED, VARIANT, stale), 'not-modified');
    assert.deepEqual(cachedEntry(), newer, 'the older entry is not put back');
  });

  it('on 304 never keeps the entry past the country pool written with its parse', async () => {
    // The conditional request starts inside the hour; its 304 lands 1700s later.
    const realNow = Date.now;
    const start = realNow();
    let skew = 0;
    Date.now = () => realNow() + skew;
    try {
      install(() => {
        skew = 1700_000;
        return new Response(null, { status: 304 });
      });
      const parsedAt = start - 3500_000;
      const stale = await parsed(['Story'], { fetchedAt: parsedAt, parsedAt, validators: { etag: '"v1"' } });
      seed(stale);
      assert.equal(await refreshFeedCache(FEED, VARIANT, stale), 'not-modified');
      assert.equal(upstreamCalls[0]!.get('if-none-match'), '"v1"', 'fixture premise: a conditional request');
      const ttl = redis.expires.get(KEY)!;
      assert.ok(ttl > 1990 && ttl <= 2000, `renewed for ${ttl}s; the pool expires 7200s after the parse, 5200s ago`);
    } finally {
      Date.now = realNow;
    }
  });

  it('on 304 a renewal that reaches Redis after the pool expired cannot keep the entry', async () => {
    const realNow = Date.now;
    const start = realNow();
    let skew = 0;
    Date.now = () => realNow() + skew;
    try {
      install(() => {
        skew = 1700_000;
        return new Response(null, { status: 304 });
      });
      // The write lands 2100s after the 304, past any client timeout and past
      // the pool's expiry 2000s after the 304.
      const redisFetch = redis.fetchImpl;
      let renewal: unknown[] | undefined;
      redis.fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const body = String(init?.body ?? '');
        if (body.includes('EVAL')) {
          renewal = (JSON.parse(body) as unknown[][])[0];
          skew += 2100_000;
        }
        return redisFetch(input, init);
      }) as typeof fetch;
      const parsedAt = start - 3500_000;
      const stale = await parsed(['Story'], { fetchedAt: parsedAt, parsedAt, validators: { etag: '"v1"' } });
      seed(stale);
      assert.equal(await refreshFeedCache(FEED, VARIANT, stale), 'not-modified');
      assert.equal(renewal?.[6], String(parsedAt + 7200_000), 'the expiry sent is the pool deadline itself, not a TTL');
      assert.equal(redis.redis.has(KEY), false, 'the entry ends no later than its country pool');
    } finally {
      Date.now = realNow;
    }
  });

  it('on 304 in the desktop sidecar leaves a newer parse a foreground fetch stored meanwhile', async () => {
    process.env.LOCAL_API_MODE = 'tauri-sidecar';
    install(() => new Response(null, { status: 304 }));
    const { sidecarCacheGet, sidecarCacheSet } = await import('../server/_shared/sidecar-cache');
    const parsedAt = Date.now() - 10 * 60_000;
    const stale = await parsed(['Story'], { fetchedAt: parsedAt, parsedAt, validators: { etag: '"v1"' } });
    const newer = await parsed(['Newer story'], { fetchedAt: Date.now(), parsedAt: Date.now() });
    sidecarCacheSet(KEY, newer, 3600);
    assert.equal(await refreshFeedCache(FEED, VARIANT, stale), 'not-modified');
    assert.deepEqual(sidecarCacheGet(KEY), newer, 'the older entry is not put back');

    // A second feed, so its refresh lock is free: an unchanged parse is re-dated.
    const other = { name: 'Reuters Europe', url: 'https://feeds.example.org/europe.xml' };
    const otherKey = rssFeedCacheKey(VARIANT, other.url);
    const origin = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => (
      String(input) === other.url ? new Response(null, { status: 304 }) : origin(input, init)
    )) as typeof fetch;
    sidecarCacheSet(otherKey, stale, 3600);
    assert.equal(await refreshFeedCache(other, VARIANT, stale), 'not-modified');
    assert.ok((sidecarCacheGet(otherKey) as ParseResult).fetchedAt! > parsedAt, 'the same parse is re-dated');
  });

  it('replaces the parse and its validators when upstream has new items', async () => {
    install(() => new Response(rss(['Breaking update']), { status: 200, headers: { etag: '"v2"' } }));
    const stale = await parsed(['Story'], { fetchedAt: Date.now() - 10 * 60_000, validators: { etag: '"v1"' } });
    seed(stale);
    assert.equal(await refreshFeedCache(FEED, VARIANT, stale), 'updated');
    assert.equal(cachedEntry().items[0]?.title, 'Breaking update');
    assert.deepEqual(cachedEntry().validators, { etag: '"v2"' });
  });

  it('keeps the healthy parse when upstream fails or returns no items', async () => {
    for (const response of [() => new Response('down', { status: 503 }), () => new Response(rss([]), { status: 200 })]) {
      install(response);
      const stale = await parsed(['Story'], { fetchedAt: Date.now() - 10 * 60_000 });
      seed(stale);
      assert.equal(await refreshFeedCache(FEED, VARIANT, stale), 'failed');
      assert.deepEqual(cachedEntry(), stale);
    }
  });

  it('keeps the healthy parse when every refreshed entry fails the date gate', async () => {
    const undated = `<?xml version="1.0"?><rss><channel><item><title>No date here</title><link>https://feeds.example.org/x</link></item></channel></rss>`;
    install(() => new Response(undated, { status: 200 }));
    const stale = await parsed(['Story'], { fetchedAt: Date.now() - 10 * 60_000 });
    seed(stale);
    assert.equal(await refreshFeedCache(FEED, VARIANT, stale), 'failed', 'titled but unusable entries are not a replacement');
    assert.deepEqual(cachedEntry(), stale);
  });

  it('does a full GET once the last full parse is an hour old, so date-gated items get re-checked', async () => {
    install(() => new Response(rss(['Story', 'Scheduled story now live']), { status: 200, headers: { etag: '"v1"' } }));
    const hourOld = Date.now() - 61 * 60_000;
    const stale = await parsed(['Story'], { fetchedAt: Date.now() - 10 * 60_000, parsedAt: hourOld, validators: { etag: '"v1"' } });
    seed(stale);
    assert.equal(await refreshFeedCache(FEED, VARIANT, stale), 'updated');
    assert.equal(upstreamCalls[0]!.get('if-none-match'), null, 'unconditional, so an unchanged body is parsed again');
    assert.equal(cachedEntry().items.length, 2);
    assert.ok(cachedEntry().parsedAt! > hourOld);
  });

  it('keeps the full-parse time across 304s', async () => {
    install(() => new Response(null, { status: 304 }));
    const parsedAt = Date.now() - 30 * 60_000;
    const stale = await parsed(['Story'], { fetchedAt: Date.now() - 10 * 60_000, parsedAt, validators: { etag: '"v1"' } });
    seed(stale);
    assert.equal(await refreshFeedCache(FEED, VARIANT, stale), 'not-modified');
    assert.equal(cachedEntry().parsedAt, parsedAt);
  });

  it('lets one refresher per feed run across concurrent builds', async () => {
    install(() => new Response(null, { status: 304 }));
    const stale = await parsed(['Story'], { fetchedAt: Date.now() - 10 * 60_000, validators: { etag: '"v1"' } });
    seed(stale);
    const outcomes = await Promise.all([refreshFeedCache(FEED, VARIANT, stale), refreshFeedCache(FEED, VARIANT, stale)]);
    assert.deepEqual(outcomes.sort(), ['locked', 'not-modified']);
    assert.equal(upstreamCalls.length, 1);
  });
});

describe('deadline-aborted fetches', () => {
  it('cancels a stalled reader once without aborting the transport underneath it', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    install(() => new Response(null, { status: 503 }));
    const origin = globalThis.fetch;
    const stopped: string[] = [];
    globalThis.fetch = async (input, init) => {
      if (String(input) !== FEED.url) return origin(input, init);
      return new Response(new ReadableStream<Uint8Array>({
        start(body) {
          body.enqueue(new TextEncoder().encode(rss(['Partial story'])));
          // A fetch abort errors a pending read before a later reader.cancel can close it.
          init?.signal?.addEventListener('abort', () => {
            stopped.push('transport');
            body.error(new Error('Stream was cancelled.'));
          });
        },
        cancel(reason) { stopped.push(reason?.name ?? 'no reason'); },
      }));
    };
    const entry = await parsed(['Healthy story'], { fetchedAt: Date.now() - 600_000 });
    seed(entry);
    const refresh = refreshFeedCache(FEED, VARIANT, entry);
    await new Promise<void>(resolve => setImmediate(resolve));
    t.mock.timers.tick(8_000);
    assert.equal(await refresh, 'failed');
    assert.deepEqual(stopped, ['AbortError']);
    assert.equal(cachedEntry().items[0]?.title, 'Healthy story');
  });

  it('does not cache an empty row when the global deadline aborted the fetch', async () => {
    const deadline = new AbortController();
    install(() => {
      deadline.abort();
      throw new DOMException('The operation was aborted.', 'AbortError');
    });
    const result = await fetchAndParseRss(FEED, VARIANT, deadline.signal);
    assert.equal(result.items.length, 0);
    assert.equal(result.attempt?.failure, 'deadline-abort');
    // The next build must fetch the feed again, not serve a 5-minute empty row
    // that the old batch barrier would never have started.
    assert.equal(redis.redis.get(KEY), undefined);
  });

  it('does not start the relay fallback once the deadline has aborted', async () => {
    process.env.WS_RELAY_URL = 'https://relay.example';
    const deadline = new AbortController();
    install(() => {
      deadline.abort();
      throw new DOMException('The operation was aborted.', 'AbortError');
    });
    const relayCalls: string[] = [];
    const feedFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (new URL(href).host === 'relay.example') {
        relayCalls.push(href);
        // A relay request that ignores the deadline runs its own 8 s timeout.
        return new Response(rss(['Late relay story']), { status: 200 });
      }
      return feedFetch(input, init);
    }) as typeof fetch;
    const result = await fetchAndParseRss(FEED, VARIANT, deadline.signal);
    assert.deepEqual(relayCalls, [], 'an expired deadline must not start another request');
    assert.equal(result.items.length, 0);
    assert.equal(result.attempt?.failure, 'deadline-abort');
  });

  it('caches a feed that timed out on its own clock before the deadline cut its relay', async (t) => {
    process.env.WS_RELAY_URL = 'https://relay.example';
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const deadline = new AbortController();
    const hangUntilAborted = (signal: AbortSignal | null | undefined) => new Promise<Response>((_, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true });
    });
    let relayStarted!: () => void;
    const relayStart = new Promise<void>((resolve) => { relayStarted = resolve; });
    redis = createRedisFetch({});
    upstreamCalls = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (new URL(href).host === 'redis.example') return redis.fetchImpl(input, init);
      if (new URL(href).host === 'relay.example') {
        relayStarted();
        return hangUntilAborted(init?.signal);
      }
      if (href === FEED.url) {
        upstreamCalls.push(new Headers(init?.headers));
        return hangUntilAborted(init?.signal);
      }
      throw new Error(`unexpected fetch ${href}`);
    }) as typeof fetch;

    const pending = fetchAndParseRss(FEED, VARIANT, deadline.signal);
    while (upstreamCalls.length === 0) await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(8_000);
    await relayStart;
    deadline.abort();
    const result = await pending;

    assert.equal(result.items.length, 0);
    assert.equal(result.attempt?.failure, 'per-feed-timeout', 'the feed failed on its own 8 s clock');
    assert.notEqual(redis.redis.get(KEY), undefined, 'an unresponsive feed must not pin every later build to the deadline');

    const next = await fetchAndParseRss(FEED, VARIANT, new AbortController().signal);
    assert.equal(next.attempt?.negativeCache, true);
    assert.equal(upstreamCalls.length, 1, 'the next build serves the cached failure instead of waiting on the feed');
  });

  it('probes a feed the deadline cut early, so a feed that hangs is cached as failed', async (t) => {
    process.env.WS_RELAY_URL = 'https://relay.example';
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const deadline = new AbortController();
    const hangUntilAborted = (signal: AbortSignal | null | undefined) => new Promise<Response>((_, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true });
    });
    let relayStarted!: () => void;
    const relayStart = new Promise<void>((resolve) => { relayStarted = resolve; });
    redis = createRedisFetch({});
    upstreamCalls = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (new URL(href).host === 'redis.example') return redis.fetchImpl(input, init);
      if (new URL(href).host === 'relay.example') {
        relayStarted();
        return hangUntilAborted(init?.signal);
      }
      if (href === FEED.url) {
        upstreamCalls.push(new Headers(init?.headers));
        return hangUntilAborted(init?.signal);
      }
      throw new Error(`unexpected fetch ${href}`);
    }) as typeof fetch;

    // The feed started late in the build: the deadline fires 3 s into its 8 s.
    const pending = fetchAndParseRss(FEED, VARIANT, deadline.signal);
    while (upstreamCalls.length === 0) await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(3_000);
    deadline.abort();
    const result = await pending;
    assert.equal(result.attempt?.failure, 'deadline-abort', 'the build itself still reports its own deadline');

    // After the response the feed gets its own full budget: 8 s direct, then 8 s relay.
    for (let i = 0; i < 200 && upstreamCalls.length < 2; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(upstreamCalls.length, 2, 'the cut feed is fetched again after the response');
    t.mock.timers.tick(8_000);
    await relayStart;
    t.mock.timers.tick(8_000);
    await __testing__.settleFeedProbes();

    const next = await fetchAndParseRss(FEED, VARIANT, new AbortController().signal);
    assert.equal(next.attempt?.negativeCache, true, 'a feed that hangs must not pin every later build to the deadline');
    assert.equal(upstreamCalls.length, 2, 'the next build serves the cached failure instead of waiting on the feed');
  });

  it('keeps a healthy parse another build stored while the probe waited on a hanging feed', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const deadline = new AbortController();
    redis = createRedisFetch({});
    upstreamCalls = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (new URL(href).host === 'redis.example') return redis.fetchImpl(input, init);
      if (href === FEED.url) {
        upstreamCalls.push(new Headers(init?.headers));
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true });
        });
      }
      throw new Error(`unexpected fetch ${href}`);
    }) as typeof fetch;

    const pending = fetchAndParseRss(FEED, VARIANT, deadline.signal);
    while (upstreamCalls.length === 0) await new Promise((resolve) => setImmediate(resolve));
    deadline.abort();
    await pending;
    for (let i = 0; i < 200 && upstreamCalls.length < 2; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(upstreamCalls.length, 2, 'the probe is waiting on the feed');

    seed(await parsed(['Fetched by another build']));
    t.mock.timers.tick(8_000);
    await __testing__.settleFeedProbes();
    assert.equal(cachedEntry().items[0]?.title, 'Fetched by another build', 'a failed probe must not replace a healthy parse');
  });

  it('caches a healthy feed the deadline cut early as healthy, not as failed', async () => {
    const deadline = new AbortController();
    let cut = true;
    install(() => {
      if (cut) {
        cut = false;
        deadline.abort();
        throw new DOMException('The operation was aborted.', 'AbortError');
      }
      return new Response(rss(['Late but healthy']), { status: 200 });
    });
    const result = await fetchAndParseRss(FEED, VARIANT, deadline.signal);
    assert.equal(result.attempt?.failure, 'deadline-abort');
    await __testing__.settleFeedProbes();
    assert.equal(cachedEntry().items[0]?.title, 'Late but healthy');
    assert.equal(upstreamCalls.length, 2);
  });

  it('probes a cut feed once across concurrent builds', async () => {
    const deadline = new AbortController();
    let calls = 0;
    install(() => {
      calls += 1;
      if (calls <= 2) {
        deadline.abort();
        throw new DOMException('The operation was aborted.', 'AbortError');
      }
      return new Response(rss(['Story']), { status: 200 });
    });
    await Promise.all([
      fetchAndParseRss(FEED, VARIANT, deadline.signal),
      fetchAndParseRss(FEED, VARIANT, deadline.signal),
    ]);
    await __testing__.settleFeedProbes();
    assert.equal(cachedEntry().items[0]?.title, 'Story');
    assert.equal(upstreamCalls.length, 3, 'two cut attempts, one probe');
  });

  it('still caches an empty row for an upstream failure', async () => {
    install(() => new Response('nope', { status: 503 }));
    const result = await fetchAndParseRss(FEED, VARIANT, new AbortController().signal);
    assert.equal(result.items.length, 0);
    assert.notEqual(redis.redis.get(KEY), undefined);
  });
});

describe('feeds that hang (#12757)', () => {
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
  const aborted = (signal: AbortSignal | null | undefined) => new Promise<Response>((_, reject) => {
    signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true });
  });

  /** Lets one fetch of FEED run out its legs' own 8 s timers, then expires the cached failure. */
  async function hangOnce(t: { mock: typeof import('node:test').mock }, direct: (signal: AbortSignal | null | undefined) => Promise<Response>) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    redis = createRedisFetch({});
    upstreamCalls = [];
    let waiting = 0;
    let answer: (signal: AbortSignal | null | undefined) => Promise<Response> = direct;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      if (url.host === 'redis.example') return redis.fetchImpl(input, init);
      waiting += 1;
      if (url.host === 'relay.example') return aborted(init?.signal);
      upstreamCalls.push(new Headers(init?.headers));
      return answer(init?.signal);
    }) as typeof fetch;
    const first = fetchAndParseRss(FEED, VARIANT, new AbortController().signal, { skipHung: true });
    const legs = process.env.WS_RELAY_URL ? 2 : 1;
    while (waiting < legs) {
      await tick();
      if (waiting > 0 && waiting < legs) t.mock.timers.tick(8_000);
    }
    t.mock.timers.tick(8_000);
    assert.equal((await first).items.length, 0);
    redis.redis.delete(KEY);
    upstreamCalls = [];
    return { answerWith: (next: typeof answer) => { answer = next; } };
  }

  async function settledWithin(promise: Promise<unknown>) {
    let settled = false;
    void promise.then(() => { settled = true; });
    for (let i = 0; i < 200 && !settled; i += 1) await tick();
    return settled;
  }

  it('does not hold the next digest build on a feed that hung, and serves it again once it answers', async (t) => {
    const { answerWith } = await hangOnce(t as never, aborted);
    let respond!: (response: Response) => void;
    answerWith(() => new Promise<Response>((resolve) => { respond = resolve; }));

    const build = fetchAndParseRss(FEED, VARIANT, new AbortController().signal, { skipHung: true });
    assert.equal(await settledWithin(build), true, 'the build must not wait on the feed');
    const skipped = await build;
    assert.equal(skipped.items.length, 0);
    assert.equal(skipped.attempt?.negativeCache, true);
    for (let i = 0; i < 200 && upstreamCalls.length < 1; i += 1) await tick();
    assert.equal(upstreamCalls.length, 1, 'the feed is checked again in the background');

    respond(new Response(rss(['Back again']), { status: 200 }));
    await __testing__.settleFeedProbes();
    const next = await fetchAndParseRss(FEED, VARIANT, new AbortController().signal, { skipHung: true });
    assert.equal(next.items[0]?.title, 'Back again');
  });

  it('does not hold the next digest build when the relay is the leg that hung', async (t) => {
    process.env.WS_RELAY_URL = 'https://relay.example';
    const { answerWith } = await hangOnce(t as never, async () => new Response(null, { status: 403 }));
    answerWith(async () => new Response(rss(['Back again']), { status: 200 }));
    const build = await fetchAndParseRss(FEED, VARIANT, new AbortController().signal, { skipHung: true });
    assert.equal(build.items.length, 0, 'the build leaves the feed to the background check');
    await __testing__.settleFeedProbes();
    assert.equal(cachedEntry().items[0]?.title, 'Back again');
  });

  it('does not hold the build on a hung depth feed', async (t) => {
    const { answerWith } = await hangOnce(t as never, aborted);
    const entry = { category: 'world', attemptId: 'world:0', feed: { name: FEED.name, url: 'https://feeds.example.org/head.xml', depthUrl: FEED.url } };
    let respond!: (response: Response) => void;
    answerWith(() => new Promise<Response>((resolve) => { respond = resolve; }));
    const warming = __testing__.warmDepthFeeds([entry], VARIANT, new AbortController().signal);
    assert.equal(await settledWithin(warming), true, 'depth warming must not wait on the feed');
    for (let i = 0; i < 200 && upstreamCalls.length < 1; i += 1) await tick();
    respond(new Response(rss(['Back again']), { status: 200 }));
  });

  it('forgets the hang before a healthy parse stored during it expires', async (t) => {
    const { answerWith } = await hangOnce(t as never, aborted);
    const [marker] = [...redis.redis.keys()].filter((key) => key.startsWith('rss:feed-hung:'));
    answerWith(async () => new Response(rss(['Fetched by another build']), { status: 200 }));
    await fetchAndParseRss(FEED, VARIANT, new AbortController().signal);
    // A hang lasts at most 16 s, so the marker is written at most that long after the healthy parse.
    assert.ok(redis.expires.get(marker!)! + 16 < redis.expires.get(KEY)!, 'a build must not skip a feed whose healthy parse just expired');
  });

  it('fetches a feed that failed quickly again in the next build', async () => {
    install(() => new Response(null, { status: 503 }));
    await fetchAndParseRss(FEED, VARIANT, new AbortController().signal, { skipHung: true });
    redis.redis.delete(KEY);
    install2xx();
    const next = await fetchAndParseRss(FEED, VARIANT, new AbortController().signal, { skipHung: true });
    assert.equal(next.items[0]?.title, 'Recovered');
  });

  it('fetches a hung feed directly for a reader that asked only for that feed', async (t) => {
    const { answerWith } = await hangOnce(t as never, aborted);
    answerWith(async () => new Response(rss(['Back again']), { status: 200 }));
    const read = await fetchAndParseRss(FEED, VARIANT, new AbortController().signal);
    assert.equal(read.items[0]?.title, 'Back again');
  });

  it('clears the hung-feed blackout marker when a background probe recovers', async (t) => {
    const { answerWith } = await hangOnce(t as never, aborted);
    const [marker] = [...redis.redis.keys()].filter((key) => key.startsWith('rss:feed-hung:'));
    assert.ok(marker, 'hung marker was written on timeout');
    answerWith(async () => new Response(rss(['Recovered by probe']), { status: 200 }));
    await fetchAndParseRss(FEED, VARIANT, new AbortController().signal, { skipHung: true });
    await __testing__.settleFeedProbes();
    assert.equal(redis.redis.has(marker), false, 'recovered probe must clear the 50-minute hung marker');
  });

  it('keeps the hung-feed blackout marker when a background probe still fails via relay timeout', async (t) => {
    process.env.WS_RELAY_URL = 'https://relay.example';
    await hangOnce(t as never, aborted);
    const [marker] = [...redis.redis.keys()].filter((key) => key.startsWith('rss:feed-hung:'));
    assert.ok(marker, 'hung marker was written on timeout');
    await fetchAndParseRss(FEED, VARIANT, new AbortController().signal, { skipHung: true });
    const settling = __testing__.settleFeedProbes();
    for (let i = 0; i < 4; i += 1) {
      await tick();
      t.mock.timers.tick(8_000);
    }
    await settling;
    assert.equal(redis.redis.has(marker), true, 'still-hanging probe with relay failure must keep the hung marker');
  });

  it('keeps the hung-feed blackout marker when a background probe only gets an X-Relay-Stale replay', async (t) => {
    process.env.WS_RELAY_URL = 'https://relay.example';
    await hangOnce(t as never, aborted);
    const [marker] = [...redis.redis.keys()].filter((key) => key.startsWith('rss:feed-hung:'));
    assert.ok(marker, 'hung marker was written on timeout');
    const { fetchImpl } = redis;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://redis.example')) return fetchImpl(input, init);
      if (url.startsWith('https://relay.example/rss')) {
        return new Response(rss(['Stale backoff replay']), {
          status: 200,
          headers: { 'Content-Type': 'application/xml', 'X-Relay-Stale': '1' },
        });
      }
      return aborted(init?.signal);
    }) as typeof fetch;
    await fetchAndParseRss(FEED, VARIANT, new AbortController().signal, { skipHung: true });
    const settling = __testing__.settleFeedProbes();
    for (let i = 0; i < 4; i += 1) {
      await tick();
      t.mock.timers.tick(8_000);
    }
    await settling;
    assert.equal(redis.redis.has(marker), true, 'X-Relay-Stale replay must not clear the hung marker');
  });

  it('probes deadline-starved unstarted feeds up to MAX_NOT_STARTED_PROBES_PER_BUILD and skips probes when not aborted', () => {
    const entries = Array.from({ length: 25 }, (_, i) => ({
      attemptId: `attempt-${i + 1}`,
      feed: { name: `Feed ${i}`, url: `https://example.org/rss/${i}.xml`, lang: 'en' },
    }));
    const started = new Set(['attempt-1', 'attempt-2']);
    const statusesNoAbort: Record<string, string> = {};
    const probedNoAbort: string[] = [];
    const countNoAbort = __testing__.probeStarvedFeeds(
      entries,
      started,
      statusesNoAbort,
      false,
      VARIANT,
      (f) => probedNoAbort.push(f.name),
    );
    assert.equal(countNoAbort, 0);
    assert.equal(probedNoAbort.length, 0);
    assert.equal(Object.keys(statusesNoAbort).length, 23);

    const statusesAborted: Record<string, string> = {};
    const probedAborted: string[] = [];
    const countAborted = __testing__.probeStarvedFeeds(
      entries,
      started,
      statusesAborted,
      true,
      VARIANT,
      (f) => probedAborted.push(f.name),
    );
    assert.equal(countAborted, __testing__.MAX_NOT_STARTED_PROBES_PER_BUILD);
    assert.equal(probedAborted.length, 20);
    assert.equal(Object.keys(statusesAborted).length, 23);
  });

  it('caches X-Relay-Stale relay responses with short TTL instead of 1 hour', async () => {
    redis = createRedisFetch({});
    process.env.WS_RELAY_URL = 'https://relay.example';
    const { fetchImpl } = redis;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://redis.example')) return fetchImpl(input, init);
      if (url.startsWith('https://relay.example/rss')) {
        return new Response(rss(['Stale backoff copy']), {
          status: 200,
          headers: { 'Content-Type': 'application/xml', 'X-Relay-Stale': '1' },
        });
      }
      return new Response(null, { status: 403 });
    }) as typeof fetch;
    const result = await fetchAndParseRss(FEED, VARIANT, new AbortController().signal);
    assert.equal(result.items[0]?.title, 'Stale backoff copy');
    const ttl = redis.expires.get(KEY);
    assert.ok(typeof ttl === 'number' && ttl <= 300, `expected short TTL <= 300s for X-Relay-Stale response, got ${ttl}`);
    const olderAt = Date.now() - 600_000;
    const healthy = await parsed(['Existing healthy story'], { fetchedAt: olderAt, parsedAt: olderAt });
    seed(healthy);
    const tasks: Promise<unknown>[] = [];
    const ctx = new DigestLifecycle({ waitUntil(p) { tasks.push(p); } });
    await runWithUsageScope({ ctx, requestId: ctx.lifecycleId, customerId: null, route: 'digest', tier: 0 },
      () => fetchAndParseRss(FEED, VARIANT, new AbortController().signal));
    assert.equal(tasks.length, 1, 'expected one background refresh task to run');
    await Promise.allSettled(tasks);
    assert.equal(cachedEntry().items[0]?.title, 'Existing healthy story');
    assert.equal(cachedEntry().fetchedAt, olderAt);
  });

  function install2xx() {
    const { fetchImpl } = redis;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      (String(input).startsWith('https://redis.example') ? fetchImpl(input, init) : new Response(rss(['Recovered'])))) as typeof fetch;
  }
});

describe('background refresh slots (#12439)', () => {
  const { withRefreshSlot, FEED_REFRESH_CONCURRENCY } = __testing__;
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

  function fillSlots() {
    const releases: Array<() => void> = [];
    const running = Array.from({ length: FEED_REFRESH_CONCURRENCY }, () =>
      withRefreshSlot(() => new Promise<void>((resolve) => releases.push(resolve))));
    return { releases, running };
  }

  // Slots belong to a request: this fills the slots of the request that owns ctx.
  async function fillRequestSlots(ctx: object) {
    return runWithUsageScope({ ctx, requestId: 'fill', customerId: null, route: 'digest', tier: 0 } as never,
      async () => fillSlots());
  }

  it('serves overlapping builds without registering a second queued refresh and allows retry after failure', async t => {
    install(() => new Response(null, { status: 503 }));
    seed(await parsed(['Healthy story'], { fetchedAt: Date.now() - 600_000 }));
    const logs: string[] = [];
    t.mock.method(console, 'info', (line: string) => logs.push(line));
    const build = async () => {
      const tasks: Promise<unknown>[] = [];
      const ctx = new DigestLifecycle({ waitUntil(p) { tasks.push(p); } });
      ctx.mark('feeds');
      const result = await runWithUsageScope({ ctx, requestId: ctx.lifecycleId, customerId: null, route: 'digest', tier: 0 },
        () => fetchAndParseRss(FEED, VARIANT, new AbortController().signal));
      ctx.finish(200);
      assert.equal(result.items[0]?.title, 'Healthy story');
      return tasks;
    };
    const { releases, running } = fillSlots();
    let first: Promise<unknown>[], second: Promise<unknown>[];
    try {
      first = await build();
      second = await build();
    } finally {
      for (const release of releases) release();
      await Promise.all(running);
    }
    await Promise.all([...first, ...second]);
    assert.equal(first.length, 1);
    assert.equal(second.length, 0);
    assert.ok(logs.some(line => line.includes('"coalesced":1')));
    assert.equal(upstreamCalls.length, 1);
    const retry = await build();
    assert.equal(retry.length, 1);
    assert.deepEqual(await Promise.all(retry), ['locked']);
  });

  it('starts a stale feed refresh while its digest is still being built', async () => {
    // Production workers pause once their last response is sent (#12691), so
    // a refresh held back until then can sit unrun until the 300 s limit.
    install(() => new Response(rss(['Fresh story'])));
    seed(await parsed(['Healthy story'], { fetchedAt: Date.now() - 600_000 }));
    const tasks: Promise<unknown>[] = [];
    const ctx = new DigestLifecycle({ waitUntil(p) { tasks.push(p); } });
    await runWithUsageScope({ ctx, requestId: ctx.lifecycleId, customerId: null, route: 'digest', tier: 0 },
      () => fetchAndParseRss(FEED, VARIANT, new AbortController().signal));
    try {
      assert.deepEqual(await Promise.all(tasks), ['updated']);
      assert.equal(cachedEntry().items[0]?.title, 'Fresh story');
    } finally {
      ctx.finish(200);
    }
  });

  for (const rollback of [0, 10_000]) {
    it(`keeps one queue deadline across the gateway finishing with a ${rollback} ms clock rollback`, async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      let now = Date.now();
      t.mock.method(Date, 'now', () => now);
      install(() => new Response(null, { status: 503 }));
      seed(await parsed(['Healthy story'], { fetchedAt: Date.now() - 600_000 }));
      const tasks: Promise<unknown>[] = [];
      const ctx = new DigestLifecycle({ waitUntil(p) { tasks.push(p); } });
      const { releases, running } = await fillRequestSlots(ctx);
      try {
        await runWithUsageScope({ ctx, requestId: ctx.lifecycleId, customerId: null, route: 'digest', tier: 0 },
          () => fetchAndParseRss(FEED, VARIANT, new AbortController().signal));
        assert.equal(tasks.length, 1);
        let settled = false;
        void tasks[0]!.then(() => { settled = true; });
        t.mock.timers.tick(40_000);
        now += 40_000 - rollback;
        ctx.finish(200);
        await tick();
        now += 19_999;
        t.mock.timers.tick(19_999);
        await tick();
        assert.equal(settled, false);
        now += 1;
        t.mock.timers.tick(1);
        await tick();
        assert.equal(settled, true);
        assert.equal(await tasks[0], undefined);
      } finally {
        for (const release of releases) release();
        await Promise.all([...running, ...tasks]);
      }
      assert.equal(redis.redis.has(`rss:feed-refresh-lock:v1:${VARIANT}:${FEED.url}`), false);
      assert.equal(upstreamCalls.length, 0);
    });
  }

  it('rejects a late slot handoff when the wall clock rolls back and the timer is delayed', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let wall = Date.now();
    let elapsed = 0;
    t.mock.method(Date, 'now', () => wall);
    t.mock.method(performance, 'now', () => elapsed);
    let ran = false;
    const { releases, running } = fillSlots();
    const refresh = withRefreshSlot(async () => { ran = true; }, 60_000);
    elapsed += 60_001;
    wall += 50_001;
    for (const release of releases) release();
    await Promise.all([...running, refresh]);
    assert.equal(ran, false);
  });

  it('keeps the replacement registered when a delayed queue timeout settles the old refresh', async t => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    install(() => new Response(null, { status: 503 }));
    seed(await parsed(['Healthy story'], { fetchedAt: now - 600_000 }));
    const tasks: Promise<unknown>[] = [];
    const ctx = { waitUntil(p: Promise<unknown>) { tasks.push(p); } };
    const build = () => runWithUsageScope({ ctx, requestId: 'test', customerId: null, route: 'digest', tier: 0 },
      () => fetchAndParseRss(FEED, VARIANT, new AbortController().signal));
    const { releases, running } = await fillRequestSlots(ctx);
    try {
      await build();
      now += 60_001;
      // The old registration has expired, but its callback hasn't run yet.
      t.mock.timers.tick(59_999);
      await build();
      assert.equal(tasks.length, 2);
      t.mock.timers.tick(1);
      assert.equal(await tasks[0], undefined);
      await build();
      assert.equal(tasks.length, 2);
    } finally {
      for (const release of releases) release();
      await Promise.all([...running, ...tasks]);
    }
    assert.equal(upstreamCalls.length, 1);
  });

  it('skips expired waiters even when slot handoff beats the timeout callback', async t => {
    let now = 1000;
    t.mock.method(Date, 'now', () => now);
    const { releases, running } = fillSlots();
    const expired = withRefreshSlot(async () => 'expired', 100);
    const live = withRefreshSlot(async () => 'live', 500);
    now += 101;
    releases[0]!();
    const results = await Promise.all([expired, live]);
    for (const release of releases) release();
    await Promise.all(running);
    assert.deepEqual(results, [undefined, 'live']);
  });

  for (const leg of ['direct', 'relay']) {
    it('releases the slot when ' + leg + ' headers ignore abort and discards a late response', async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      install(() => new Response(null, { status: 503 }));
      if (leg === 'relay') process.env.WS_RELAY_URL = 'https://relay.example';
      const origin = globalThis.fetch;
      const late = Promise.withResolvers<Response>();
      let signal: AbortSignal | null | undefined;
      globalThis.fetch = async (input, init) => {
        if (leg === 'direct' ? String(input) === FEED.url : String(input).startsWith('https://relay.example/')) {
          signal = init?.signal;
          return late.promise;
        }
        return origin(input, init);
      };
      const entry = await parsed(['Healthy story'], { fetchedAt: Date.now() - 600_000 });
      seed(entry);
      const outcome: unknown[] = [];
      const refresh = withRefreshSlot(() => refreshFeedCache(FEED, VARIANT, entry))
        .then(result => outcome.push(result));
      const response = new Response(rss(['Late story']));
      try {
        await tick();
        assert.equal(signal?.aborted, false);
        t.mock.timers.tick(8_000);
        await tick();
        assert.equal(signal?.aborted, true);
        assert.deepEqual(outcome, ['failed']);
      } finally {
        late.resolve(response);
        await refresh;
        await tick();
      }
      assert.equal(response.bodyUsed, true, 'cancel the late body');
      assert.equal(cachedEntry().items[0]?.title, 'Healthy story');
    });

    it('frees the slot when the ' + leg + ' response body ignores fetch abort', async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      let cancelled = false;
      let stream!: ReadableStreamDefaultController<Uint8Array>;
      const stalled = new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller;
          controller.enqueue(new TextEncoder().encode(rss(['Partial story'])));
        },
        cancel() {
          cancelled = true;
          return new Promise<void>(() => {});
        },
      }));
      install(() => leg === 'direct' ? stalled : new Response(null, { status: 503 }));
      if (leg === 'relay') {
        process.env.WS_RELAY_URL = 'https://relay.example';
        const origin = globalThis.fetch;
        globalThis.fetch = async (input, init) =>
          String(input).startsWith('https://relay.example/') ? stalled : origin(input, init);
      }
      const entry = await parsed(['Healthy story'], { fetchedAt: Date.now() - 600_000 });
      seed(entry);
      const { releases, running } = fillSlots();
      releases[0]!();
      await running[0];
      const refresh = withRefreshSlot(() => refreshFeedCache(FEED, VARIANT, entry));
      let nextRan = false;
      const next = withRefreshSlot(async () => { nextRan = true; });
      try {
        await tick();
        assert.equal(stalled.body?.locked, true);
        assert.equal(nextRan, false);
        t.mock.timers.tick(8_000);
        await tick();
        assert.equal(nextRan, true);
        assert.equal(cancelled, true);
        assert.equal(await refresh, 'failed');
        assert.equal(cachedEntry().items[0]?.title, 'Healthy story');
      } finally {
        if (!cancelled) stream.close();
        for (const release of releases) release();
        await Promise.all([...running, refresh, next]);
      }
    });
  }

  it('runs a second request\'s refresh while another request on the worker holds every slot', async () => {
    // Production: a request whose refreshes all waited behind another
    // request's slots had no work of its own in flight when its response was
    // sent. The worker then paused and both requests ran into the 300 s limit.
    const scope = () => ({ ctx: new DigestLifecycle({ waitUntil() {} }), requestId: 'r', customerId: null, route: 'digest', tier: 0 });
    const first = scope();
    const { releases, running } = await fillRequestSlots(first.ctx);
    let started = 0;
    const second = runWithUsageScope(scope(), () => withRefreshSlot(async () => { started += 1; }));
    try {
      await tick();
      assert.equal(started, 1);
      // The first request is still bound by its own cap.
      let queued = 0;
      const extra = runWithUsageScope(first, () => withRefreshSlot(async () => { queued += 1; }));
      await tick();
      assert.equal(queued, 0);
      releases.shift()!();
      await extra;
      assert.equal(queued, 1);
    } finally {
      for (const release of releases) release();
      await Promise.all([...running, second]);
    }
  });

  describe('while a digest is being built (#12439)', () => {
    const { withDigestBuild, FEED_REFRESH_BUILD_CONCURRENCY } = __testing__;

    function schedule(count: number) {
      const releases: Array<() => void> = [];
      const tasks = Array.from({ length: count }, () =>
        withRefreshSlot(() => new Promise<void>((resolve) => releases.push(resolve))));
      const settle = async () => {
        // Each release can hand its slot to a waiter, which then registers its own release.
        for (let done = 0; done < count; done++) {
          while (releases.length === 0) await tick();
          releases.shift()!();
        }
        await Promise.all(tasks);
      };
      return { started: () => releases.length, settle };
    }

    it('starts only a few refreshes during the build and the rest as soon as it ends', async () => {
      // A build that started 20 refreshes at once spent twice as long in its
      // own stages and ran out of time for story adoption in half its runs.
      let duringBuild = -1;
      let batch!: ReturnType<typeof schedule>;
      await withDigestBuild(async () => {
        batch = schedule(FEED_REFRESH_CONCURRENCY + 5);
        await tick();
        duringBuild = batch.started();
      });
      try {
        // Not zero: a worker pauses once its response is sent (#12691), so
        // refresh I/O must already be under way before the build returns.
        assert.equal(duringBuild, FEED_REFRESH_BUILD_CONCURRENCY);
        // Without waiting for any running refresh to finish.
        assert.equal(batch.started(), FEED_REFRESH_CONCURRENCY);
      } finally {
        await batch.settle();
      }
    });

    it('does not hand a finished slot to a waiter while the build is over its cap', async () => {
      const { releases, running } = fillSlots();
      let started = 0;
      let release!: () => void;
      const build = withDigestBuild(() => new Promise<void>((resolve) => { release = resolve; }));
      const queued = withRefreshSlot(async () => { started += 1; });
      try {
        // Each finished refresh used to hand its slot to the waiter at once.
        while (releases.length > FEED_REFRESH_BUILD_CONCURRENCY) {
          releases.shift()!();
          await tick();
          assert.equal(started, 0, `${releases.length} refreshes still running`);
        }
        releases.shift()!();
        await tick();
        assert.equal(started, 1);
      } finally {
        for (const rest of releases) rest();
        release();
        await Promise.all([...running, build, queued]);
      }
    });

    it('keeps the build cap until the last overlapping build ends', async () => {
      let releaseFirst!: () => void;
      let releaseSecond!: () => void;
      const first = withDigestBuild(() => new Promise<void>((resolve) => { releaseFirst = resolve; }));
      const second = withDigestBuild(() => new Promise<void>((resolve) => { releaseSecond = resolve; }));
      const batch = schedule(FEED_REFRESH_CONCURRENCY);
      try {
        releaseFirst();
        await first;
        await tick();
        assert.equal(batch.started(), FEED_REFRESH_BUILD_CONCURRENCY);
        releaseSecond();
        await second;
        assert.equal(batch.started(), FEED_REFRESH_CONCURRENCY);
      } finally {
        releaseFirst();
        releaseSecond();
        await Promise.all([first, second]);
        await batch.settle();
      }
    });

    it('holds another request on the worker to the build cap without waking its waiters', async () => {
      const scope = (ctx: object) => ({ ctx, requestId: 'r', customerId: null, route: 'digest', tier: 0 }) as never;
      const draining = new DigestLifecycle({ waitUntil() {} });
      const { releases, running } = await fillRequestSlots(draining);
      let started = 0;
      const queued = Array.from({ length: 2 }, () =>
        runWithUsageScope(scope(draining), () => withRefreshSlot(async () => { started += 1; })));
      let endBuild!: () => void;
      const build = runWithUsageScope(scope(new DigestLifecycle({ waitUntil() {} })),
        () => withDigestBuild(() => new Promise<void>((resolve) => { endBuild = resolve; })));
      try {
        await tick();
        while (releases.length > FEED_REFRESH_BUILD_CONCURRENCY) {
          releases.shift()!();
          await tick();
          assert.equal(started, 0, `${releases.length} refreshes still running beside the build`);
        }
        endBuild();
        await build;
        await tick();
        // The build ending must not reach into the other request's queue.
        assert.equal(started, 0);
        releases.shift()!();
        await Promise.all(queued);
        assert.equal(started, 2);
      } finally {
        endBuild();
        for (const release of releases) release();
        await Promise.all([...running, ...queued, build]);
      }
    });

    it('lifts the cap when the build throws', async () => {
      await assert.rejects(withDigestBuild(async () => { throw new Error('build failed'); }), /build failed/);
      const batch = schedule(FEED_REFRESH_CONCURRENCY);
      try {
        assert.equal(batch.started(), FEED_REFRESH_CONCURRENCY);
      } finally {
        await batch.settle();
      }
    });
  });

  it('drops a queued task that waited past its budget, without running it', async () => {
    const { releases, running } = fillSlots();
    let ran = false;
    const queued = withRefreshSlot(async () => { ran = true; return 'ran'; }, 20);
    assert.equal(await queued, undefined);
    assert.equal(ran, false);
    // The dropped waiter left the queue: a freed slot goes to no one, and a new task runs at once.
    for (const release of releases) release();
    await Promise.all(running);
    assert.equal(ran, false);
    assert.equal(await withRefreshSlot(async () => 'next'), 'next');
  });

  it('runs a queued task that gets a slot inside its budget', async () => {
    const { releases, running } = fillSlots();
    const queued = withRefreshSlot(async () => 'ran', 5_000);
    releases[0]!();
    assert.equal(await queued, 'ran');
    for (const release of releases) release();
    await Promise.all(running);
  });

  it('never runs more tasks than the cap while a slot changes hands', async () => {
    // The gap between a slot being freed and the queued task resuming is a few
    // microtasks wide, so a new task is started at each microtask offset.
    for (let offset = 0; offset < 8; offset += 1) {
      const { releases, running } = fillSlots();
      let active = FEED_REFRESH_CONCURRENCY;
      let peak = active;
      const counted = () => withRefreshSlot(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await tick();
        active -= 1;
      }, 5_000);
      const queued = counted();
      releases[0]!();
      active -= 1;
      for (let i = 0; i < offset; i += 1) await Promise.resolve();
      const late = counted();
      await Promise.all([queued, late]);
      assert.equal(peak, FEED_REFRESH_CONCURRENCY, `late task at microtask offset ${offset}`);
      for (const release of releases) release();
      await Promise.all(running);
    }
  });
});

it('traces a scheduled relay refresh through a stalled body and cache write without logging feed data', async t => {
  install(() => new Response(null, { status: 503 }));
  process.env.WS_RELAY_URL = 'https://relay.example';
  const origin = globalThis.fetch;
  const body = new TransformStream<Uint8Array, Uint8Array>();
  const writer = body.writable.getWriter();
  globalThis.fetch = async (input, init) =>
    String(input).startsWith('https://relay.example/') ? new Response(body.readable) : origin(input, init);
  seed(await parsed(['Healthy story'], { fetchedAt: Date.now() - FEED_REFRESH_AFTER_MS - 1 }));
  const logs: string[] = [];
  t.mock.method(console, 'info', (line: string) => logs.push(line));
  const tasks: Promise<unknown>[] = [];
  const trace = new DigestLifecycle({ waitUntil(p) { tasks.push(p); } });
  trace.mark('feeds');
  const cached = await runWithUsageScope({ ctx: trace, requestId: 'private', customerId: null, route: 'digest', tier: 0 },
    () => fetchAndParseRss(FEED, VARIANT, new AbortController().signal));
  assert.equal(cached.items[0]?.title, 'Healthy story');
  await writer.write(new TextEncoder().encode(rss(['Fresh story'])));
  trace.finish(200);
  await writer.close();
  await Promise.all(tasks);
  assert.equal(tasks.length, 1);
  const events = logs.filter(line => line.startsWith('[digest-lifecycle] ')).map(line => {
    assert.doesNotMatch(line, /private|example|story|Reuters/i);
    return JSON.parse(line.slice(line.indexOf(' ') + 1));
  });
  assert.deepEqual(events.map(e => e.event), ['gateway', 'drained']);
  assert.equal(events[0].refresh.pending.relay_body.count, 1);
  assert.deepEqual(Object.keys(events[1].refresh.max_ms),
    ['queue', 'lock', 'direct_headers', 'relay_headers', 'relay_body', 'parse', 'write', 'retention']);
  assert.deepEqual(events[1].refresh.outcomes, { updated: 1 });
  assert.deepEqual(events[1].refresh.pending, {});
  assert.equal(cachedEntry().items[0]?.title, 'Fresh story');
});

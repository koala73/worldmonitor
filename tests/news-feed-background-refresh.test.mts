import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  FEED_REFRESH_AFTER_MS,
  fetchAndParseRss,
  isDueForRefresh,
  listFeedDigest,
  refreshFeedCache,
  type ParseResult,
  __testing__,
} from '../server/worldmonitor/news/v1/list-feed-digest';
import { rssFeedCacheKey } from '../server/worldmonitor/news/v1/_rss-cache';
import { VARIANT_FEEDS } from '../server/worldmonitor/news/v1/_feeds';
import { __resetKeyPrefixCacheForTests } from '../server/_shared/redis';
import { runWithUsageScope } from '../server/_shared/usage';
import { createRedisFetch, type FakeRedisState } from './helpers/fake-upstash-redis.mts';

const FEED = { name: 'Reuters World', url: 'https://feeds.example.org/world.xml' };
const VARIANT = 'full';
const KEY = rssFeedCacheKey(VARIANT, FEED.url);
const envKeys = ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'VERCEL_ENV', 'LOCAL_API_MODE', 'WS_RELAY_URL', 'DIGEST_FEED_PREFETCH'] as const;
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

describe('feed cache background refresh', () => {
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

  it('holds a refresh a build asked for until the build releases it, and counts it when asked (#12439)', async () => {
    install(() => new Response(rss(['Newer story']), { status: 200 }));
    seed(await parsed(['Older story'], { fetchedAt: Date.now() - 10 * 60_000 }));
    const afterBuild: Array<() => void> = [];
    const scope = { requestId: 'held' } as unknown as Parameters<typeof runWithUsageScope>[0];

    const counts = await runWithUsageScope(scope, async () => {
      const served = await fetchAndParseRss(FEED, VARIANT, new AbortController().signal, undefined, { afterBuild: (start) => { afterBuild.push(start); } });
      assert.equal(served.items[0]?.title, 'Older story');
      return __testing__.backgroundTaskCounts();
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(upstreamCalls.length, 0, 'upstream is not asked while the build is still running');
    assert.equal(afterBuild.length, 1);
    assert.deepEqual(counts, { refresh: 1, retry: 0, probe: 0 }, 'the build log line is written before the release');

    afterBuild[0]!();
    for (let i = 0; i < 50 && cachedEntry().items[0]?.title !== 'Newer story'; i += 1) await new Promise((r) => setTimeout(r, 5));
    assert.equal(cachedEntry().items[0]?.title, 'Newer story', 'the next build reads the refreshed parse');
  });

  it('releases held refreshes once the handler and its build are both over, in either order (#12439)', () => {
    const order: string[] = [];
    const start = (name: string) => () => { order.push(name); };

    const buildFirst = __testing__.createRefreshHold();
    buildFirst.buildStarted();
    buildFirst.add(start('a'));
    buildFirst.buildOver();
    assert.deepEqual(order, [], 'the handler has not answered yet');
    buildFirst.handlerOver();
    assert.deepEqual(order, ['a']);

    // The handler answers at its deadline while the build is still running.
    const handlerFirst = __testing__.createRefreshHold();
    handlerFirst.buildStarted();
    handlerFirst.add(start('b'));
    handlerFirst.handlerOver();
    assert.deepEqual(order, ['a'], 'the build is still running');
    handlerFirst.add(start('c'));
    handlerFirst.buildOver();
    assert.deepEqual(order, ['a', 'b', 'c']);
    handlerFirst.add(start('d'));
    assert.deepEqual(order, ['a', 'b', 'c', 'd'], 'a feed read that outlives both starts its refresh at once');

    const cacheHit = __testing__.createRefreshHold();
    cacheHit.handlerOver();
    cacheHit.handlerOver();
    cacheHit.add(start('e'));
    assert.deepEqual(order, ['a', 'b', 'c', 'd', 'e'], 'nothing is stranded when no build ran');
  });

  it('a digest request starts its refreshes only once its handler is done (#12439)', async (t) => {
    process.env.DIGEST_FEED_PREFETCH = '1';
    const { allEntries } = __testing__.buildDigestFeedBatches('energy', 'en');
    const feedsByKey = new Map(allEntries.map(({ feed }) => [rssFeedCacheKey('energy', feed.url), feed]));
    const fetchedAt = Date.now() - 10 * 60_000;
    const stale = (key: string): string | null => {
      const feed = feedsByKey.get(key);
      if (!feed) return null;
      const xml = `<?xml version="1.0"?><rss><channel><item><title>Headline from ${feed.name}</title>
        <link>${new URL('/story', feed.url).href}</link><pubDate>${new Date().toUTCString()}</pubDate></item></channel></rss>`;
      return JSON.stringify({ ...__testing__.parseRssXml(xml, feed, 'energy')!, fetchedAt, parsedAt: fetchedAt });
    };
    const feedUrls = new Set(allEntries.map(({ feed }) => feed.url));
    let upstream = 0;
    let pending = 0;
    // After the build the handler still publishes the snapshot before it
    // responds. Each of those Redis calls, with the refresh locks taken by then.
    let refreshLocks = 0;
    const locksAtPublication: number[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      pending += 1;
      try {
        if (url.startsWith('https://redis.example')) {
          const sent = `${decodeURIComponent(url)} ${String(init?.body ?? '')}`;
          if (sent.includes('rss:feed-refresh-lock:')) refreshLocks += 1;
          else if (buildLog && sent.includes('news:digest:v1:energy:en')) locksAtPublication.push(refreshLocks);
          if (url.endsWith('/pipeline') || url.endsWith('/multi-exec')) {
            const cmds = JSON.parse(String(init?.body ?? '[]')) as Array<Array<string | number>>;
            return Response.json(cmds.map(([verb, ...args]) => {
              const upper = String(verb).toUpperCase();
              if (upper === 'MGET') return { result: args.map((key) => stale(String(key))) };
              if (upper === 'HMGET') return { result: args.slice(1).map(() => null) };
              if (upper === 'SMEMBERS') return { result: [] };
              if (upper === 'GET') return { result: null };
              return { result: 'OK' };
            }));
          }
          if (url.includes('/smembers/')) return Response.json({ result: [] });
          if (url.includes('/get/')) return Response.json({ result: null });
          return Response.json({ result: 'OK' });
        }
        if (feedUrls.has(url)) upstream += 1;
        return new Response(null, { status: 304 });
      } finally {
        pending -= 1;
      }
    }) as typeof fetch;

    let upstreamAtBuildLog = -1;
    let buildLog = '';
    // Every line the build logs after its feed phase, with the upstream calls
    // made by then: the stages after the feed phase must not overlap either.
    const laterLines: Array<{ line: string; upstream: number }> = [];
    const onLog = (line: unknown) => {
      if (typeof line !== 'string') return;
      if (line.startsWith('[digest-attempts] variant=energy')) {
        upstreamAtBuildLog = upstream;
        buildLog = line;
      } else if (buildLog && line.startsWith('[digest]')) {
        laterLines.push({ line: line.slice(0, 60), upstream });
      }
    };
    t.mock.method(console, 'info', onLog);
    t.mock.method(console, 'warn', onLog);

    const scope = { requestId: 'build' } as unknown as Parameters<typeof runWithUsageScope>[0];
    await runWithUsageScope(scope, () => listFeedDigest(
      { request: new Request('https://www.worldmonitor.app/api/news/v1/list-feed-digest?variant=energy&lang=en') } as never,
      { variant: 'energy', lang: 'en' },
    ));

    const started = Number(/"refresh":(\d+)/.exec(buildLog)?.[1]);
    assert.ok(started > 0, `the build found feeds due for a refresh: ${buildLog}`);
    assert.equal(upstreamAtBuildLog, 0, 'no refresh reached upstream while the build was fetching feeds');
    assert.ok(laterLines.length > 0, 'the build logged from a stage after its feed phase');
    assert.deepEqual(laterLines.filter((entry) => entry.upstream > 0), [], 'no refresh reached upstream during the stages after the feed phase');
    assert.ok(locksAtPublication.length > 0, 'the handler published the snapshot after the build');
    assert.deepEqual(locksAtPublication.filter((locks) => locks > 0), [], 'no refresh started while the handler was publishing the snapshot');
    for (let i = 0; i < 200 && (upstream < started || pending > 0); i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.equal(upstream, started, 'every refresh the build asked for ran once the request was over');
    await new Promise((r) => setTimeout(r, 20));
  });

  it('counts the background work each request starts, by kind (#12439)', async () => {
    install(() => new Response(null, { status: 304 }));
    const scope = (requestId: string) => ({ requestId } as unknown as Parameters<typeof runWithUsageScope>[0]);
    const due = await parsed(['Story'], { fetchedAt: Date.now() - 10 * 60_000, validators: { etag: '"v1"' } });

    const first = await runWithUsageScope(scope('a'), async () => {
      seed(due);
      await fetchAndParseRss(FEED, VARIANT, new AbortController().signal);
      seed({ items: [], parsedTotal: 0, droppedUndated: 0, attempt: { source: 'direct', failure: 'direct-error', negativeCache: false }, retryAt: Date.now() - 1 });
      await fetchAndParseRss(FEED, VARIANT, new AbortController().signal);
      return __testing__.backgroundTaskCounts();
    });
    assert.deepEqual(first, { refresh: 1, retry: 1, probe: 0 });

    const second = await runWithUsageScope(scope('b'), async () => __testing__.backgroundTaskCounts());
    assert.deepEqual(second, { refresh: 0, retry: 0, probe: 0 }, 'another request starts from zero');

    seed(due);
    await fetchAndParseRss(FEED, VARIANT, new AbortController().signal);
    assert.equal(__testing__.backgroundTaskCounts(), null, 'work started outside a request is not reported as one request\'s');
    await __testing__.settleFeedProbes();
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

describe('failed feed retries (#12439)', () => {
  const RETRY_MIN_MS = 5 * 60_000;
  const RETRY_MAX_MS = RETRY_MIN_MS + 75_000;
  const FAILED_TTL_S = 1800;
  const failedEntry = (retryAt?: number): ParseResult => ({
    items: [],
    parsedTotal: 0,
    droppedUndated: 0,
    attempt: { source: 'direct', failure: 'direct-error', negativeCache: false },
    ...(retryAt === undefined ? {} : { retryAt }),
  });

  it('stores a failure with a retry time five to six minutes out, and serves it until then', async () => {
    install(() => new Response('down', { status: 503 }));
    const before = Date.now();
    await fetchAndParseRss(FEED, VARIANT, new AbortController().signal);
    const entry = cachedEntry();
    assert.ok(entry.retryAt! >= before + RETRY_MIN_MS && entry.retryAt! <= Date.now() + RETRY_MAX_MS, `retryAt ${entry.retryAt! - before} ms out`);
    assert.equal(redis.expires.get(KEY), FAILED_TTL_S, 'the failure outlives its retry time, so no build refetches it');

    const next = await fetchAndParseRss(FEED, VARIANT, new AbortController().signal);
    await __testing__.settleFeedProbes();
    assert.equal(next.attempt?.negativeCache, true);
    assert.equal(upstreamCalls.length, 1, 'a failure that is not yet due is neither refetched nor retried');
  });

  it('serves a due failure without waiting on upstream, and the next build reads the recovered feed', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    install(() => new Response(rss(['Back online']), { status: 200 }));
    seed(failedEntry(Date.now() - 1));
    const origin = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === FEED.url) await gate;
      return origin(input, init);
    }) as typeof fetch;

    const served = await fetchAndParseRss(FEED, VARIANT, new AbortController().signal);
    assert.equal(served.attempt?.negativeCache, true, 'the build is not held up by a feed known to be failing');
    assert.equal(served.items.length, 0);
    release();
    await __testing__.settleFeedProbes();
    assert.equal(cachedEntry().items[0]?.title, 'Back online');
    const next = await fetchAndParseRss(FEED, VARIANT, new AbortController().signal);
    assert.equal(next.items[0]?.title, 'Back online');
  });

  it('pushes the next retry out when a retry fails again', async () => {
    install(() => new Response('still down', { status: 503 }));
    const dueAt = Date.now() - 1;
    seed(failedEntry(dueAt));
    redis.expires.set(KEY, 40);
    const before = Date.now();
    await fetchAndParseRss(FEED, VARIANT, new AbortController().signal);
    await __testing__.settleFeedProbes();
    assert.equal(upstreamCalls.length, 1, 'the due failure was retried once');
    const entry = cachedEntry();
    assert.equal(entry.attempt?.failure, 'direct-error');
    assert.ok(entry.retryAt! >= before + RETRY_MIN_MS, 'the next retry is five minutes out again');
    assert.equal(redis.expires.get(KEY), FAILED_TTL_S, 'the failure is kept for another half hour');

    await fetchAndParseRss(FEED, VARIANT, new AbortController().signal);
    await __testing__.settleFeedProbes();
    assert.equal(upstreamCalls.length, 1, 'the next build does not retry it again');
  });

  it('keeps a healthy parse another build stored while a retry waited on upstream', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    install(() => new Response('down', { status: 503 }));
    seed(failedEntry(Date.now() - 1));
    const origin = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === FEED.url) await gate;
      return origin(input, init);
    }) as typeof fetch;

    await fetchAndParseRss(FEED, VARIANT, new AbortController().signal);
    const healthy = await parsed(['Fetched by another build'], { fetchedAt: Date.now(), parsedAt: Date.now() });
    seed(healthy);
    redis.expires.set(KEY, 3600);
    release();
    await __testing__.settleFeedProbes();
    assert.deepEqual(cachedEntry(), healthy, 'a failed retry must not replace a healthy parse');
    assert.equal(redis.expires.get(KEY), 3600, 'nor change how long it lives');
  });

  it('a retry that finds a feed with no items replaces only the failure it read', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    install(() => new Response(rss([]), { status: 200 }));
    seed(failedEntry(Date.now() - 1));
    const origin = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === FEED.url) await gate;
      return origin(input, init);
    }) as typeof fetch;

    await fetchAndParseRss(FEED, VARIANT, new AbortController().signal);
    // The failure expired while the retry waited, and another build stored a healthy parse.
    const healthy = await parsed(['Fetched by another build'], { fetchedAt: Date.now(), parsedAt: Date.now() });
    seed(healthy);
    redis.expires.set(KEY, 3600);
    release();
    await __testing__.settleFeedProbes();
    assert.deepEqual(cachedEntry(), healthy, 'an empty answer must not replace a healthy parse');
    assert.equal(redis.expires.get(KEY), 3600);

    // A retry that still finds its own failure stores the empty answer.
    const other = { name: 'Empty Feed', url: 'https://feeds.example.org/empty.xml' };
    const otherKey = rssFeedCacheKey(VARIANT, other.url);
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => (
      String(input) === other.url ? new Response(rss([]), { status: 200 }) : origin(input, init)
    )) as typeof fetch;
    redis.redis.set(otherKey, JSON.stringify(failedEntry(Date.now() - 1)));
    await fetchAndParseRss(other, VARIANT, new AbortController().signal);
    await __testing__.settleFeedProbes();
    const stored = JSON.parse(redis.redis.get(otherKey)!) as ParseResult;
    assert.equal(stored.attempt?.failure, null, 'the feed answered, so it is no longer a failure');
    assert.equal(stored.items.length, 0);
    assert.equal(redis.expires.get(otherKey), 300);
  });

  it('retries a due failure once across concurrent builds', async () => {
    install(() => new Response('down', { status: 503 }));
    seed(failedEntry(Date.now() - 1));
    await Promise.all([
      fetchAndParseRss(FEED, VARIANT, new AbortController().signal),
      fetchAndParseRss(FEED, VARIANT, new AbortController().signal),
      fetchAndParseRss(FEED, VARIANT, new AbortController().signal),
    ]);
    await __testing__.settleFeedProbes();
    assert.equal(upstreamCalls.length, 1);
  });

  it('retries a failure cached before retry times existed, and stores one', async () => {
    install(() => new Response('down', { status: 503 }));
    seed(failedEntry());
    const before = Date.now();
    await fetchAndParseRss(FEED, VARIANT, new AbortController().signal);
    await __testing__.settleFeedProbes();
    assert.equal(upstreamCalls.length, 1);
    assert.ok(cachedEntry().retryAt! >= before + RETRY_MIN_MS);
  });

  it('in the desktop sidecar stores a failed retry again, and leaves a healthy parse stored meanwhile', async () => {
    process.env.LOCAL_API_MODE = 'tauri-sidecar';
    install(() => new Response('down', { status: 503 }));
    const { sidecarCacheGet, sidecarCacheSet } = await import('../server/_shared/sidecar-cache');
    const sidecarFeed = { name: 'Sidecar Feed', url: 'https://feeds.example.org/sidecar.xml' };
    const sidecarKey = rssFeedCacheKey(VARIANT, sidecarFeed.url);
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input) === sidecarFeed.url) { upstreamCalls.push(new Headers()); return new Response('down', { status: 503 }); }
      throw new Error(`unexpected fetch ${String(input)}`);
    }) as typeof fetch;
    sidecarCacheSet(sidecarKey, failedEntry(Date.now() - 1), 1800);
    const before = Date.now();
    await fetchAndParseRss(sidecarFeed, VARIANT, new AbortController().signal);
    await __testing__.settleFeedProbes();
    assert.equal(upstreamCalls.length, 1);
    assert.ok((sidecarCacheGet(sidecarKey) as ParseResult).retryAt! >= before + RETRY_MIN_MS);

    const otherFeed = { name: 'Sidecar Feed 2', url: 'https://feeds.example.org/sidecar-2.xml' };
    const otherKey = rssFeedCacheKey(VARIANT, otherFeed.url);
    const healthy = await parsed(['Fetched by another build']);
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input) === otherFeed.url) { sidecarCacheSet(otherKey, healthy, 3600); return new Response('down', { status: 503 }); }
      throw new Error(`unexpected fetch ${String(input)}`);
    }) as typeof fetch;
    sidecarCacheSet(otherKey, failedEntry(Date.now() - 1), 1800);
    await fetchAndParseRss(otherFeed, VARIANT, new AbortController().signal);
    await __testing__.settleFeedProbes();
    assert.deepEqual(sidecarCacheGet(otherKey), healthy);
  });

  it('never retries a feed that answered with no items', async () => {
    install(() => { throw new Error('upstream must not be called'); });
    seed({ items: [], parsedTotal: 0, droppedUndated: 0, attempt: { source: 'direct', failure: null, negativeCache: false }, fetchedAt: 0 });
    const served = await fetchAndParseRss(FEED, VARIANT, new AbortController().signal);
    await __testing__.settleFeedProbes();
    assert.equal(served.attempt?.failure, null);
    assert.equal(upstreamCalls.length, 0);
  });
});

describe('background work timeout and queue bounds (#12439)', () => {
  const createUsageScope = (
    requestId: string,
    waitUntils: Promise<unknown>[],
    onWaitUntil?: () => void,
  ) => ({
    requestId,
    ctx: {
      waitUntil: (p: Promise<unknown>) => {
        onWaitUntil?.();
        waitUntils.push(p);
      },
    },
  }) as unknown as Parameters<typeof runWithUsageScope>[0];

  const advanceMockSeconds = async (t: { mock: { timers: { tick: (ms: number) => void } } }, seconds: number) => {
    for (let i = 0; i < seconds; i += 1) {
      t.mock.timers.tick(1_000);
      await new Promise((resolve) => setImmediate(resolve));
    }
  };

  it('deduplicates concurrent in-isolate background refreshes instead of stacking duplicate queue entries', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const waitUntilsA: Promise<unknown>[] = [];
    const waitUntilsB: Promise<unknown>[] = [];
    install(() => new Response(rss(['Refreshed story']), { status: 200 }));
    const stale = await parsed(['Stale story'], { fetchedAt: Date.now() - 10 * 60_000 });
    seed(stale);
    const origin = globalThis.fetch;
    let lockCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = String(input);
      if (href.startsWith('https://redis.example') && String(init?.body ?? '').includes('rss:feed-refresh-lock:')) {
        lockCalls += 1;
      }
      if (href === FEED.url) await gate;
      return origin(input, init);
    }) as typeof fetch;

    const scopeA = createUsageScope('req-a', waitUntilsA);
    const scopeB = createUsageScope('req-b', waitUntilsB);

    await runWithUsageScope(scopeA, () => fetchAndParseRss(FEED, VARIANT, new AbortController().signal));
    await runWithUsageScope(scopeB, () => fetchAndParseRss(FEED, VARIANT, new AbortController().signal));

    assert.equal(waitUntilsA.length, 1, 'first request registers the background refresh');
    assert.equal(waitUntilsB.length, 0, 'second request skips queuing a duplicate for an in-flight refresh');

    release();
    await Promise.all(waitUntilsA);
    assert.equal(lockCalls, 1, 'duplicate request did not spend a second Redis lock call');
    assert.equal(upstreamCalls.length, 1);
  });

  it('bounds a background task that ignores abort, releases its slot, and logs the hung feed', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const waitUntils: Promise<unknown>[] = [];
    const warnings: string[] = [];
    t.mock.method(console, 'warn', (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    });

    const stale = await parsed(['Stale story'], { fetchedAt: Date.now() - 10 * 60_000 });
    const feeds = Array.from({ length: 21 }, (_, i) => ({
      name: `Hung Feed ${i}`,
      url: `https://hung-${i}.example.org/rss.xml`,
    }));
    redis = createRedisFetch({});
    for (const feed of feeds) {
      redis.redis.set(rssFeedCacheKey(VARIANT, feed.url), JSON.stringify(stale));
    }
    let survivorFetched = 0;
    const survivor = feeds[20]!;
    const hangIgnoringAbort = () => new Promise<Response>(() => {});
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = String(input);
      if (new URL(href).host === 'redis.example') return redis.fetchImpl(input, init);
      if (href === survivor.url) {
        survivorFetched += 1;
        return new Response(rss(['Recovered']), { status: 200 });
      }
      return await hangIgnoringAbort();
    }) as typeof fetch;

    const scope = createUsageScope('hung-test', waitUntils);

    await runWithUsageScope(scope, async () => {
      for (let i = 0; i < 20; i += 1) {
        await fetchAndParseRss(feeds[i]!, VARIANT, new AbortController().signal);
      }
    });

    let settled = false;
    const allDone = Promise.all(waitUntils).then(() => { settled = true; });
    assert.equal(waitUntils.length, 20);

    await advanceMockSeconds(t, 65);
    assert.equal(settled, true, 'waitUntil promises must settle well before the 300 s function timeout');
    await allDone;
    assert.ok(
      warnings.some((line) => line.includes('[feed-background]') && line.includes('hung-0.example.org')),
      `expected hung-task diagnostic warning, got: ${warnings.join(' | ')}`,
    );

    const survivorWait: Promise<unknown>[] = [];
    const survivorScope = createUsageScope('survivor', survivorWait);
    await runWithUsageScope(survivorScope, () => fetchAndParseRss(survivor, VARIANT, new AbortController().signal));
    await Promise.all(survivorWait);
    assert.equal(survivorFetched, 1, 'released slots allow later refreshes to run');
  });

  it('drops a queued background task when its queue-wait budget expires instead of waiting indefinitely', async (t) => {
    const startNow = Date.now();
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: startNow });
    t.mock.method(console, 'warn', () => {});
    const stale = await parsed(['Stale story'], { fetchedAt: startNow - 10 * 60_000 });
    const THREE_CONCURRENCY_WAVES = 3 * 20;
    const blockers = Array.from({ length: THREE_CONCURRENCY_WAVES }, (_, i) => ({
      name: `Slow Feed ${i}`,
      url: `https://slow-${i}.example.org/rss.xml`,
    }));
    const queuedFeed = { name: 'Queued Feed', url: 'https://queued.example.org/rss.xml' };
    const recoveryFeeds = Array.from({ length: 20 }, (_, i) => ({
      name: `Recovery Feed ${i}`,
      url: `https://recovery-${i}.example.org/rss.xml`,
    }));
    redis = createRedisFetch({});
    for (const feed of [...blockers, queuedFeed, ...recoveryFeeds]) {
      redis.redis.set(rssFeedCacheKey(VARIANT, feed.url), JSON.stringify(stale));
    }

    let blockersStarted = 0;
    let queuedFetched = 0;
    let recoveryActive = 0;
    let recoveryPeak = 0;
    let releaseRecovery!: () => void;
    const recoveryGate = new Promise<void>((resolve) => { releaseRecovery = resolve; });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = String(input);
      if (new URL(href).host === 'redis.example') return redis.fetchImpl(input, init);
      if (href === queuedFeed.url) {
        queuedFetched += 1;
        return new Response(rss(['Should not run after deadline']), { status: 200 });
      }
      if (href.startsWith('https://recovery-')) {
        recoveryActive += 1;
        recoveryPeak = Math.max(recoveryPeak, recoveryActive);
        await recoveryGate;
        recoveryActive -= 1;
        return new Response(null, { status: 304 });
      }
      blockersStarted += 1;
      return await new Promise<Response>(() => {});
    }) as typeof fetch;

    const blockerWait: Promise<unknown>[] = [];
    const queuedWait: Promise<unknown>[] = [];
    const blockerScope = createUsageScope('blockers', blockerWait);
    const queuedScope = createUsageScope('queued', queuedWait);

    await runWithUsageScope(blockerScope, async () => {
      for (const feed of blockers) await fetchAndParseRss(feed, VARIANT, new AbortController().signal);
    });
    for (let i = 0; i < 50 && blockersStarted < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(blockersStarted, 20);

    await runWithUsageScope(queuedScope, () => fetchAndParseRss(queuedFeed, VARIANT, new AbortController().signal));
    assert.equal(queuedWait.length, 1);

    let queuedSettled = false;
    void Promise.all(queuedWait).then(() => { queuedSettled = true; });
    await advanceMockSeconds(t, 65);
    assert.equal(queuedSettled, true, 'queued task settles when its budget expires');
    await Promise.all(blockerWait);
    assert.equal(queuedFetched, 0, 'expired queued task is removed and does not run after all waves clear');

    // Verify all 20 concurrency slots are free after queue expiry (no slot leak).
    const recoveryWait: Promise<unknown>[] = [];
    const recoveryScope = createUsageScope('recovery', recoveryWait);
    await runWithUsageScope(recoveryScope, async () => {
      for (const feed of recoveryFeeds) await fetchAndParseRss(feed, VARIANT, new AbortController().signal);
    });
    for (let i = 0; i < 50 && recoveryPeak < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(recoveryPeak, 20, 'all 20 background concurrency slots remain available after queue expiry');
    releaseRecovery();
    await Promise.all(recoveryWait);
  });

  it('skips a probe without burning its Redis lock when remaining background budget is too short for both legs', async (t) => {
    const startNow = Date.now();
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: startNow });
    const deadline = new AbortController();
    const nextDeadline = new AbortController();
    redis = createRedisFetch({});
    let upstreamCount = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = String(input);
      if (new URL(href).host === 'redis.example') return redis.fetchImpl(input, init);
      if (href === FEED.url) {
        upstreamCount += 1;
        if (upstreamCount === 1) {
          deadline.abort();
          throw new DOMException('Aborted', 'AbortError');
        }
        if (upstreamCount === 2) {
          nextDeadline.abort();
          throw new DOMException('Aborted', 'AbortError');
        }
        return new Response(rss(['Recovered by background probe']), { status: 200 });
      }
      throw new Error(`unexpected fetch ${href}`);
    }) as typeof fetch;

    const shortHold = __testing__.createRefreshHold(6_000);
    shortHold.buildStarted();
    await fetchAndParseRss(FEED, VARIANT, deadline.signal, undefined, { afterBuild: shortHold.add });
    shortHold.buildOver();
    await shortHold.handlerOver();

    assert.equal(upstreamCount, 1, 'short-budget probe skips upstream rather than aborting mid-leg');
    assert.equal(
      redis.redis.has(`rss:feed-probe-lock:v1:${VARIANT}:${FEED.url}`),
      false,
      'skipped probe does not burn the Redis probe lock',
    );

    // Full-budget control: a second deadline-cut foreground fetch schedules a
    // background probe that acquires the lock, fetches upstream, and caches it.
    const fullHold = __testing__.createRefreshHold(60_000);
    fullHold.buildStarted();
    await fetchAndParseRss(FEED, VARIANT, nextDeadline.signal, undefined, { afterBuild: fullHold.add });
    assert.equal(upstreamCount, 2, 'foreground attempt aborted before probe release');
    fullHold.buildOver();
    await fullHold.handlerOver();

    assert.equal(upstreamCount, 3, 'full-budget background probe ran and fetched the recovered feed');
    assert.equal(
      redis.redis.has(`rss:feed-probe-lock:v1:${VARIANT}:${FEED.url}`),
      true,
      'full-budget background probe acquired the Redis probe lock',
    );
    assert.equal(cachedEntry()?.items[0]?.title, 'Recovered by background probe');

    // Short-budget refresh also skips before acquiring the 120 s refresh lock.
    const staleRefreshFeed = { name: 'Short Refresh', url: 'https://short-refresh.example.org/rss.xml' };
    const staleEntry = await parsed(['Old item'], { fetchedAt: startNow - 10 * 60_000 });
    redis.redis.set(rssFeedCacheKey(VARIANT, staleRefreshFeed.url), JSON.stringify(staleEntry));
    const tinyRefreshHold = __testing__.createRefreshHold(1_500);
    tinyRefreshHold.buildStarted();
    await fetchAndParseRss(staleRefreshFeed, VARIANT, new AbortController().signal, undefined, { afterBuild: tinyRefreshHold.add });
    tinyRefreshHold.buildOver();
    await tinyRefreshHold.handlerOver();
    assert.equal(
      redis.redis.has(`rss:feed-refresh-lock:v1:${VARIANT}:${staleRefreshFeed.url}`),
      false,
      'short-budget refresh skips before burning the refresh lock',
    );
  });

  it('bounds a background probe with an abortable signal and prevents recursive background scheduling inside active scopes', async (t) => {
    const startNow = Date.now();
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: startNow });
    const deadline = new AbortController();
    redis = createRedisFetch({});
    let upstreamCount = 0;
    let probeSignalAborted = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = String(input);
      if (new URL(href).host === 'redis.example') return redis.fetchImpl(input, init);
      if (href === FEED.url) {
        upstreamCount += 1;
        if (upstreamCount === 1) {
          deadline.abort();
          throw new DOMException('Aborted', 'AbortError');
        }
        return await new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => {
            probeSignalAborted = true;
            reject(new DOMException('Aborted', 'AbortError'));
          }, { once: true });
        });
      }
      throw new Error(`unexpected fetch ${href}`);
    }) as typeof fetch;

    const hold = __testing__.createRefreshHold(60_000);
    hold.buildStarted();
    await fetchAndParseRss(FEED, VARIANT, deadline.signal, undefined, { afterBuild: hold.add });
    hold.buildOver();
    const settledPromise = hold.handlerOver();
    assert.ok(settledPromise, 'probe was held and released with a bounded promise');

    let probeSettled = false;
    void settledPromise.then(() => { probeSettled = true; });
    for (let i = 0; i < 50 && upstreamCount < 2; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(upstreamCount, 2, 'probe reached upstream fetch');
    await advanceMockSeconds(t, 29);
    assert.equal(probeSignalAborted, true, 'background task budget aborted the hanging probe fetch signal');
    assert.equal(probeSettled, true, 'background probe settles within its bounded task budget');
    assert.equal(upstreamCount, 2, 'only the initial attempt and one bounded probe ran');

    // Cross-kind recursion guard: a probe hitting a cached due-refresh entry
    // inside an active usage scope must not schedule a background refresh.
    const dueFeed = { name: 'Due Feed', url: 'https://due-probe.example.org/rss.xml' };
    const dueStale = await parsed(['Stale cached'], { fetchedAt: Date.now() - 10 * 60_000 });
    const dueDeadline = new AbortController();
    let dueCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = String(input);
      if (new URL(href).host === 'redis.example') return redis.fetchImpl(input, init);
      if (href === dueFeed.url) {
        dueCalls += 1;
        if (dueCalls === 1) {
          dueDeadline.abort();
          throw new DOMException('Aborted', 'AbortError');
        }
        return new Response(rss(['Should not refresh recursively']), { status: 200 });
      }
      throw new Error(`unexpected fetch ${href}`);
    }) as typeof fetch;

    const waitUntils: Promise<unknown>[] = [];
    const activeScope = createUsageScope('probe-recursion-guard', waitUntils);
    await runWithUsageScope(activeScope, async () => {
      const dueHold = __testing__.createRefreshHold(60_000);
      dueHold.buildStarted();
      await fetchAndParseRss(dueFeed, VARIANT, dueDeadline.signal, undefined, { afterBuild: dueHold.add });
      // Another build populated a due-refresh entry before the probe runs.
      redis.redis.set(rssFeedCacheKey(VARIANT, dueFeed.url), JSON.stringify(dueStale));
      dueHold.buildOver();
      await dueHold.handlerOver();
    });
    assert.equal(waitUntils.length, 0, 'probe hitting a due-refresh cache entry inside an active scope never schedules a recursive refresh');
    assert.equal(dueCalls, 1, 'no recursive refresh fetch ran after the probe read the due-refresh entry');
  });

  it('holds failed-feed retries and deadline-cut probes behind afterBuild during a digest build', async () => {
    install(() => new Response('down', { status: 503 }));
    seed({
      items: [],
      parsedTotal: 0,
      droppedUndated: 0,
      attempt: { source: 'direct', failure: 'direct-error', negativeCache: false },
      retryAt: Date.now() - 1,
    });
    const afterBuild: Array<() => void> = [];
    await fetchAndParseRss(FEED, VARIANT, new AbortController().signal, undefined, { afterBuild: (start) => { afterBuild.push(start); } });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(upstreamCalls.length, 0, 'retry does not hit upstream while the build is still running');
    assert.equal(afterBuild.length, 1);
    afterBuild[0]!();
    await __testing__.settleFeedProbes();
    assert.equal(upstreamCalls.length, 1, 'retry runs once released');

    const deadline = new AbortController();
    const probeFeed = { name: 'Cut Feed', url: 'https://cut.example.org/rss.xml' };
    let cutCalls = 0;
    install(() => {
      cutCalls += 1;
      if (cutCalls === 1) {
        deadline.abort();
        throw new DOMException('Aborted', 'AbortError');
      }
      return new Response(rss(['Probe ok']), { status: 200 });
    }, probeFeed);
    const probeAfterBuild: Array<() => void> = [];
    await fetchAndParseRss(probeFeed, VARIANT, deadline.signal, undefined, { afterBuild: (start) => { probeAfterBuild.push(start); } });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(cutCalls, 1, 'probe does not run while build is still active');
    assert.equal(probeAfterBuild.length, 1);
    probeAfterBuild[0]!();
    await __testing__.settleFeedProbes();
    assert.equal(cutCalls, 2, 'probe runs once released');
  });

  it('registers one bounded waitUntil synchronously in listFeedDigest before returning', async () => {
    process.env.DIGEST_FEED_PREFETCH = '1';
    const { allEntries } = __testing__.buildDigestFeedBatches('energy', 'fr');
    const feedsByKey = new Map(allEntries.map(({ feed }) => [rssFeedCacheKey('energy', feed.url), feed]));
    const fetchedAt = Date.now() - 10 * 60_000;
    const stale = (key: string): string | null => {
      const feed = feedsByKey.get(key);
      if (!feed) return null;
      const xml = `<?xml version="1.0"?><rss><channel><item><title>Headline from ${feed.name}</title>
        <link>${new URL('/story', feed.url).href}</link><pubDate>${new Date().toUTCString()}</pubDate></item></channel></rss>`;
      return JSON.stringify({ ...__testing__.parseRssXml(xml, feed, 'energy')!, fetchedAt, parsedAt: fetchedAt });
    };
    let upstream = 0;
    let releaseUpstream!: () => void;
    const upstreamGate = new Promise<void>((resolve) => { releaseUpstream = resolve; });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://redis.example')) {
        if (url.endsWith('/pipeline') || url.endsWith('/multi-exec')) {
          const cmds = JSON.parse(String(init?.body ?? '[]')) as Array<Array<string | number>>;
          return Response.json(cmds.map(([verb, ...args]) => {
            const upper = String(verb).toUpperCase();
            if (upper === 'MGET') return { result: args.map((key) => stale(String(key))) };
            if (upper === 'HMGET') return { result: args.slice(1).map(() => null) };
            if (upper === 'SMEMBERS') return { result: [] };
            if (upper === 'GET') return { result: null };
            return { result: 'OK' };
          }));
        }
        if (url.includes('/smembers/')) return Response.json({ result: [] });
        if (url.includes('/get/')) return Response.json({ result: null });
        return Response.json({ result: 'OK' });
      }
      upstream += 1;
      await upstreamGate;
      return new Response(null, { status: 304 });
    }) as typeof fetch;

    let returned = false;
    const waitUntils: Promise<unknown>[] = [];
    let lateWaitUntil = false;
    const scope = createUsageScope('single-wait-until', waitUntils, () => {
      if (returned) lateWaitUntil = true;
    });

    await runWithUsageScope(scope, () => listFeedDigest(
      { request: new Request('https://www.worldmonitor.app/api/news/v1/list-feed-digest?variant=energy&lang=fr') } as never,
      { variant: 'energy', lang: 'fr' },
    ));
    returned = true;

    assert.equal(waitUntils.length, 1, 'digest handler registers a single aggregate waitUntil for all held background tasks');
    let waitSettled = false;
    const waitAll = Promise.all(waitUntils).then(() => { waitSettled = true; });
    for (let i = 0; i < 50 && upstream === 0; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.ok(upstream > 0, 'released refreshes reached upstream fetch');
    assert.equal(waitSettled, false, 'aggregate waitUntil stays pending while upstream refreshes are in flight');
    releaseUpstream();
    await waitAll;
    assert.equal(waitSettled, true, 'aggregate waitUntil settles once refreshes finish');
    assert.equal(lateWaitUntil, false, 'no waitUntil call happens after listFeedDigest returns');
  });

  it('releases held tasks after the abort grace window, keeps tracking late additions until buildOver, and bounds total wait', async (t) => {
    const startNow = Date.now();
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: startNow });

    // 1. Key deduplication + normal handlerOver-before-buildOver release.
    const normalHold = __testing__.createRefreshHold(10_000, 2_000);
    normalHold.buildStarted();
    let normalLaunches = 0;
    let finishNormalTask!: () => void;
    const normalTaskPromise = new Promise<void>((resolve) => { finishNormalTask = resolve; });
    assert.equal(normalHold.add(() => { normalLaunches += 1; return normalTaskPromise; }, 'probe:full:a'), true);
    assert.equal(normalHold.add(() => { normalLaunches += 1; return normalTaskPromise; }, 'probe:full:a'), false, 'duplicate key is rejected');
    const normalWait = normalHold.handlerOver();
    assert.ok(normalWait);
    assert.equal(normalLaunches, 0, 'held while build is still unwinding');
    let normalSettled = false;
    void normalWait.then(() => { normalSettled = true; });

    normalHold.buildOver();
    assert.equal(normalLaunches, 1, 'releases once buildOver arrives and launches duplicate key only once');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(normalSettled, false, 'awaits the released async task');
    finishNormalTask();
    await normalWait;
    assert.equal(normalSettled, true);

    // 2. Late add() after the 2 s grace window (before buildOver) stays tracked by handlerOver.
    const lateHold = __testing__.createRefreshHold(10_000, 2_000);
    lateHold.buildStarted();
    let lateStarted = 0;
    let finishLateTask!: () => void;
    const lateTaskPromise = new Promise<void>((resolve) => { finishLateTask = resolve; });
    const lateWait = lateHold.handlerOver();
    assert.ok(lateWait);
    let lateSettled = false;
    void lateWait.then(() => { lateSettled = true; });

    await advanceMockSeconds(t, 2);
    assert.equal(lateSettled, false, 'aggregate stays open while build is still running after grace release');
    lateHold.add(() => { lateStarted += 1; return lateTaskPromise; }, 'probe:full:late');
    assert.equal(lateStarted, 1, 'late addition launches immediately after grace release');
    lateHold.buildOver();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(lateSettled, false, 'aggregate keeps awaiting the late-added task after buildOver');
    finishLateTask();
    await lateWait;
    assert.equal(lateSettled, true, 'aggregate settles once both buildOver and the late task complete');

    // 3. Hung build never calls buildOver: grace timer releases held probes at 2 s
    //    instead of starving them, and total wait still settles at the deadline.
    const hungHold = __testing__.createRefreshHold(10_000, 2_000);
    hungHold.buildStarted();
    let startedAfterGrace = 0;
    hungHold.add(() => { startedAfterGrace += 1; return new Promise<void>(() => {}); }, 'probe:full:b');
    const hungWait = hungHold.handlerOver();
    assert.ok(hungWait, 'returns a promise while the build is still running');
    assert.equal(startedAfterGrace, 0);
    let hungSettled = false;
    void hungWait.then(() => { hungSettled = true; });

    await advanceMockSeconds(t, 2);
    assert.equal(startedAfterGrace, 1, 'held probes release after the 2 s abort grace window even if a hung build never calls buildOver');
    assert.equal(hungSettled, false, 'still awaits the released work up to the background deadline');

    await advanceMockSeconds(t, 8);
    assert.equal(hungSettled, true, 'handlerOver promise still settles at the background deadline');
  });

  it('skips relay fallbacks, renewals, and cache writes in refreshFeedCache when aborted or expired, and cancels unused response bodies', async () => {
    process.env.WS_RELAY_URL = 'https://relay.example';
    const baseCached = await parsed(['Old headline'], {
      fetchedAt: Date.now() - 10 * 60_000,
      parsedAt: Date.now() - 10 * 60_000,
      validators: { etag: '"v1"' },
    });

    // 1. Expired deadline skips lock and upstream fetch entirely.
    let fetches = 0;
    redis = createRedisFetch({});
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).host === 'redis.example') return redis.fetchImpl(input, init);
      fetches += 1;
      return new Response(rss(['Fresh']), { status: 200 });
    }) as typeof fetch;
    const expiredOutcome = await refreshFeedCache(FEED, VARIANT, baseCached, new AbortController().signal, Date.now() - 1);
    assert.equal(expiredOutcome, 'failed');
    assert.equal(fetches, 0, 'expired deadline skips upstream fetch');

    // 2. Direct failure with aborted signal skips relay fallback and cancels error body.
    let relayCalls = 0;
    let bodyCancelled = false;
    const abortDuringDirect = new AbortController();
    redis = createRedisFetch({});
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = String(input);
      if (new URL(href).host === 'redis.example') return redis.fetchImpl(input, init);
      if (href.startsWith('https://relay.example')) {
        relayCalls += 1;
        return new Response(rss(['Relay']), { status: 200 });
      }
      abortDuringDirect.abort();
      const resp = new Response('blocked', { status: 403 });
      Object.defineProperty(resp, 'body', {
        value: { cancel: () => { bodyCancelled = true; return Promise.resolve(); } },
      });
      return resp;
    }) as typeof fetch;
    const abortedOutcome = await refreshFeedCache(FEED, VARIANT, baseCached, abortDuringDirect.signal, Date.now() + 30_000);
    assert.equal(abortedOutcome, 'failed');
    assert.equal(relayCalls, 0, 'aborted refresh skips Railway relay fallback');
    assert.equal(bodyCancelled, true, 'non-ok response body is cancelled on early return');

    // 3. 304 response with expired deadline cancels body and returns failed without renewing Redis.
    let notModifiedCancelled = false;
    let redisEvalCalls = 0;
    redis = createRedisFetch({});
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = String(input);
      if (new URL(href).host === 'redis.example') {
        if (href.endsWith('/pipeline')) redisEvalCalls += 1;
        return redis.fetchImpl(input, init);
      }
      const resp = new Response(null, { status: 304 });
      Object.defineProperty(resp, 'body', {
        value: { cancel: () => { notModifiedCancelled = true; return Promise.resolve(); } },
      });
      return resp;
    }) as typeof fetch;
    // Allow lock acquisition (deadline slightly ahead), then expire before 304 renewal via signal abort.
    const abortAfterLock = new AbortController();
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = String(input);
      const res = await origFetch(input, init);
      if (href === FEED.url) abortAfterLock.abort();
      return res;
    }) as typeof fetch;
    const nmOutcome = await refreshFeedCache(FEED, VARIANT, baseCached, abortAfterLock.signal, Date.now() + 30_000);
    assert.equal(nmOutcome, 'failed');
    assert.equal(notModifiedCancelled, true, '304 response body is cancelled');
    assert.equal(redisEvalCalls, 0, 'aborted 304 skips Redis renewal');

    // 4. Unconfirmed Redis pipeline on 304 renewal or unconfirmed write on 200 returns failed.
    redis = createRedisFetch({});
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = String(input);
      if (new URL(href).host === 'redis.example') {
        if (href.endsWith('/pipeline')) return new Response('redis error', { status: 500 });
        return redis.fetchImpl(input, init);
      }
      return new Response(null, { status: 304 });
    }) as typeof fetch;
    assert.equal(
      await refreshFeedCache(FEED, VARIANT, baseCached, new AbortController().signal, Date.now() + 30_000),
      'failed',
      'transport failure during 304 renewal returns failed instead of not-modified',
    );

    redis = createRedisFetch({});
    let fetched200 = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = String(input);
      if (new URL(href).host === 'redis.example') {
        if (fetched200 && (href.endsWith('/multi-exec') || (href === 'https://redis.example/' && init?.method === 'POST'))) {
          return new Response('redis write failed', { status: 500 });
        }
        return redis.fetchImpl(input, init);
      }
      fetched200 = true;
      return new Response(rss(['Fresh story']), { status: 200 });
    }) as typeof fetch;
    assert.equal(
      await refreshFeedCache(FEED, VARIANT, baseCached, new AbortController().signal, Date.now() + 30_000),
      'failed',
      'unconfirmed cache write on 200 returns failed instead of updated',
    );
    assert.equal(fetched200, true, '200 fetch ran before the unconfirmed Redis write');

    // 5. Multi-key countryItems transaction failure (/multi-exec 500) returns failed.
    redis = createRedisFetch({});
    let multiExecAttempted = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = String(input);
      if (new URL(href).host === 'redis.example') {
        if (href.endsWith('/multi-exec')) {
          multiExecAttempted = true;
          return new Response('multi-exec failed', { status: 500 });
        }
        return redis.fetchImpl(input, init);
      }
      return new Response(
        rss(['Story 1', 'Story 2', 'Story 3', 'Story 4', 'Story 5', 'Story 6']),
        { status: 200 },
      );
    }) as typeof fetch;
    assert.equal(
      await refreshFeedCache(FEED, VARIANT, baseCached, new AbortController().signal, Date.now() + 30_000),
      'failed',
      'unconfirmed MULTI/EXEC country-pool write returns failed instead of updated',
    );
    assert.equal(multiExecAttempted, true, 'full-variant 6-item parse used /multi-exec');

    // 6. Mid-lock abort returns failed instead of misreporting locked.
    redis = createRedisFetch({});
    const midLockAbort = new AbortController();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = String(input);
      if (new URL(href).host === 'redis.example') {
        midLockAbort.abort();
        throw new DOMException('Aborted', 'AbortError');
      }
      return redis.fetchImpl(input, init);
    }) as typeof fetch;
    assert.equal(
      await refreshFeedCache(FEED, VARIANT, baseCached, midLockAbort.signal, Date.now() + 30_000),
      'failed',
      'abort during lock acquisition reports failed instead of locked',
    );
  });

  it('completes a background probe across slow Redis lock/read/write and both direct and relay fetch legs within task budget', async (t) => {
    const startNow = Date.now();
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: startNow });
    process.env.WS_RELAY_URL = 'https://relay.example';
    redis = createRedisFetch({});

    const delayWithAbort = (ms: number, signal?: AbortSignal | null): Promise<void> =>
      new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        const onAbort = () => {
          clearTimeout(timer);
          reject(new DOMException('Aborted', 'AbortError'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
      });

    const deadline = new AbortController();
    let probePhase = false;
    let directAttempts = 0;
    let relayAttempts = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = String(input);
      if (new URL(href).host === 'redis.example') {
        if (probePhase) {
          const delayMs = href.includes('/get/') ? 1_200 : 4_500;
          await delayWithAbort(delayMs, init?.signal);
        }
        return redis.fetchImpl(input, init);
      }
      if (href === FEED.url) {
        directAttempts += 1;
        if (directAttempts === 1) {
          deadline.abort();
          throw new DOMException('Aborted', 'AbortError');
        }
        await delayWithAbort(7_500, init?.signal);
        return new Response('direct blocked', { status: 503 });
      }
      if (href.startsWith('https://relay.example')) {
        relayAttempts += 1;
        await delayWithAbort(7_500, init?.signal);
        return new Response(rss(['Recovered via slow relay after slow Redis']), { status: 200 });
      }
      throw new Error(`unexpected fetch ${href}`);
    }) as typeof fetch;

    const hold = __testing__.createRefreshHold(60_000);
    hold.buildStarted();
    await fetchAndParseRss(FEED, VARIANT, deadline.signal, undefined, { afterBuild: hold.add });
    probePhase = true;
    hold.buildOver();
    const waitPromise = hold.handlerOver();
    assert.ok(waitPromise);

    let settled = false;
    void waitPromise.then(() => { settled = true; });
    for (let i = 0; i < 270 && !settled; i += 1) {
      t.mock.timers.tick(100);
      await new Promise((resolve) => setImmediate(resolve));
    }
    await waitPromise;

    assert.equal(settled, true, 'probe settled within the 28 s task budget despite slow Redis + dual legs');
    assert.equal(directAttempts, 2, 'foreground attempt + probe direct leg ran');
    assert.equal(relayAttempts, 1, 'probe relay leg ran after direct failure');
    assert.equal(cachedEntry()?.items[0]?.title, 'Recovered via slow relay after slow Redis');
  });
});

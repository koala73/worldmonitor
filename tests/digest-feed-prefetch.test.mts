// buildDigest reads every feed cache key in one chunked MGET and hands the
// result to fetchAndParseRss. A confirmed key (hit or confirmed miss) must be
// served from that batch with no further Redis read; a key whose chunk failed
// must fall back to its own GET rather than be treated as absent.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { __testing__, fetchAndParseRss, listFeedDigest } from '../server/worldmonitor/news/v1/list-feed-digest';
import { rssFeedCacheKey } from '../server/worldmonitor/news/v1/_rss-cache';
import { __resetKeyPrefixCacheForTests, type BatchJsonReadResult } from '../server/_shared/redis';

const envKeys = ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'VERCEL_ENV', 'LOCAL_API_MODE'] as const;
const oldEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
const originalFetch = globalThis.fetch;
const feed = { name: 'Prefetch Fixture', url: 'https://publisher.example.test/rss.xml' };
const cacheKey = rssFeedCacheKey('full', feed.url);
// A cached prior fetch failure: returned as-is, never scheduled for refresh.
const negative = { items: [], parsedTotal: 0, attempt: { source: 'direct', failure: 'timeout', negativeCache: true } };
let calls: string[];

beforeEach(() => {
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'fixture-token';
  process.env.VERCEL_ENV = 'production';
  delete process.env.LOCAL_API_MODE;
  __resetKeyPrefixCacheForTests();
  calls = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    calls.push(`${url} ${init?.body ?? ''}`);
    assert.ok(url.startsWith('https://redis.example.test'), `no publisher fetch expected, got ${url}`);
    return Response.json({ result: JSON.stringify(negative) });
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of envKeys) {
    if (oldEnv[key] === undefined) delete process.env[key];
    else process.env[key] = oldEnv[key];
  }
  __resetKeyPrefixCacheForTests();
});

describe('fetchAndParseRss with a prefetched batch', () => {
  it('serves a confirmed hit from the batch without another Redis read', async () => {
    const prefetched: BatchJsonReadResult = { values: new Map([[cacheKey, negative]]), confirmed: new Set([cacheKey]) };
    const result = await fetchAndParseRss(feed, 'full', new AbortController().signal, prefetched);
    assert.equal(result.parsedTotal, 0);
    assert.deepEqual(calls, []);
  });

  it('falls back to its own GET when the key sat in a failed chunk', async () => {
    const prefetched: BatchJsonReadResult = { values: new Map(), confirmed: new Set() };
    const result = await fetchAndParseRss(feed, 'full', new AbortController().signal, prefetched);
    assert.equal(result.parsedTotal, 0, 'the individual read returned the cached parse');
    assert.equal(calls.length, 1);
    assert.ok(calls[0]!.includes(encodeURIComponent(cacheKey)) || calls[0]!.includes(cacheKey), calls[0]);
  });

  it('skips the individual Redis GET on a confirmed miss and fetches the feed directly', async () => {
    const nowRfc2822 = new Date().toUTCString();
    const rssXml = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Fixture</title><item><title>Confirmed Miss Story</title><link>https://publisher.example.test/story-1</link><pubDate>${nowRfc2822}</pubDate></item></channel></rss>`;
    const redisGets: string[] = [];
    let publisherFetches = 0;

    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.startsWith('https://redis.example.test')) {
        if (url.includes('/get/')) redisGets.push(url);
        if (url.endsWith('/pipeline')) {
          const cmds = JSON.parse(String(init?.body ?? '[]')) as unknown[][];
          return Response.json(cmds.map(() => ({ result: 'OK' })));
        }
        return Response.json({ result: 'OK' });
      }
      if (url === feed.url) {
        publisherFetches += 1;
        return new Response(rssXml, { status: 200, headers: { 'Content-Type': 'application/rss+xml' } });
      }
      throw new Error(`unexpected fetch ${url}`);
    };

    const prefetched: BatchJsonReadResult = { values: new Map(), confirmed: new Set([cacheKey]) };
    const result = await fetchAndParseRss(feed, 'full', new AbortController().signal, prefetched);
    assert.equal(redisGets.length, 0, 'confirmed miss must not issue an individual Redis /get/');
    assert.equal(publisherFetches, 1, 'confirmed miss should fetch upstream RSS directly');
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0]!.title, 'Confirmed Miss Story');
  });
});

function buildFixtureRssXml(url: string): string {
  const nowRfc2822 = new Date().toUTCString();
  const host = new URL(url).hostname;
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>${host}</title><item><title>Headline from ${host}</title><link>https://${host}/article-1</link><pubDate>${nowRfc2822}</pubDate></item></channel></rss>`;
}

function makeDigestMockFetch() {
  const mgetKeyBatches: string[][] = [];
  const individualFeedGets: string[] = [];
  const upstreamFetchCounts = new Map<string, number>();

  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith('https://redis.example.test')) {
      if (url.endsWith('/pipeline') || url.endsWith('/multi-exec')) {
        const cmds = JSON.parse(String(init?.body ?? '[]')) as Array<Array<string | number>>;
        return Response.json(cmds.map(([verb, ...args]) => {
          const upper = String(verb).toUpperCase();
          if (upper === 'MGET') {
            const keys = args.map(String);
            if (keys.some((k) => k.startsWith('rss:feed:'))) mgetKeyBatches.push(keys);
            return { result: keys.map(() => null) };
          }
          if (upper === 'HMGET') return { result: args.slice(1).map(() => null) };
          if (upper === 'SMEMBERS') return { result: [] };
          if (upper === 'GET') return { result: null };
          return { result: 'OK' };
        }));
      }
      if (url.includes('/get/')) {
        const decoded = decodeURIComponent(url.slice(url.indexOf('/get/') + 5));
        if (decoded.startsWith('rss:feed:')) individualFeedGets.push(decoded);
        return Response.json({ result: null });
      }
      if (url.includes('/smembers/')) return Response.json({ result: [] });
      return Response.json({ result: 'OK' });
    }
    upstreamFetchCounts.set(url, (upstreamFetchCounts.get(url) ?? 0) + 1);
    return new Response(buildFixtureRssXml(url), {
      status: 200,
      headers: { 'Content-Type': 'application/rss+xml' },
    });
  };

  return { fetchImpl, mgetKeyBatches, individualFeedGets, upstreamFetchCounts };
}

describe('buildDigest prefetch, coalescing, and depth deduplication', () => {
  it('prefetches unique feed keys via MGET and coalesces identical duplicate entries across categories', async () => {
    const mock = makeDigestMockFetch();
    globalThis.fetch = mock.fetchImpl;
    const { allEntries } = __testing__.buildDigestFeedBatches('energy', 'en');
    const expectedUniqueKeys = new Set(allEntries.map(({ feed: f }) => rssFeedCacheKey('energy', f.url)));

    const res = await listFeedDigest(
      { request: new Request('https://www.worldmonitor.app/api/news/v1/list-feed-digest?variant=energy&lang=en') } as never,
      { variant: 'energy', lang: 'en' },
    );

    const prefetchedKeys = new Set(mock.mgetKeyBatches.flat());
    assert.equal(prefetchedKeys.size, expectedUniqueKeys.size, 'buildDigest must prefetch every unique feed key via MGET');
    for (const k of expectedUniqueKeys) {
      assert.ok(prefetchedKeys.has(k), `missing prefetched MGET key ${k}`);
    }
    assert.deepEqual(mock.individualFeedGets, [], 'confirmed MGET misses must not trigger per-feed Redis GETs');
    assert.equal(
      mock.upstreamFetchCounts.get('https://oilprice.com/rss/main'),
      1,
      'duplicate identical OilPrice.com entries across live-news and energy must coalesce to one upstream fetch',
    );
    assert.equal(
      mock.upstreamFetchCounts.get('https://www.rigzone.com/news/rss/rigzone_latest.aspx'),
      1,
      'duplicate identical Rigzone entries across live-news and energy must coalesce to one upstream fetch',
    );
    assert.ok(res.categories['live-news']?.items.some((item) => item.source === 'OilPrice.com'));
    assert.ok(res.categories.energy?.items.some((item) => item.source === 'OilPrice.com'));
  });

  it('keeps distinct source attribution when two catalog entries share one feed URL', async () => {
    const mock = makeDigestMockFetch();
    globalThis.fetch = mock.fetchImpl;

    const res = await listFeedDigest(
      { request: new Request('https://www.worldmonitor.app/api/news/v1/list-feed-digest?variant=commodity&lang=en') } as never,
      { variant: 'commodity', lang: 'en' },
    );

    assert.deepEqual(mock.individualFeedGets, [], 'all commodity feed cache checks should come from MGET prefetch');
    assert.ok(
      res.categories.markets?.items.some((item) => item.source === 'CNBC Markets'),
      'markets category should retain CNBC Markets source label',
    );
    assert.ok(
      res.categories.finance?.items.some((item) => item.source === 'CNBC'),
      'finance category should retain CNBC source label rather than inheriting CNBC Markets',
    );
  });

  it('deduplicates repeated depthUrl entries in warmDepthFeeds and reuses prefetchedCache', async () => {
    const sharedDepthUrl = 'https://depth.example.test/all.xml';
    const depthKey = rssFeedCacheKey('full', sharedDepthUrl);
    const entries = [
      { category: 'world', feed: { name: 'Depth A', url: 'https://depth.example.test/a.xml', depthUrl: sharedDepthUrl } },
      { category: 'middleeast', feed: { name: 'Depth B', url: 'https://depth.example.test/b.xml', depthUrl: sharedDepthUrl } },
    ];
    let depthFetches = 0;
    const redisGets: string[] = [];

    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.startsWith('https://redis.example.test')) {
        if (url.includes('/get/')) redisGets.push(url);
        if (url.endsWith('/pipeline')) {
          const cmds = JSON.parse(String(init?.body ?? '[]')) as unknown[][];
          return Response.json(cmds.map(() => ({ result: 'OK' })));
        }
        return Response.json({ result: 'OK' });
      }
      if (url === sharedDepthUrl) {
        depthFetches += 1;
        return new Response(buildFixtureRssXml(sharedDepthUrl), {
          status: 200,
          headers: { 'Content-Type': 'application/rss+xml' },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    };

    const prefetched: BatchJsonReadResult = { values: new Map(), confirmed: new Set([depthKey]) };
    await __testing__.warmDepthFeeds(entries, 'full', new AbortController().signal, prefetched);
    assert.equal(depthFetches, 1, 'duplicate depthUrl entries must be deduplicated to one upstream fetch');
    assert.deepEqual(redisGets, [], 'confirmed depthUrl miss in prefetchedCache must skip individual Redis GET');
  });

  it('skips all Redis and upstream depth fetches in warmDepthFeeds when signal is already aborted', async () => {
    const entries = [
      { category: 'world', feed: { name: 'Depth A', url: 'https://depth.example.test/a.xml', depthUrl: 'https://depth.example.test/all.xml' } },
    ];
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls += 1;
      throw new Error('no fetch should run after deadline abort');
    };

    const aborted = new AbortController();
    aborted.abort();
    const unconfirmed: BatchJsonReadResult = { values: new Map(), confirmed: new Set() };
    await __testing__.warmDepthFeeds(entries, 'full', aborted.signal, unconfirmed);
    assert.equal(fetchCalls, 0, 'warmDepthFeeds must exit before issuing fallback getCachedJson or RSS fetches when signal is aborted');
  });

  it('bounds buildDigest MGET prefetch below OVERALL_DEADLINE_MS and falls back to live RSS when MGET stalls', async () => {
    assert.ok(
      __testing__.DIGEST_PREFETCH_TIMEOUT_MS < __testing__.OVERALL_DEADLINE_MS,
      'DIGEST_PREFETCH_TIMEOUT_MS must leave headroom under OVERALL_DEADLINE_MS for live RSS fallback',
    );
    const mock = makeDigestMockFetch();
    let mgetAborted = false;

    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.startsWith('https://redis.example.test') && url.endsWith('/pipeline')) {
        const cmds = JSON.parse(String(init?.body ?? '[]')) as Array<Array<string | number>>;
        const isFeedMget = cmds.some(([verb, ...args]) =>
          String(verb).toUpperCase() === 'MGET' && args.some((a) => String(a).startsWith('rss:feed:')));
        if (isFeedMget) {
          assert.ok(init?.signal, 'buildDigest MGET prefetch must attach a bounded AbortSignal');
          return await new Promise<Response>((_resolve, reject) => {
            init.signal!.addEventListener('abort', () => {
              mgetAborted = true;
              reject(init.signal!.reason ?? new DOMException('Timeout', 'TimeoutError'));
            }, { once: true });
          });
        }
      }
      return mock.fetchImpl(input, init);
    };

    const startedAt = Date.now();
    const res = await listFeedDigest(
      { request: new Request('https://www.worldmonitor.app/api/news/v1/list-feed-digest?variant=energy&lang=de') } as never,
      { variant: 'energy', lang: 'de' },
    );
    const elapsedMs = Date.now() - startedAt;

    assert.equal(mgetAborted, true, 'stalled MGET prefetch must abort on its bounded prefetch signal');
    assert.ok(
      elapsedMs >= __testing__.DIGEST_PREFETCH_TIMEOUT_MS - 100 && elapsedMs < __testing__.OVERALL_DEADLINE_MS,
      `buildDigest should abort prefetch around DIGEST_PREFETCH_TIMEOUT_MS and finish via live RSS fallback well within OVERALL_DEADLINE_MS, took ${elapsedMs}ms`,
    );
    assert.ok(
      (res.categories['live-news']?.items.length ?? 0) > 0,
      'live RSS fallback must still populate digest categories after a stalled MGET prefetch',
    );
  });

  it('caps concurrent per-isolate digest build slots and expires waiters that miss their slot deadline', async () => {
    const cap = __testing__.MAX_CONCURRENT_ISOLATE_DIGEST_BUILDS;
    assert.ok(cap >= 1 && cap <= 8, `expected bounded isolate build concurrency cap, got ${cap}`);

    let active = 0;
    let maxActive = 0;
    const releases: Array<() => void> = [];
    const order: number[] = [];

    const tasks = Array.from({ length: cap + 2 }, (_, idx) =>
      __testing__.withIsolateDigestBuildSlot(Date.now() + 5_000, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push(idx);
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
        active -= 1;
        return idx;
      }));

    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(active, cap, 'only MAX_CONCURRENT_ISOLATE_DIGEST_BUILDS slots may run simultaneously');

    // A waiter whose deadline expires while all slots are occupied rejects without starting work.
    let expiredRan = false;
    await assert.rejects(
      __testing__.withIsolateDigestBuildSlot(Date.now() + 15, async () => {
        expiredRan = true;
        return -1;
      }),
      /slot deadline exceeded/,
    );
    assert.equal(expiredRan, false, 'expired waiter must not start an orphaned build');

    let newcomerAdded = false;
    while (releases.length > 0) {
      const releaseOne = releases.shift()!;
      releaseOne();
      // Synchronously attempt to barge in before the woken waiter's microtask runs.
      if (!newcomerAdded) {
        newcomerAdded = true;
        const newcomer = __testing__.withIsolateDigestBuildSlot(Date.now() + 5_000, async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          order.push(99);
          active -= 1;
          return 99;
        });
        tasks.push(newcomer);
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const results = await Promise.all(tasks);
    assert.equal(maxActive, cap, 'synchronous newcomer must not barge past a woken waiter to exceed the cap');
    assert.deepEqual(results, [...Array.from({ length: cap + 2 }, (_, idx) => idx), 99]);
    assert.deepEqual(order, [...Array.from({ length: cap + 2 }, (_, idx) => idx), 99]);
  });

  it('serializes concurrent runDigestCpuStage slices with an I/O-phase turn between them', async () => {
    const events: string[] = [];
    let ioTurnFiredBetweenStages = false;

    const stageA = __testing__.runDigestCpuStage(() => {
      events.push('stageA');
      setImmediate(() => {
        events.push('io-between');
        if (!events.includes('stageB')) ioTurnFiredBetweenStages = true;
      });
      return 'A';
    });
    const stageB = __testing__.runDigestCpuStage(() => {
      events.push('stageB');
      return 'B';
    });

    const [resA, resB] = await Promise.all([stageA, stageB]);
    assert.equal(resA, 'A');
    assert.equal(resB, 'B');
    assert.equal(ioTurnFiredBetweenStages, true, `expected setImmediate I/O callback between CPU stages, got ${events.join(' -> ')}`);
  });
});

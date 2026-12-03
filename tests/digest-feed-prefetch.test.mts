// buildDigest reads every feed cache key in one chunked MGET and hands the
// result to fetchAndParseRss. A confirmed key (hit or confirmed miss) must be
// served from that batch with no further Redis read; a key whose chunk failed
// must fall back to its own GET rather than be treated as absent.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fetchAndParseRss } from '../server/worldmonitor/news/v1/list-feed-digest';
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
});

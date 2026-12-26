import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { newsHandler } from '../server/worldmonitor/news/v1/handler';
import { __resetCountryHeadlinePoolForTests } from '../server/worldmonitor/news/v1/list-country-headlines';
import { COUNTRY_HEADLINE_POOL_SCRIPT } from '../shared/country-headline-pool-script.mjs';
import { runWithUsageScope } from '../server/_shared/usage';
import { __testing__ as digest, fetchAndParseRss } from '../server/worldmonitor/news/v1/list-feed-digest';
import { rssFeedCacheKey, rssFeedCountryCacheKey } from '../server/worldmonitor/news/v1/_rss-cache';
import { REVOKED_URLS_KEY, __resetRevocationMemoForTest } from '../server/_shared/digest-revocations';
import { drainResponseHeaders } from '../server/_shared/response-headers';
import { __resetKeyPrefixCacheForTests } from '../server/_shared/redis';
import { createNewsServiceRoutes, type ListCountryHeadlinesResponse } from '../src/generated/server/worldmonitor/news/v1/service_server';
import { validateGeneratedRequest } from '../server/request-validator';
import { selectCountryHeadlines } from '../scripts/freeze-crawlable-live-pulse.mjs';
import { briefGroundingGap } from '../scripts/crawlable-developments.mjs';
import { VARIANT_FEEDS, INTEL_SOURCES } from '../server/worldmonitor/news/v1/_feeds';
import { LINK_SHARING_FEEDS } from '../src/components/CountryDeepDivePanel-news-utils';

// Each test sets its own revocations; drop the previous test's memoized read.
beforeEach(__resetRevocationMemoForTest);

const route = createNewsServiceRoutes(newsHandler, { validateRequest: validateGeneratedRequest })
  .find(entry => entry.path.endsWith('/list-country-headlines'))!;
const envKeys = ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'VERCEL_ENV', 'LOCAL_API_MODE', 'NEWS_MAX_AGE_HOURS'] as const;
const oldEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
const originalFetch = globalThis.fetch;
const entries = digest.buildDigestFeedBatches('full', 'en').allEntries;

/** Redis values, with a new expiry on every write as each feed writer sets one. */
class RedisFixture extends Map<string, unknown> {
  // Type only: a field initializer would drop what the constructor's own set() calls record.
  declare expiries: Map<string, number> | undefined;
  override set(key: string, value: unknown) {
    this.expiries ??= new Map();
    this.expiries.set(key, 1_798_000_000_000 + ++writes);
    return super.set(key, value);
  }
  override delete(key: string) {
    this.expiries?.delete(key);
    return super.delete(key);
  }
}
let writes = 0;
/** Work handed to waitUntil: the pool is stored after the response. */
let background: Promise<unknown>[] = [];
const usageScope = { ctx: { waitUntil: (task: Promise<unknown>) => { background.push(task); } } } as unknown as Parameters<typeof runWithUsageScope>[0];
let cache: RedisFixture;
let commands: string[][];
let revoked: string[];
let failRevocations: boolean;
let failCommand: ((command: string[]) => boolean) | null;
const POOL_KEY = 'news:country-headline-pool:v2';

function feed(name: string) {
  const found = entries.find(entry => entry.feed.name === name)?.feed;
  assert.ok(found, `${name} is a registered English digest feed`);
  return found;
}

function article(source: string, overrides: Record<string, unknown> = {}) {
  return { source, title: 'Palau approves maritime surveillance funding', link: 'https://islandtimes.org/palau-funding', publishedAt: Date.now() - 3600_000, ...overrides };
}

function put(source: string, items: unknown[]) {
  cache.set(rssFeedCacheKey('full', feed(source).url), { items });
}

/** A request with no pool held anywhere, so it reads the feed caches as they are now. */
async function request(codes = ['PW']) {
  __resetCountryHeadlinePoolForTests();
  cache.delete(POOL_KEY);
  return pooledRequest(codes);
}

async function pooledRequest(codes = ['PW']) {
  const query = new URLSearchParams();
  codes.forEach(code => query.append('country_codes', code));
  const req = new Request(`https://example.test/api/news/v1/list-country-headlines?${query}`);
  const res = await runWithUsageScope(usageScope, () => route.handler(req));
  return { req, res, payload: await res.json() as ListCountryHeadlinesResponse };
}

beforeEach(() => {
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'fixture-token';
  process.env.VERCEL_ENV = 'production';
  delete process.env.LOCAL_API_MODE;
  delete process.env.NEWS_MAX_AGE_HOURS;
  __resetKeyPrefixCacheForTests();
  cache = new RedisFixture(entries.map(entry => [rssFeedCacheKey('full', entry.feed.url), { items: [] }]));
  commands = [];
  revoked = [];
  failRevocations = false;
  failCommand = null;
  __resetCountryHeadlinePoolForTests();
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), 'https://redis.example.test/pipeline', 'never fetch a publisher or call a generator');
    const batch = JSON.parse(String(init?.body)) as string[][];
    commands.push(...batch);
    return Response.json(batch.map(command => {
      if (command[0] === 'SMEMBERS') {
        assert.equal(command[1], REVOKED_URLS_KEY);
        return failRevocations ? { error: 'fixture read failure' } : { result: revoked };
      }
      if (failCommand?.(command)) return { error: 'fixture failure' };
      if (command[0] === 'EVAL') {
        // Mirrors the script, which tests/country-headline-pool-script.test.mjs runs for real.
        assert.equal(command[1], COUNTRY_HEADLINE_POOL_SCRIPT);
        const [poolKey, ...entryKeys] = command.slice(3, 3 + Number(command[2]));
        const [holding, listId] = command.slice(3 + Number(command[2]));
        const expiries = entryKeys.map(key => cache.expiries?.get(key) ?? -2);
        const version = createHash('sha1').update([listId, ...expiries].join(',')).digest('hex');
        const stored = cache.get(poolKey!) as string | undefined;
        const present = expiries.filter(expiry => expiry !== -2).length;
        return { result: version !== holding && stored?.startsWith(version) ? [version, present, stored] : [version, present] };
      }
      if (command[0] === 'SET') {
        assert.equal(command[1], POOL_KEY, 'the handler writes only its own pool');
        assert.deepEqual(command.slice(3), ['EX', 3600]);
        cache.set(command[1], command[2]);
        return { result: 'OK' };
      }
      assert.equal(command[0], 'GET', 'RSS acquisition is read-only');
      return { result: cache.has(command[1]) ? JSON.stringify(cache.get(command[1])) : null };
    }));
  };
});

afterEach(async () => {
  await Promise.all(background);
  background = [];
  globalThis.fetch = originalFetch;
  for (const key of envKeys) {
    if (oldEnv[key] === undefined) delete process.env[key];
    else process.env[key] = oldEnv[key];
  }
  __resetKeyPrefixCacheForTests();
});

describe('country headlines from existing curated RSS caches', () => {
  it('names every configured link-sharing feed for Top News to leave out', () => {
    const feeds = [...Object.values(VARIANT_FEEDS).flatMap(categories => Object.values(categories ?? {}).flat()), ...INTEL_SOURCES];
    const names = new Set(feeds.filter(feed => digest.isLinkAggregatorFeed(feed)).map(feed => feed.name));
    assert.deepEqual([...LINK_SHARING_FEEDS].sort(), [...names].sort());
  });

  it('recovers country reporting after entry five while keeping the digest selection and counters', async () => {
    const source = feed('Guardian Africa');
    const date = new Date(Date.now() - 3600_000).toUTCString();
    const xml = `<rss><channel>${Array.from({ length: 101 }, (_, index) => {
      const country = index === 5 ? 'Cameroon' : index === 99 ? 'Niger' : index === 100 ? 'Mauritius' : 'Kenya';
      return `<item><title>${country} announces cabinet changes</title><link>https://www.theguardian.com/world/item-${index}</link><pubDate>${date}</pubDate></item>`;
    }).join('')}</channel></rss>`;
    const parsed = digest.parseRssXml(xml, source, 'full');
    const dashboard = digest.parseRssXml(xml, source, 'tech');
    assert.ok(parsed && dashboard);
    assert.deepEqual(parsed.items, dashboard.items);
    assert.equal(parsed.items.length, 5);
    assert.equal(parsed.parsedTotal, 5);
    assert.equal(parsed.droppedUndated, 0);
    assert.equal(parsed.droppedFeedCap, 96);
    const key = rssFeedCacheKey('full', source.url);
    const countryKey = rssFeedCountryCacheKey('full', source.url);
    cache.delete(key);
    const readPipeline = globalThis.fetch;
    let publisherReads = 0;
    const ttls = new Map<string, number>();
    const transactions: string[][] = [];
    globalThis.fetch = async (url, init) => {
      if (String(url) === source.url) {
        publisherReads++;
        return new Response(xml);
      }
      if (String(url) === `https://redis.example.test/get/${encodeURIComponent(key)}`) {
        return Response.json({ result: cache.has(key) ? JSON.stringify(cache.get(key)) : null });
      }
      if (String(url) === 'https://redis.example.test/multi-exec') {
        const batch = JSON.parse(String(init?.body)) as string[][];
        transactions.push(batch.map(command => command[1]!));
        for (const command of batch) {
          assert.equal(command[0], 'SET');
          cache.set(command[1]!, JSON.parse(command[2]!));
          ttls.set(command[1]!, Number(command[4]));
        }
        return Response.json(batch.map(() => ({ result: 'OK' })));
      }
      return readPipeline(url, init);
    };
    const cold = await fetchAndParseRss(source, 'full', new AbortController().signal);
    const warm = await fetchAndParseRss(source, 'full', new AbortController().signal);
    assert.deepEqual(cold.items, parsed.items);
    assert.deepEqual(warm, cold);
    assert.equal(publisherReads, 1, 'warm reads must reuse the retained country pool');
    // Digest builds read the feed key on every build, so the country pool
    // lives in its own key and only whole-catalog readers download it.
    const stored = cache.get(key) as { countryItems?: unknown; parsedAt?: number };
    assert.equal(stored.countryItems, undefined, 'the digest row key carries no country pool');
    const country = cache.get(countryKey) as { parsedAt?: number; items?: unknown[] };
    assert.equal(country.parsedAt, stored.parsedAt, 'the country pool names the parse it came from');
    assert.deepEqual(country.items, parsed.countryItems);
    assert.ok(ttls.get(countryKey)! > ttls.get(key)!, 'the country pool outlives a feed entry that 304s keep renewing');
    // Concurrent parses must not interleave into a mismatched pair.
    assert.deepEqual(transactions, [[countryKey, key]], 'both keys are written in one transaction');
    const { payload } = await request(['CM', 'NE', 'MU']);
    assert.deepEqual(Object.keys(payload.countries), ['CM', 'NE']);
    assert.equal(payload.countries.CM.items[0].source, source.name);
    const rows = selectCountryHeadlines(payload.countries.CM.items, 'CM');
    assert.equal(briefGroundingGap(rows), 'thin-grounding', 'retention cannot invent an independent publisher');
  });

  it('keeps country rows inline in the desktop sidecar, so LRU eviction cannot split them from their feed entry', async () => {
    process.env.LOCAL_API_MODE = 'tauri-sidecar';
    const { sidecarCacheGet } = await import('../server/_shared/sidecar-cache');
    const source = feed('Guardian Africa');
    const date = new Date(Date.now() - 3600_000).toUTCString();
    const xml = `<rss><channel>${Array.from({ length: 7 }, (_, index) => {
      const country = index === 6 ? 'Cameroon' : 'Kenya';
      return `<item><title>${country} announces cabinet changes</title><link>https://www.theguardian.com/world/item-${index}</link><pubDate>${date}</pubDate></item>`;
    }).join('')}</channel></rss>`;
    globalThis.fetch = async (url) => {
      assert.equal(String(url), source.url, 'the sidecar never calls Redis');
      return new Response(xml);
    };
    const cold = await fetchAndParseRss(source, 'full', new AbortController().signal);
    const stored = sidecarCacheGet(rssFeedCacheKey('full', source.url)) as { countryItems?: Array<{ title: string }> };
    assert.ok(stored.countryItems?.some(item => item.title === 'Cameroon announces cabinet changes'), 'the retained row is stored with its feed entry');
    assert.equal(sidecarCacheGet(rssFeedCountryCacheKey('full', source.url)), null, 'no second key to evict on its own');
    assert.deepEqual(cold, stored);
  });

  it('reads the country pool from its own key only when it came from the same parse', async () => {
    const source = feed('Guardian Africa');
    const parsedAt = Date.now() - 600_000;
    cache.set(rssFeedCacheKey('full', source.url), { items: [article(source.name, { title: 'Kenya forms a cabinet', link: 'https://www.theguardian.com/kenya' })], parsedAt });
    cache.set(rssFeedCountryCacheKey('full', source.url), {
      parsedAt,
      items: [article(source.name, { title: 'Cameroon announces cabinet changes', link: 'https://www.theguardian.com/cameroon' })],
    });
    const same = await request(['CM']);
    assert.equal(same.payload.countries.CM.items[0].title, 'Cameroon announces cabinet changes');

    // A newer parse or a failed fetch replaced the feed entry; the pool still
    // in Redis belongs to the old parse and must not be served with it.
    cache.set(rssFeedCacheKey('full', source.url), { items: [], parsedAt: parsedAt + 1 });
    const stale = await request(['CM']);
    assert.equal(stale.payload.countries.CM, undefined);
  });

  it('serves a dated Atom headline ranked above five untitled entries', async () => {
    const source = feed('Guardian Pacific');
    const xml = `<feed>${'<entry></entry>'.repeat(5)}<entry><title>Vanuatu ferry search continues</title><link href="https://www.theguardian.com/world/vanuatu-search"/><published>${new Date(Date.now() - 3600_000).toISOString()}</published><source><title>Invented Publisher</title></source></entry></feed>`;
    const parsed = digest.parseRssXml(xml, source, 'full');
    assert.ok(parsed);
    assert.deepEqual(parsed.items.map(item => item.title), ['Vanuatu ferry search continues'], 'undated entries rank after dated ones');
    assert.equal(parsed.parsedTotal, 1);
    cache.set(rssFeedCacheKey('full', source.url), parsed);
    const { payload } = await request(['VU']);
    assert.equal(payload.countries.VU.items[0].source, source.name);
  });

  it('retains a late headline when an untrusted source element is oversized', async () => {
    const source = feed('Guardian Africa');
    const date = new Date(Date.now() - 3600_000).toUTCString();
    const oversized = 'X'.repeat(201);
    const xml = `<rss><channel>${Array.from({ length: 6 }, (_, index) => {
      const country = index === 5 ? 'Cameroon' : 'Kenya';
      const origin = index === 5 ? `<source>${oversized}</source>` : '';
      return `<item><title>${country} announces cabinet changes</title><link>https://www.theguardian.com/world/item-${index}</link><pubDate>${date}</pubDate>${origin}</item>`;
    }).join('')}</channel></rss>`;
    const parsed = digest.parseRssXml(xml, source, 'full');
    assert.ok(parsed);
    assert.equal(parsed.countryItems?.length, 1);
    assert.equal(parsed.countryItems?.[0]?.title, 'Cameroon announces cabinet changes');
    assert.equal(parsed.countryItems?.[0]?.originPublisher, '');
    assert.equal(parsed.countryItems?.[0]?.originPublisherTrusted, false);
    cache.set(rssFeedCacheKey('full', source.url), parsed);
    const { payload } = await request(['CM']);
    assert.equal(payload.countries.CM.items[0].source, source.name);
    assert.equal(payload.countries.CM.items[0].title, 'Cameroon announces cabinet changes');
  });

  it('applies date, country, URL and revocation gates to retained entries after the digest cap', async () => {
    const source = feed('Guardian Africa');
    const date = new Date(Date.now() - 3600_000).toUTCString();
    const rows = Array.from({ length: 5 }, (_, index) => ({ title: 'Kenya forms a cabinet', link: `https://www.theguardian.com/kenya-${index}`, date }));
    rows.push(
      { title: 'Cameroon stale report', link: 'https://www.theguardian.com/stale', date: new Date(Date.now() - 97 * 3600_000).toUTCString() },
      { title: 'Cameroon future report', link: 'https://www.theguardian.com/future', date: new Date(Date.now() + 2 * 3600_000).toUTCString() },
      { title: 'Cameroon undated report', link: 'https://www.theguardian.com/undated', date: '' },
      { title: 'Cameroon revoked report', link: 'https://www.theguardian.com/revoked', date },
      { title: 'Cameroon invalid URL', link: 'javascript:alert(1)', date },
      { title: 'Cameroon forms a cabinet', link: 'https://www.theguardian.com/accepted', date },
    );
    const xml = `<rss><channel>${rows.map(row => `<item><title>${row.title}</title><link>${row.link}</link><pubDate>${row.date}</pubDate></item>`).join('')}</channel></rss>`;
    const parsed = digest.parseRssXml(xml, source, 'full');
    assert.ok(parsed);
    assert.equal(parsed.droppedUndated, 0, 'digest counters describe only its first five entries');
    cache.set(rssFeedCacheKey('full', source.url), parsed);
    revoked = ['https://www.theguardian.com/revoked'];
    const { payload } = await request(['CM', 'PW']);
    assert.deepEqual(Object.keys(payload.countries), ['CM']);
    assert.deepEqual(payload.countries.CM.items.map(row => row.link), ['https://www.theguardian.com/accepted']);
  });

  it('carries a parsed regional article through the registered RPC into country grounding', async () => {
    const source = feed('Guardian Pacific');
    const publishedAt = new Date(Date.now() - 3600_000).toUTCString();
    const xml = `<rss><channel><item><title>Vanuatu ferry search continues</title><link>https://www.theguardian.com/world/vanuatu-search</link><pubDate>${publishedAt}</pubDate></item></channel></rss>`;
    const parsed = digest.parseRssXml(xml, source, 'full');
    assert.ok(parsed);
    cache.set(rssFeedCacheKey('full', source.url), parsed);
    const { payload, res } = await request(['vu', 'PW', 'vu']);
    assert.equal(res.status, 200);
    assert.equal(payload.state, 'complete');
    assert.equal(payload.feedCached, payload.feedTotal);
    assert.deepEqual(Object.keys(payload.countries), ['VU']);
    const rows = selectCountryHeadlines(payload.countries.VU.items, 'VU');
    assert.equal(rows[0].source, 'Guardian Pacific');
    assert.equal(rows[0].publishedAt, new Date(publishedAt).toISOString());
    assert.equal(briefGroundingGap(rows), 'thin-grounding');
    assert.ok(commands.some(command => command[1] === rssFeedCacheKey('full', source.url)));
  });

  it('rejects stale, undated, future, malformed, wrong-country and revoked rows', async () => {
    const name = 'Island Times (Palau)';
    const rows = [
      article(name),
      article(name, { link: 'https://islandtimes.org/revoked' }),
      article(name, { publishedAt: Date.now() - 97 * 3600_000, link: 'https://islandtimes.org/stale' }),
      article(name, { publishedAt: 0, link: 'https://islandtimes.org/undated' }),
      article(name, { publishedAt: Date.now() + 2 * 3600_000, link: 'https://islandtimes.org/future' }),
      article(name, { publishedAt: '2026-09-13', link: 'https://islandtimes.org/string-date' }),
      article(name, { title: 'African Union (AU) meets', link: 'https://islandtimes.org/au' }),
      article(name, { title: 'Palau **breaking** news', link: 'https://islandtimes.org/bold' }),
      article(name, { source: 'Unregistered publisher', link: 'https://islandtimes.org/unknown-source' }),
      article(name, { link: 'javascript:alert(1)' }),
      article(name, { link: 'https://user:password@islandtimes.org/credentials' }),
      null,
      article(name),
    ];
    put(name, rows);
    revoked = ['https://islandtimes.org/revoked'];
    const { payload } = await request(['PW', 'AU']);
    assert.deepEqual(Object.keys(payload.countries), ['PW']);
    assert.deepEqual(payload.countries.PW.items, [rows[0]]);
  });

  it('uses the digest age override and its fallback for invalid configuration', async () => {
    process.env.NEWS_MAX_AGE_HOURS = '12';
    put('Island Times (Palau)', [article('Island Times (Palau)', { publishedAt: Date.now() - 13 * 3600_000 })]);
    assert.deepEqual((await request()).payload.countries, {});
    process.env.NEWS_MAX_AGE_HOURS = 'invalid';
    assert.equal((await request()).payload.countries.PW.items.length, 1);
  });

  it('reserves room for distinct publishers without counting regional desks twice', async () => {
    const guardian = Array.from({ length: 5 }, (_, i) => article('Guardian Pacific', { link: `https://www.theguardian.com/palau-${i}`, publishedAt: Date.now() - (i + 1) * 1000 }));
    put('Guardian Pacific', guardian);
    put('Guardian World', [article('Guardian World', { link: 'https://www.theguardian.com/palau-world', publishedAt: Date.now() - 10_000 })]);
    put('Island Times (Palau)', [article('Island Times (Palau)', { publishedAt: Date.now() - 20_000 })]);
    const { payload } = await request();
    assert.equal(payload.countries.PW.items.length, 5);
    assert.deepEqual(payload.countries.PW.items.slice(0, 2).map(row => row.source), ['Guardian Pacific', 'Island Times (Palau)']);
    assert.equal(briefGroundingGap(selectCountryHeadlines(payload.countries.PW.items, 'PW')), null);
  });

  it('retains trusted newsroom identity across aggregator feeds and ignores forged origins', async (t) => {
    const now = Date.now();
    let clockTicks = 0;
    t.mock.method(Date, 'now', () => now + clockTicks++ * 1000);
    const date = new Date(now - 3600_000).toUTCString();
    // #8398 ingest gate: links must belong to the item's own publisher. The
    // fixture hosts stand in for the feeds' own publisher domains — the
    // registered Africa News / Sahel Crisis feeds are Google News searches,
    // so the country-pool gate drops these (news.google.com is the only
    // server-known host). Point the XML at feeds whose registered host
    // matches the link host so the trusted-vs-forged origin behavior under
    // test survives the gate.
    for (const name of ['NPR News', 'PBS NewsHour']) {
      const source = feed(name!);
      const host = new URL(source.url).hostname;
      const preceding = `<item><title>Kenya holds talks</title><link>https://${host}/kenya</link><pubDate>${date}</pubDate></item>`.repeat(5);
      const xml = `<rss><channel>${preceding}<item><title>Mali agrees peace talks</title><source>Reuters</source><link>https://${host}/mali-talks</link><pubDate>${date}</pubDate></item></channel></rss>`;
      cache.set(rssFeedCacheKey('full', source.url), digest.parseRssXml(xml, source, 'full'));
    }
    const { payload } = await request(['ML']);
    assert.deepEqual(payload.countries.ML.items.map(row => row.source), ['NPR News', 'PBS NewsHour']);
    assert.equal(briefGroundingGap(selectCountryHeadlines(payload.countries.ML.items, 'ML')), null);
    put('Guardian Pacific', [article('Guardian Pacific', { originPublisher: 'Reuters', originPublisherTrusted: false })]);
    assert.equal((await request()).payload.countries.PW.items[0].source, 'Guardian Pacific');
  });

  it('lets no link-sharing feed take a slot or an article from a publisher', async () => {
    const shared = 'https://islandtimes.org/palau-shared';
    put('Hacker News', [
      article('Hacker News', { link: shared, publishedAt: Date.now() - 1000 }),
      article('Hacker News', { link: 'https://blog.example.com/palau', publishedAt: Date.now() - 1000 }),
    ]);
    // Only a feed listed after Hacker News proves the shared article is not claimed first.
    const later = entries.slice(entries.findIndex(entry => entry.feed.name === 'Hacker News') + 1)
      .find(entry => !entry.feed.url.includes('hnrss.org') && !entry.feed.lang)!.feed.name;
    put(later, [article(later, { link: shared, publishedAt: Date.now() - 9000 })]);
    put('Island Times (Palau)', Array.from({ length: 4 }, (_, i) => (
      article('Island Times (Palau)', { link: `https://islandtimes.org/palau-${i}`, publishedAt: Date.now() - (i + 10) * 1000 })
    )));
    const full = (await request()).payload.countries.PW.items;
    assert.equal(full.length, 5);
    assert.ok(full.every(row => row.source !== 'Hacker News'));
    assert.equal(full.find(row => row.link === shared)?.source, later);

    put('Island Times (Palau)', []);
    assert.deepEqual((await request()).payload.countries.PW.items.map(row => row.source), [later, 'Hacker News'], 'a spare slot still shows it');
  });

  it('rejects aggregator redirects before they can fill the country headline slots', async () => {
    put('Island Times (Palau)', [
      ...Array.from({ length: 5 }, (_, i) => article('Island Times (Palau)', { link: `https://news.google.com./rss/articles/opaque-${i}`, publishedAt: Date.now() - i * 1000 })),
      article('Island Times (Palau)'),
    ]);
    const { payload } = await request();
    assert.deepEqual(payload.countries.PW.items.map(row => row.link), ['https://islandtimes.org/palau-funding']);
  });

  it('reports missing or malformed caches as partial and a cache outage as unavailable', async () => {
    cache.delete(rssFeedCacheKey('full', feed('Guardian Pacific').url));
    cache.set(rssFeedCacheKey('full', feed('Guardian Africa').url), { items: 'invalid' });
    const partial = await request();
    assert.equal(partial.payload.state, 'partial');
    assert.equal(partial.payload.feedCached, partial.payload.feedTotal - 2);
    assert.equal(drainResponseHeaders(partial.req)?.['X-No-Cache'], '1');
    globalThis.fetch = async () => { throw new Error('fixture cache outage'); };
    const unavailable = await request();
    assert.equal(unavailable.payload.state, 'unavailable');
    assert.deepEqual(unavailable.payload.countries, {});
  });

  it('fails closed when the revocation set cannot be read', async () => {
    put('Island Times (Palau)', [article('Island Times (Palau)')]);
    failRevocations = true;
    const { payload, req } = await request();
    assert.equal(payload.state, 'unavailable');
    assert.deepEqual(payload.countries, {});
    assert.equal(drainResponseHeaders(req)?.['X-No-Cache'], '1');
  });

  it('rejects empty and oversized country requests before reading caches', async () => {
    for (const codes of [[], Array.from({ length: 251 }, () => 'PW')]) {
      assert.equal((await request(codes)).res.status, 400);
    }
    assert.deepEqual(commands, []);
  });
});

describe('the shared headline pool', () => {
  const feedReads = () => commands.filter(command => command[0] === 'GET').length;
  const poolReads = () => commands.filter(command => command[0] === 'EVAL').length;
  const poolWrites = () => commands.filter(command => command[0] === 'SET').length;
  const titles = (result: Awaited<ReturnType<typeof pooledRequest>>) => result.payload.countries.PW?.items.map(row => row.title);
  const stored = () => Promise.all(background);
  const withoutReadAt = ({ readAt: _, ...payload }: ListCountryHeadlinesResponse) => payload;

  it('serves later countries from one read of the feeds, on this instance and another', async () => {
    put('Island Times (Palau)', [article('Island Times (Palau)')]);
    const first = await pooledRequest(['PW']);
    await stored();
    assert.equal(first.payload.state, 'complete');
    assert.ok(feedReads() >= entries.length, `${feedReads()} feed reads to build the pool`);

    commands = [];
    const sameInstance = await pooledRequest(['PW']);
    assert.deepEqual([poolReads(), feedReads()], [1, 0]);
    assert.deepEqual(withoutReadAt(sameInstance.payload), withoutReadAt(first.payload));

    commands = [];
    __resetCountryHeadlinePoolForTests();
    const otherInstance = await pooledRequest(['PW', 'AU']);
    assert.deepEqual([poolReads(), feedReads()], [1, 0]);
    assert.deepEqual(withoutReadAt(otherInstance.payload), withoutReadAt(first.payload));
    assert.equal(drainResponseHeaders(otherInstance.req)?.['X-No-Cache'], undefined);
  });

  it('shows a rewritten feed on the next request, from a held pool and a stored one', async () => {
    put('Island Times (Palau)', [article('Island Times (Palau)', { title: 'Palau first' })]);
    await pooledRequest();
    await stored();
    for (const reset of [() => {}, __resetCountryHeadlinePoolForTests]) {
      const title = `Palau rewrite ${writes}`;
      put('Island Times (Palau)', [article('Island Times (Palau)', { title })]);
      reset();
      assert.deepEqual(titles(await pooledRequest()), [title]);
    }
  });

  it('does not reuse a pool when a feed is written while it is being read', async () => {
    put('Island Times (Palau)', [article('Island Times (Palau)', { title: 'Palau before' })]);
    const answer = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const reply = await answer(url, init);
      if (String(init?.body).startsWith('[["GET"')) {
        globalThis.fetch = answer;
        put('Island Times (Palau)', [article('Island Times (Palau)', { title: 'Palau after' })]);
      }
      return reply;
    };
    assert.deepEqual(titles(await pooledRequest()), ['Palau before']);
    assert.deepEqual(titles(await pooledRequest()), ['Palau after']);
  });

  it('reuses a partial read only as partial, and only until the missing feed is back or another is lost', async () => {
    const missing = rssFeedCacheKey('full', feed('Guardian Pacific').url);
    put('Island Times (Palau)', [article('Island Times (Palau)')]);
    cache.delete(missing);
    const first = await pooledRequest();
    await stored();
    for (const reset of [() => {}, __resetCountryHeadlinePoolForTests]) {
      reset();
      commands = [];
      const again = await pooledRequest();
      assert.equal(feedReads(), 0);
      assert.deepEqual(withoutReadAt(again.payload), withoutReadAt(first.payload));
      assert.deepEqual([again.payload.state, again.payload.feedCached], ['partial', entries.length - 1]);
      assert.equal(drainResponseHeaders(again.req)?.['X-No-Cache'], '1');
    }
    put('Guardian Pacific', []);
    const repaired = await pooledRequest();
    assert.equal(repaired.payload.state, 'complete');
    assert.equal(drainResponseHeaders(repaired.req)?.['X-No-Cache'], undefined);
    // A complete pool is never served once a feed it counted has expired.
    cache.delete(missing);
    const lost = await pooledRequest();
    assert.equal(lost.payload.state, 'partial');
    assert.equal(drainResponseHeaders(lost.req)?.['X-No-Cache'], '1');
  });

  it('does not keep a read that counted a feed the version recorded as absent', async () => {
    const missing = rssFeedCacheKey('full', feed('Guardian Pacific').url);
    put('Island Times (Palau)', [article('Island Times (Palau)')]);
    cache.delete(missing);
    const answer = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(init?.body).startsWith('[["GET"')) {
        globalThis.fetch = answer;
        put('Guardian Pacific', []);
      }
      return answer(url, init);
    };
    assert.equal((await pooledRequest()).payload.state, 'complete');
    await stored();
    // The feed expires again, so its keys look as they did at the version check.
    cache.delete(missing);
    const later = await pooledRequest();
    assert.equal(later.payload.state, 'partial');
    assert.equal(drainResponseHeaders(later.req)?.['X-No-Cache'], '1');
  });

  it('drops the pool when only a country entry is evicted', async () => {
    const { url } = feed('Island Times (Palau)');
    cache.set(rssFeedCacheKey('full', url), { parsedAt: 1, items: [] });
    cache.set(rssFeedCountryCacheKey('full', url), { parsedAt: 1, items: [article('Island Times (Palau)')] });
    put('Guardian World', [article('Guardian World', { title: 'Fiji votes', link: 'https://www.theguardian.com/fiji' })]);
    assert.equal(titles(await pooledRequest())?.length, 1);
    await stored();
    cache.delete(rssFeedCountryCacheKey('full', url));
    for (const reset of [() => {}, __resetCountryHeadlinePoolForTests]) {
      reset();
      assert.equal(titles(await pooledRequest()), undefined);
    }
  });

  it('never reuses a failed, damaged or empty read', async () => {
    const countryKey = rssFeedCountryCacheKey('full', feed('Guardian Africa').url);
    const cases: [string, () => void, () => void][] = [
      ['a failed country-row read', () => { failCommand = command => command[1] === countryKey; }, () => { failCommand = null; }],
      ['a corrupt country-row entry', () => cache.set(countryKey, { parsedAt: 1, rssGzipV1: 'damaged' }), () => cache.delete(countryKey)],
      ['no rows at all', () => put('Island Times (Palau)', []), () => {}],
    ];
    for (const [label, breakIt, repair] of cases) {
      put('Island Times (Palau)', [article('Island Times (Palau)')]);
      breakIt();
      commands = [];
      await pooledRequest();
      await pooledRequest();
      await stored();
      assert.equal(poolWrites(), 0, label);
      assert.ok(feedReads() >= 2 * entries.length, `${label}: both requests read the feeds`);
      repair();
    }
  });

  it('drops the pool when a feed is renamed under the same address', async () => {
    const renamed = entries.find(entry => entry.feed.name === 'Island Times (Palau)')!.feed as { name: string };
    put('Island Times (Palau)', [article('Island Times (Palau)')]);
    await pooledRequest();
    await stored();
    commands = [];
    const name = renamed.name;
    renamed.name = 'Renamed';
    try {
      // The cached row still names the old source, so a fresh read drops it.
      assert.deepEqual((await pooledRequest()).payload.countries, {});
      assert.ok(feedReads() > 0, 'the feed count is unchanged, but the list is not');
    } finally {
      renamed.name = name;
    }
  });

  it('applies revocations, the age cutoff and future tolerance when it serves, not when it reads', async () => {
    const now = Date.now();
    const palau = (source: string, path: string, publishedAt: number) =>
      article(source, { title: `Palau story ${path}`, link: `https://islandtimes.org/${path}`, publishedAt });
    put('Island Times (Palau)', [
      palau('Island Times (Palau)', 'newest', now - 60_000),
      palau('Island Times (Palau)', 'second', now - 120_000),
      palau('Island Times (Palau)', 'ageing', now - 96 * 3600_000 + 30_000),
      palau('Island Times (Palau)', 'ahead', now + 3600_000 + 30_000),
    ]);
    // One link spelled two ways: the raw spelling is revocable on its own, and
    // the other feed's copy of the same article then takes its place.
    put('Guardian World', [article('Guardian World', { title: 'Palau raw spelling', link: 'https://WWW.theguardian.com/palau', publishedAt: now - 30_000 })]);
    put('Guardian Pacific', [article('Guardian Pacific', { title: 'Palau second copy', link: 'https://www.theguardian.com/palau', publishedAt: now - 30_000 })]);
    assert.deepEqual(titles(await pooledRequest()), ['Palau raw spelling', 'Palau story newest', 'Palau story second', 'Palau story ageing']);

    commands = [];
    revoked = ['https://WWW.theguardian.com/palau', 'https://islandtimes.org/newest'];
    __resetRevocationMemoForTest();
    const realNow = Date.now;
    Date.now = () => now + 60_000;
    try {
      assert.deepEqual(titles(await pooledRequest()), ['Palau story ahead', 'Palau second copy', 'Palau story second']);
    } finally {
      Date.now = realNow;
    }
    assert.equal(feedReads(), 0);

    failRevocations = true;
    __resetRevocationMemoForTest();
    const closed = await pooledRequest();
    assert.deepEqual([closed.payload.countries, closed.payload.state, closed.payload.feedCached], [{}, 'unavailable', 0]);
    assert.equal(closed.payload.feedTotal, entries.length);
    assert.equal(drainResponseHeaders(closed.req)?.['X-No-Cache'], '1');
  });

  it('reads the feeds when the stored pool cannot be read or decoded', async () => {
    put('Island Times (Palau)', [article('Island Times (Palau)')]);
    const first = await pooledRequest();
    await stored();
    const version = (cache.get(POOL_KEY) as string).slice(0, 40);
    for (const damage of [
      () => cache.set(POOL_KEY, `${version}not a pool`),
      () => { failCommand = command => command[0] === 'EVAL'; },
    ]) {
      damage();
      __resetCountryHeadlinePoolForTests();
      commands = [];
      const again = await pooledRequest();
      assert.deepEqual(withoutReadAt(again.payload), withoutReadAt(first.payload));
      assert.ok(feedReads() >= entries.length);
    }
    // Without a version there is nothing to check a pool against, so none is kept.
    await stored();
    commands = [];
    await pooledRequest();
    await stored();
    assert.ok(feedReads() >= entries.length);
    assert.equal(poolWrites(), 0);
  });

  it('answers from the feeds when the pool cannot be compressed', async () => {
    put('Island Times (Palau)', [article('Island Times (Palau)')]);
    const original = globalThis.CompressionStream;
    globalThis.CompressionStream = class { constructor() { throw new TypeError('no compression'); } } as never;
    try {
      const { payload } = await pooledRequest();
      assert.equal(payload.state, 'complete');
      assert.equal(payload.countries.PW.items.length, 1);
      await stored();
      assert.equal(poolWrites(), 0);
    } finally {
      globalThis.CompressionStream = original;
    }
  });

  it('keeps a headline that ages out while the pool is being read', async () => {
    const realNow = Date.now;
    const start = realNow();
    let clock = start;
    put('Island Times (Palau)', [article('Island Times (Palau)', { publishedAt: start - 96 * 3600_000 + 500 })]);
    const answer = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      clock = start + 1_000;
      return answer(url, init);
    };
    Date.now = () => clock;
    try {
      assert.equal((await pooledRequest()).payload.countries.PW?.items.length, 1);
    } finally {
      Date.now = realNow;
    }
  });

  it('answers without waiting for a stalled pool write, and hands the write to the request context', async () => {
    put('Island Times (Palau)', [article('Island Times (Palau)')]);
    const answer = globalThis.fetch;
    let release = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    globalThis.fetch = async (url, init) => {
      if (String(init?.body).startsWith('[["SET"')) await gate;
      return answer(url, init);
    };
    const late = setTimeout(release, 1_000);
    assert.equal((await pooledRequest()).payload.state, 'complete');
    clearTimeout(late);
    assert.equal(cache.has(POOL_KEY), false, 'the answer did not wait for the write');
    assert.equal(background.length, 1);
    release();
    await Promise.all(background);
    assert.equal(cache.has(POOL_KEY), true);
  });

  it('spends no more than one pipeline timeout on a stalled Redis', async () => {
    const waits: number[] = [];
    const originalTimeout = AbortSignal.timeout;
    AbortSignal.timeout = (ms: number) => { waits.push(ms); return originalTimeout.call(AbortSignal, ms); };
    const answer = globalThis.fetch;
    globalThis.fetch = (url, init) => String(init?.body).startsWith('[["SMEMBERS"') ? answer(url, init)
      : new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
    const alive = setInterval(() => {}, 100);
    const started = performance.now();
    try {
      const { payload } = await pooledRequest();
      assert.deepEqual([payload.state, payload.feedCached], ['unavailable', 0]);
    } finally {
      clearInterval(alive);
      AbortSignal.timeout = originalTimeout;
    }
    const elapsed = performance.now() - started;
    assert.ok(waits.includes(1_000), `${waits}`);
    assert.ok(elapsed > 4_500 && elapsed < 5_500, `${elapsed} ms: the feed read alone used to give up at 5 s`);
  });

  it('answers in full when only the pool read stalls', async () => {
    put('Island Times (Palau)', [article('Island Times (Palau)')]);
    const answer = globalThis.fetch;
    globalThis.fetch = (url, init) => !String(init?.body).startsWith('[["EVAL"') ? answer(url, init)
      : new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
    const alive = setInterval(() => {}, 100);
    try {
      assert.equal((await pooledRequest()).payload.state, 'complete');
    } finally {
      clearInterval(alive);
    }
  });

  it('keeps a preview deployment on its own keys', async () => {
    process.env.VERCEL_ENV = 'preview';
    process.env.VERCEL_GIT_COMMIT_SHA = 'abcdef1234';
    __resetKeyPrefixCacheForTests();
    const prefix = 'preview:abcdef12:';
    const answer = globalThis.fetch;
    const keys: string[] = [];
    globalThis.fetch = async (url, init) => {
      const batch = JSON.parse(String(init?.body)) as string[][];
      const strip = (command: string[]) => command.map((arg, i) => {
        const isKey = command[0] === 'EVAL' ? i >= 3 && i < 3 + Number(command[2]) : i === 1;
        if (isKey) keys.push(arg);
        return isKey && arg.startsWith(prefix) ? arg.slice(prefix.length) : arg;
      });
      return answer(url, { ...init, body: JSON.stringify(batch.map(strip)) });
    };
    put('Island Times (Palau)', [article('Island Times (Palau)')]);
    try {
      assert.equal((await pooledRequest()).payload.state, 'complete');
      await stored();
    } finally {
      delete process.env.VERCEL_GIT_COMMIT_SHA;
    }
    assert.deepEqual(keys.filter(key => !key.startsWith(prefix)), []);
    assert.equal(keys.filter(key => key === prefix + POOL_KEY).length, 2);
  });

  it('shares one read between concurrent callers', async () => {
    put('Island Times (Palau)', [article('Island Times (Palau)')]);
    const results = await Promise.all(Array.from({ length: 8 }, () => pooledRequest()));
    await stored();
    assert.deepEqual([poolReads(), poolWrites()], [1, 1]);
    assert.equal(feedReads(), new Set(commands.filter(command => command[0] === 'GET').map(command => command[1])).size);
    for (const result of results) assert.equal(result.payload.countries.PW.items.length, 1);
  });
});

// Cmd+K must find a headline the digest fetched but had no panel slot for, and
// must list one story once. Headlines and times are production rows from the
// 2027-01-02 "abu dhabi" report: two local outlets carried a debris injury,
// both lost the middleeast category cap, and search answered with three copies
// of a two-day-old earthquake instead.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { __testing__ as digest, listFeedDigest } from '../server/worldmonitor/news/v1/list-feed-digest';
import { VARIANT_FEEDS } from '../server/worldmonitor/news/v1/_feeds';
import { rssFeedCacheKey } from '../server/worldmonitor/news/v1/_rss-cache';
import { runWithUsageScope } from '../server/_shared/usage';
import { encodeFeedEntry } from '../scripts/shared/rss-feed-codec.mjs';
import {
  __testing__ as history,
  HEADLINE_HISTORY_FREE_HOURS,
  HEADLINE_HISTORY_PRO_HOURS,
  MAX_UNSERVED_PER_WRITE,
  searchHeadlineHistory,
  writeHeadlineHistory,
} from '../server/worldmonitor/news/v1/_headline-history';
import { __resetRevocationMemoForTest } from '../server/_shared/digest-revocations';
import { __resetKeyPrefixCacheForTests } from '../server/_shared/redis';
import { isSameStory } from '../src/shared/same-story';

const HOUR = 3600_000;
const NOW = Date.parse('2027-01-02T06:43:21Z');
const at = (iso: string) => Date.parse(iso);
const envKeys = ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'VERCEL_ENV', 'VERCEL_GIT_COMMIT_SHA', 'LOCAL_API_MODE'] as const;
const oldEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
const originalFetch = globalThis.fetch;

let hashes: Map<string, Map<string, string>>;
let expiries: Map<string, number>;
let revoked: string[];

const row = (source: string, title: string, link: string, publishedAt: string | number) => ({
  source, title, link, lang: 'en', originPublisher: '', originPublisherTrusted: false,
  publishedAt: typeof publishedAt === 'number' ? publishedAt : at(publishedAt),
});
const SWEIHAN_GULF = row('Gulf News', 'Abu Dhabi: Nepali national injured by falling debris after air defence interception',
  'https://gulfnews.com/uae/government/abu-dhabi-nepali-national-injured-1.500803130', '2027-01-02T06:24:10Z');
const SWEIHAN_KHALEEJ = row('Khaleej Times', '1 injured, minor damage as debris falls in Abu Dhabi’s Sweihan after successful interception',
  'https://www.khaleejtimes.com/uae/1-nepali-injured-debris-abu-dhabi-sweihan-successful-interception', '2027-01-02T06:28:36Z');
const QUAKES = [
  row('The National', "Earthquake of 2.4-magnitude recorded in Abu Dhabi's Ghuwaifat", 'https://www.thenationalnews.com/quake-24', '2026-12-31T06:35:00Z'),
  row('Gulf News', "UAE records 2.4-magnitude earthquake in Abu Dhabi's Ghuwaifat", 'https://gulfnews.com/quake-24', '2026-12-31T03:51:00Z'),
  row('Khaleej Times', "Earthquake of magnitude 2.4 hits Abu Dhabi's Ghuwaifat, NCM reports", 'https://www.khaleejtimes.com/quake-24', '2026-12-31T03:27:00Z'),
];
const THIRD_TREMOR = row('The National', 'Earthquake of 2.2 magnitude recorded in Abu Dhabi, third tremor felt in a week',
  'https://www.thenationalnews.com/quake-22', '2027-01-01T03:37:00Z');

beforeEach(() => {
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'fixture-token';
  process.env.VERCEL_ENV = 'production';
  delete process.env.VERCEL_GIT_COMMIT_SHA;
  delete process.env.LOCAL_API_MODE;
  __resetKeyPrefixCacheForTests();
  __resetRevocationMemoForTest();
  history.resetPools();
  history.setIndexReadLimiter(async (_scope, limit) => ({ allowed: true, limit, reset: 0, degraded: false }));
  hashes = new Map();
  expiries = new Map();
  revoked = [];
  mock.timers.enable({ apis: ['Date'], now: NOW });
  globalThis.fetch = async (_url, init) => {
    const batch = JSON.parse(String(init?.body)) as string[][];
    return Response.json(batch.map(([verb, key, ...rest]) => {
      if (verb === 'SMEMBERS') return { result: revoked };
      if (verb === 'HSET') {
        const hash = hashes.get(key!) ?? new Map<string, string>();
        for (let i = 0; i + 1 < rest.length; i += 2) hash.set(rest[i]!, rest[i + 1]!);
        hashes.set(key!, hash);
        return { result: rest.length / 2 };
      }
      if (verb === 'EXPIREAT') { expiries.set(key!, Number(rest[0])); return { result: 1 }; }
      assert.equal(verb, 'HVALS');
      const expiresAt = expiries.get(key!);
      if (expiresAt !== undefined && expiresAt * 1000 <= Date.now()) return { result: [] };
      return { result: [...(hashes.get(key!)?.values() ?? [])] };
    }));
  };
});

afterEach(() => {
  history.setIndexReadLimiter(null);
  mock.timers.reset();
  globalThis.fetch = originalFetch;
  for (const key of envKeys) {
    if (oldEnv[key] === undefined) delete process.env[key];
    else process.env[key] = oldEnv[key];
  }
  __resetKeyPrefixCacheForTests();
});

const find = (query: string, hours = HEADLINE_HISTORY_PRO_HOURS, lang = 'en') =>
  searchHeadlineHistory(query.split(' '), 'full', lang, hours, 'ip:test', Date.now());
const unserved = (items: unknown[], served: unknown[] = [], overflow: unknown[] = [], lang = 'en') =>
  digest.recordUnservedHeadlines(items as never, served as never, overflow as never, 'full', lang, Date.now());

describe('headlines the digest had no slot for', () => {
  it('finds a story that lost the category cap', async () => {
    assert.equal(await unserved([SWEIHAN_GULF, SWEIHAN_KHALEEJ]), true);
    const result = await find('sweihan', HEADLINE_HISTORY_FREE_HOURS);
    assert.deepEqual(result.headlines.map(h => h.link), [SWEIHAN_KHALEEJ.link]);
    assert.deepEqual((await find('abu dhabi')).headlines.map(h => h.link), [SWEIHAN_KHALEEJ.link, SWEIHAN_GULF.link]);
  });

  it('answers the reported query with the injury first and each older story once', async () => {
    mock.timers.setTime(at('2026-12-31T07:00:00Z'));
    await writeHeadlineHistory(QUAKES, 'full', 'en', Date.now());
    mock.timers.setTime(at('2027-01-01T04:00:00Z'));
    await writeHeadlineHistory([THIRD_TREMOR], 'full', 'en', Date.now());
    mock.timers.setTime(NOW);
    await unserved([SWEIHAN_GULF, SWEIHAN_KHALEEJ]);
    const { headlines } = await find('abu dhabi');
    assert.deepEqual(headlines.map(h => [h.link, h.otherSources]), [
      [SWEIHAN_KHALEEJ.link, []],
      [SWEIHAN_GULF.link, []],
      [THIRD_TREMOR.link, []],
      [QUAKES[0]!.link, ['Gulf News', 'Khaleej Times']],
    ]);
    assert.deepEqual(headlines[3]!.otherHeadlines, [
      { source: QUAKES[1]!.source, title: QUAKES[1]!.title, link: QUAKES[1]!.link, publishedAt: QUAKES[1]!.publishedAt },
      { source: QUAKES[2]!.source, title: QUAKES[2]!.title, link: QUAKES[2]!.link, publishedAt: QUAKES[2]!.publishedAt },
    ], 'otherHeadlines carries full metadata for each grouped outlet');
  });

  it('also keeps rows past the per-feed cap, and leaves out what the digest served', async () => {
    await unserved([SWEIHAN_GULF], [SWEIHAN_GULF], [SWEIHAN_KHALEEJ]);
    const stored = [...hashes.values()].flatMap(hash => [...hash.values()]).map(value => JSON.parse(value).l);
    assert.deepEqual(stored, [SWEIHAN_KHALEEJ.link]);
  });

  it('keeps another wording of a served article', async () => {
    const reworded = { ...SWEIHAN_GULF, title: 'Falling debris injures Nepali resident in Sweihan' };
    await unserved([SWEIHAN_GULF, reworded], [SWEIHAN_GULF]);
    assert.deepEqual((await find('nepali')).headlines.map(h => h.title), [reworded.title]);
  });

  it('writes the newest rows when a build holds more than one write takes, and says how many were left out', async () => {
    const warn = mock.method(console, 'warn', () => {});
    try {
      const rows = Array.from({ length: MAX_UNSERVED_PER_WRITE + 5 }, (_, i) =>
        row('Gulf News', `Story number ${i} tail`, `https://gulfnews.com/s/${i}`, NOW - HOUR - i));
      await unserved([...rows].reverse());
      const stored = [...hashes.values()].flatMap(hash => [...hash.values()]).map(value => JSON.parse(value).p);
      assert.equal(stored.length, MAX_UNSERVED_PER_WRITE);
      assert.equal(Math.min(...stored), NOW - HOUR - (MAX_UNSERVED_PER_WRITE - 1));
      assert.match(String(warn.mock.calls[0]?.arguments[0]), /left out 5/);
    } finally {
      warn.mock.restore();
    }
  });

  it('keeps old, off-language and off-publisher rows out', async () => {
    await unserved([
      { ...SWEIHAN_GULF, publishedAt: NOW - 7 * HOUR },
      { ...SWEIHAN_KHALEEJ, link: 'https://phish.example/login' },
    ]);
    await unserved([SWEIHAN_GULF], [], [], 'fr');
    assert.equal(hashes.size, 0);
  });

  it('searches them for 24 hours on both routes, and never reads a bucket that expired', async () => {
    await unserved([SWEIHAN_GULF]);
    for (const [hours, expected] of [[23, 1], [25, 0]] as const) {
      mock.timers.setTime(NOW + hours * HOUR);
      history.resetPools();
      assert.equal((await find('nepali', HEADLINE_HISTORY_FREE_HOURS)).headlines.length, expected, `free, ${hours} h`);
      assert.equal((await find('nepali')).headlines.length, expected, `pro, ${hours} h`);
    }
  });

  it('applies the 24 hours to an index read before the row reached them', async () => {
    await writeHeadlineHistory([THIRD_TREMOR], 'full', 'en', Date.now());
    await unserved([SWEIHAN_GULF]);
    mock.timers.setTime(NOW + 24 * HOUR - 20_000);
    assert.equal((await find('abu dhabi')).headlines.length, 2);
    // The same minute's memoized index: no second read.
    mock.timers.setTime(NOW + 24 * HOUR + 20_000);
    assert.deepEqual((await find('abu dhabi')).headlines.map(h => h.link), [THIRD_TREMOR.link], 'the served row keeps its seven days');
  });

  it('keeps a served row for its own window when a later build fetched it without serving it', async () => {
    await writeHeadlineHistory([SWEIHAN_GULF], 'full', 'en', Date.now());
    mock.timers.setTime(NOW + HOUR);
    await unserved([SWEIHAN_GULF]);
    for (const sinceUnserved of [24 * HOUR - 20_000, 24 * HOUR + 20_000, 48 * HOUR]) {
      mock.timers.setTime(NOW + HOUR + sinceUnserved);
      assert.deepEqual((await find('nepali')).headlines.map(h => h.link), [SWEIHAN_GULF.link], `${sinceUnserved} ms`);
    }
  });

  it('drops a revoked row', async () => {
    await unserved([SWEIHAN_GULF]);
    revoked = [SWEIHAN_GULF.link];
    assert.deepEqual((await find('nepali')).headlines, []);
  });

  it('finds English unserved headlines when searching from a non-English dashboard edition', async () => {
    await unserved([SWEIHAN_GULF], [], [], 'en');
    for (const lang of ['ar', 'fr']) {
      history.resetPools();
      assert.deepEqual(
        (await find('abu dhabi', HEADLINE_HISTORY_FREE_HOURS, lang)).headlines.map(h => h.link),
        [SWEIHAN_GULF.link],
        `${lang} edition fetches English feeds and must find English unserved headlines`,
      );
    }
  });

  it('keeps served history searchable when unserved-slot reads fail', async () => {
    await writeHeadlineHistory([THIRD_TREMOR], 'full', 'en', Date.now());
    const baseFetch = globalThis.fetch;
    const warn = mock.method(console, 'warn', () => {});
    try {
      globalThis.fetch = async (input, init) => {
        const batch = JSON.parse(String(init?.body)) as string[][];
        if (batch.every(([verb, key]) => verb === 'HVALS' && String(key).startsWith('news:headline-unserved:'))) {
          return Response.json(batch.map(() => ({ error: 'fixture unserved timeout' })));
        }
        return baseFetch(input, init);
      };
      history.resetPools();
      const result = await find('abu dhabi', HEADLINE_HISTORY_FREE_HOURS);
      assert.equal(result.state, 'complete');
      assert.deepEqual(result.headlines.map(h => h.link), [THIRD_TREMOR.link]);
    } finally {
      warn.mock.restore();
      globalThis.fetch = baseFetch;
    }
  });

  it('keeps INTEL_SOURCES headlines through the persist link gate and into history', async () => {
    const intel = row('Defense One', 'Pentagon tests new counter-drone interceptor in Gulf', 'https://www.defenseone.com/defense-systems/2027/01/counter-drone/1', '2027-01-02T06:15:00Z');
    assert.equal(await unserved([intel]), true);
    assert.deepEqual((await find('counter drone')).headlines.map(h => h.link), [intel.link]);
  });

  it('does not let 12 newer unserved wordings of a URL displace its served alert wording', async () => {
    const url = 'https://www.reuters.com/live-gulf';
    const alerted = row('Reuters World', 'Iran strikes radar base near Strait of Hormuz', url, '2027-01-02T02:00:00Z');
    mock.timers.setTime(at('2027-01-02T02:05:00Z'));
    await writeHeadlineHistory([alerted], 'full', 'en', Date.now());
    for (let i = 0; i < 12; i += 1) {
      mock.timers.setTime(at('2027-01-02T03:00:00Z') + i * 60_000);
      await unserved([row('Reuters World', `Live Gulf updates revision number ${i}`, url, Date.now())]);
    }
    history.resetPools();
    assert.deepEqual((await find('radar base')).headlines.map(h => h.title), [alerted.title]);
  });

  it('keeps the 12 most recently served wordings when an unserved build re-fetches a 13th older served wording', async () => {
    const url = 'https://www.reuters.com/thirteen-retitles';
    const oldest = row('Reuters World', 'Oldest served wording alpha zero', url, '2027-01-02T01:00:00Z');
    mock.timers.setTime(at('2027-01-02T01:00:00Z'));
    await writeHeadlineHistory([oldest], 'full', 'en', Date.now());
    for (let i = 1; i <= 12; i += 1) {
      const ts = at('2027-01-02T01:00:00Z') + i * 10 * 60_000;
      const tag = `wording${String(i).padStart(2, '0')}`;
      mock.timers.setTime(ts);
      await writeHeadlineHistory([row('Reuters World', `Newer served title ${tag}`, url, ts)], 'full', 'en', ts);
    }
    // Later unserved fetch sees the oldest served wording again; it must not bump
    // its served timestamp ahead of wording01 (which is inside the 12 most recently served).
    mock.timers.setTime(at('2027-01-02T05:00:00Z'));
    await unserved([row('Reuters World', oldest.title, url, at('2027-01-02T01:00:00Z'))]);
    history.resetPools();
    assert.deepEqual((await find('wording01')).headlines.map(h => h.title), ['Newer served title wording01']);
    assert.deepEqual((await find('alpha zero')).headlines, []);
  });
});

describe('rows past the per-feed cap', () => {
  const item = (title: string, link: string, ageMin: number) =>
    `<item><title>${title}</title><link>${link}</link><pubDate>${new Date(NOW - ageMin * 60_000).toUTCString()}</pubDate></item>`;
  const parse = (feed: { name: string; url: string; lang?: string }, host: string, late: [string, number][], variant = 'full') => {
    const xml = `<rss><channel>${[
      ...Array.from({ length: 5 }, (_, i) => item(`Titre ordinaire ${i}`, `https://${host}/top-${i}`, i + 1)),
      ...late.map(([title, age], i) => item(title, `https://${host}/late-${i}`, age)),
    ].join('')}</channel></rss>`;
    const parsed = digest.parseRssXml(xml, feed, variant)!;
    return [...(parsed.alertOverflowItems ?? []), ...(parsed.searchOverflowItems ?? [])];
  };
  const FRANCEINFO = { name: 'Franceinfo', url: 'https://www.franceinfo.fr/titres.rss', lang: 'fr' };
  const BBC = { name: 'BBC World', url: 'https://feeds.bbci.co.uk/news/world/rss.xml' };

  it('are kept in every language and edition', async () => {
    for (const variant of ['full', 'tech']) {
      const rows = parse(FRANCEINFO, 'www.franceinfo.fr', [['Un drone abattu au-dessus de Toulon', 20], ['Vieille nouvelle', 7 * 60]], variant);
      assert.deepEqual(rows.map(r => r.title), ['Un drone abattu au-dessus de Toulon'], variant);
      hashes.clear();
      history.resetPools();
      await unserved([], [], rows, 'fr');
      assert.deepEqual((await find('drone toulon', HEADLINE_HISTORY_FREE_HOURS, 'fr')).headlines.map(h => h.source), ['Franceinfo'], variant);
    }
  });

  it('caps searchOverflowItems per feed so one busy feed cannot bloat cached entries', () => {
    const late: [string, number][] = Array.from({ length: 80 }, (_, i) => [`Dépêche régionale numéro ${i}`, i + 1]);
    assert.equal(parse(FRANCEINFO, 'www.franceinfo.fr', late).length, 50);
  });

  it('are kept when they are no use to the alert pool, each once', () => {
    const late: [string, number][] = [
      ['BBC at scene in Kyiv neighbourhood after deadly daytime Russian attack', 8],
      ['Opinion: Why sanctions are reshaping trade', 10],
      ['WATCH LIVE: Parliament questions', 11],
    ];
    assert.deepEqual(parse(BBC, 'www.bbc.co.uk', late).map(r => r.title), late.map(([title]) => title));
    assert.deepEqual(parse(BBC, 'phish.example', late), [], 'off-publisher links stay out');
  });
});

describe('a digest build', () => {
  // Five outlets with five fresher stories each fill the 20 middleeast slots, as on
  // 2027-01-02, so the Khaleej Times injury loses the category cap.
  it('hands the stories its caps dropped to waitUntil, and Cmd+K then finds them', async () => {
    const feeds = VARIANT_FEEDS.full!.middleeast!.filter(feed => !feed.lang || feed.lang === 'en');
    const khaleej = feeds.find(feed => feed.name === 'Khaleej Times')!;
    const values = new Map<string, unknown>();
    const store = (feed: typeof khaleej, items: unknown[], searchOverflowItems: unknown[] = []) => values.set(rssFeedCacheKey('full', feed.url),
      encodeFeedEntry({ items, searchOverflowItems, parsedAt: NOW, parsedTotal: items.length, droppedUndated: 0 }));
    const parsed = (source: string, title: string, link: string, publishedAt: number) => ({
      source, title, link, publishedAt, isAlert: false, level: 'info', category: 'general', confidence: 0.5,
      classSource: 'keyword', importanceScore: 10, corroborationCount: 1, lang: 'en', description: '',
    });
    store(khaleej, [parsed('Khaleej Times', SWEIHAN_KHALEEJ.title, SWEIHAN_KHALEEJ.link, SWEIHAN_KHALEEJ.publishedAt)],
      [row('Khaleej Times', 'Opinion: Why the UAE stays calm under fire', 'https://www.khaleejtimes.com/opinion/calm', '2027-01-02T05:00:00Z')]);
    const fillers = feeds.filter(feed => ['BBC Middle East', 'Al Jazeera', 'Guardian ME', 'The National', 'Gulf News', 'Times of Israel', 'Haaretz', 'Arab News'].includes(feed.name)).slice(0, 5);
    assert.equal(fillers.length, 5);
    fillers.forEach((feed, f) => store(feed, Array.from({ length: 5 }, (_, i) =>
      parsed(feed.name, `Filler ${f}${i} ministers discuss topic ${f * 5 + i}`, `https://${new URL(feed.url).hostname}/filler/${f}-${i}`, NOW - (i + 1) * 60_000))));

    const redis = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith('https://redis.example.test')) return new Response('', { status: 503 });
      if (!init?.body) {
        const key = decodeURIComponent(new URL(url).pathname.replace(/^\/get\//, ''));
        const value = values.get(key);
        return Response.json({ result: value === undefined ? null : JSON.stringify(value) });
      }
      const batch = JSON.parse(String(init.body)) as unknown[];
      if (!Array.isArray(batch[0])) return Response.json({ result: null });
      const results = [];
      for (const command of batch as string[][]) {
        const ours = String(command[1]).startsWith('news:headline-') || command[0] === 'SMEMBERS';
        if (ours) results.push(...await (await redis('', { body: JSON.stringify([command]) })).json());
        else if (command[0] === 'GET') results.push({ result: values.has(command[1]!) ? JSON.stringify(values.get(command[1]!)) : null });
        else results.push({ result: null });
      }
      return Response.json(results);
    };
    const tasks: Promise<unknown>[] = [];
    const ctx = { waitUntil: (task: Promise<unknown>) => { tasks.push(task); } };
    const response = await runWithUsageScope({ ctx, requestId: 'r', customerId: null, route: 'digest', tier: 0 } as never, () =>
      listFeedDigest({ request: new Request('https://example.test/'), pathParams: {}, headers: {} } as never, { variant: 'full', lang: 'en', category: '' } as never));
    const shown = response.categories.middleeast!.items.map(item => item.link);
    assert.equal(shown.length, 20);
    assert.ok(!shown.includes(SWEIHAN_KHALEEJ.link), 'precondition: the category cap dropped it');
    await Promise.allSettled(tasks);
    history.resetPools();
    assert.deepEqual((await find('sweihan', HEADLINE_HISTORY_FREE_HOURS)).headlines.map(h => h.link), [SWEIHAN_KHALEEJ.link]);
    assert.equal((await find('calm under fire', HEADLINE_HISTORY_FREE_HOURS)).headlines.length, 1, 'past the feed cap');
  });
});

describe('one row per story', () => {
  const near = (a: string, b: string, hoursApart = 1) =>
    isSameStory({ title: a, source: 'Gulf News', publishedAt: NOW }, { title: b, source: 'Khaleej Times', publishedAt: NOW - hoursApart * HOUR });

  it('joins outlets reporting one event', () => {
    assert.equal(near(QUAKES[0]!.title, QUAKES[1]!.title), true);
    assert.equal(near(QUAKES[0]!.title, QUAKES[2]!.title), true);
    assert.equal(near('Abu Dhabi reports one person hurt by falling debris on building - Reuters', 'Abu Dhabi reports one person hurt by falling debris on building'), true);
  });

  it('keeps events apart that share most of their words', () => {
    assert.equal(near("Earthquake of 2.2-magnitude recorded in Abu Dhabi's Ghuwaifat", QUAKES[0]!.title), false, 'another magnitude');
    assert.equal(near('138 earthquakes recorded in Kanlaon Volcano', '212 earthquakes recorded in Kanlaon Volcano'), false, 'another count');
    assert.equal(near('Abu Dhabi reports 1 killed and 2 injured after falling debris hits residential building', 'Abu Dhabi reports 1 killed and 3 injured after falling debris hits residential building'), false, 'one shared count, one different');
    assert.equal(near('Dubai: 1 killed, 2 injured by debris', 'Abu Dhabi: 1 killed, 2 injured by debris'), false, 'another place');
    assert.equal(near(SWEIHAN_GULF.title, "Dubai: 1 Indian national dead, 2 injured by debris caused by Iran's attack"), false);
    assert.equal(near(SWEIHAN_KHALEEJ.title, 'One killed and three injured in the UAE after interception debris falls on buildings'), false);
    assert.equal(near('Oil prices rise as trouble returns to Hormuz', 'Oil prices rise as trouble returns to Hormuz', 25), false, 'another day');
  });

  it('never joins two items of one publisher, whose near-identical titles are usually separate items', () => {
    const one = (left: string, right: string, source: string, other = source) =>
      isSameStory({ title: left, source, publishedAt: NOW }, { title: right, source: other, publishedAt: NOW });
    assert.equal(one('FAA eases Cuba airspace restrictions for US airlines after military strikes', 'FAA extends Cuba airspace ban for US airlines after military strikes', 'Reuters World', 'Reuters US'), false);
    assert.equal(one('Gold Rate Today in Delhi (26 Dec 2026)', 'Gold Rate Today in Agartala (26 Dec 2026)', 'Kotak Neo'), false);
  });

  it('compares with the listed row, so a chain of near matches cannot swallow a different headline', async () => {
    await writeHeadlineHistory([
      row('AP News', 'US, Israel launch airstrikes against Iran in major escalation of conflict', 'https://apnews.com/a', '2027-01-02T05:41:00Z'),
      row('CNBC', 'Oil prices climb, bitcoin slides as U.S. and Israel launch new strikes on Iran', 'https://www.cnbc.com/b', '2027-01-02T00:57:00Z'),
      row('CNN World', 'US, Israel launch new strikes on Iran', 'https://www.cnn.com/c', '2027-01-01T23:52:00Z'),
    ], 'full', 'en', Date.now());
    const links = (await find('iran')).headlines.map(h => h.link);
    assert.ok(links.includes('https://www.cnbc.com/b'), `the markets story stays listed: ${links}`);
  });

  it('reads numbers in any script, keeps versions/dates and word counts >10 apart, and equates comma decimals', () => {
    assert.equal(near('زلزال بقوة ٢٫٢ درجة يضرب أبوظبي اليوم', 'زلزال بقوة ٢٫٤ درجة يضرب أبوظبي اليوم'), false, 'Arabic digits');
    assert.equal(near('زلزال بقوة ٢٫٤ درجة يضرب أبوظبي اليوم', 'زلزال بقوة 2.4 درجة يضرب أبوظبي اليوم'), true, 'one number, two scripts');
    assert.equal(near('दिल्ली में ३ मंजिला इमारत गिरी, राहत कार्य जारी', 'दिल्ली में ५ मंजिला इमारत गिरी, राहत कार्य जारी'), false, 'Devanagari digits');
    assert.equal(near('Security advisory for OpenSSL 3.1.2 critical flaw', 'Security advisory for OpenSSL 3.4.5 critical flaw'), false, 'multi-dot versions never collapse to NaN');
    assert.equal(near('Advisory published 02.01.2027 for regional airspace', 'Advisory published 03.01.2027 for regional airspace'), false, 'dotted dates never collapse to NaN');
    assert.equal(near('One killed in Abu Dhabi building debris strike', 'Eleven killed in Abu Dhabi building debris strike'), false, 'number words past ten still conflict');
    assert.equal(near('2 killed in Abu Dhabi building debris strike', 'Dozens killed in Abu Dhabi building debris strike'), false, 'digit vs dozens still conflicts');
    assert.equal(near('Séisme de magnitude 2,4 enregistré à Abou Dabi', 'Séisme de magnitude 2.4 enregistré à Abou Dabi'), true, 'European decimal comma matches dot');
  });

  it('lists a second article of a publisher the row already names', async () => {
    const second = row('Gulf News', `${QUAKES[1]!.title} today`, 'https://gulfnews.com/quake-24-b', '2026-12-31T03:40:00Z');
    await writeHeadlineHistory([...QUAKES, second], 'full', 'en', Date.now());
    const { headlines } = await find('abu dhabi');
    assert.deepEqual(headlines.map(h => [h.link, h.otherSources]), [
      [QUAKES[0]!.link, ['Gulf News', 'Khaleej Times']],
      [second.link, []],
    ]);
  });

  it('never puts contradicting numbers in one row, even under a headline that gives none', async () => {
    await writeHeadlineHistory([
      row('The National', 'Falling debris injures residents in Abu Dhabi tower block', 'https://www.thenationalnews.com/n', '2027-01-02T06:30:00Z'),
      row('Gulf News', 'Falling debris injures 3 residents in Abu Dhabi tower block', 'https://gulfnews.com/n', '2027-01-02T06:20:00Z'),
      row('Khaleej Times', 'Falling debris injures 8 residents in Abu Dhabi tower block', 'https://www.khaleejtimes.com/n', '2027-01-02T06:10:00Z'),
    ], 'full', 'en', Date.now());
    assert.deepEqual((await find('falling debris')).headlines.map(h => [h.source, h.otherSources]),
      [['The National', ['Gulf News']], ['Khaleej Times', []]]);
  });

  it('counts outlets that ran the identical headline, and still lists the title once', async () => {
    const title = 'Abu Dhabi reports one person hurt by falling debris on building';
    await writeHeadlineHistory([
      row('AP News', title, 'https://apnews.com/d', '2027-01-02T06:30:00Z'),
      row('BBC World', title, 'https://www.bbc.co.uk/d', '2027-01-02T06:20:00Z'),
      row('BBC World', title, 'https://www.bbc.co.uk/d2', '2027-01-02T06:10:00Z'),
      row('CNN World', title, 'https://www.cnn.com/d', '2026-12-30T06:10:00Z'),
    ], 'full', 'en', Date.now());
    const result = await find('falling debris');
    assert.equal(result.headlines.length, 1);
    assert.equal(result.searchedHeadlines, 1, 'titles, not copies');
    assert.deepEqual([result.headlines[0]!.source, result.headlines[0]!.otherSources], ['AP News', ['BBC World']], 'another day is another report');
  });

  it('still joins a headline that only leaves a number out', () => {
    assert.equal(near('Abu Dhabi reports 1 killed and 2 injured after falling debris hits residential building', 'Abu Dhabi reports 1 killed after falling debris hits residential building'), true);
  });

  it('lists a headline typed whole first and as itself, whatever newer copy contains it', async () => {
    const asked = row('CNN World', 'US, Israel launch new strikes on Iran - CNN World', 'https://www.cnn.com/c', '2027-01-01T23:52:00Z');
    await writeHeadlineHistory([
      asked,
      row('AP News', 'US, Israel launch new strikes on Iran overnight', 'https://apnews.com/a', '2027-01-02T05:41:00Z'),
    ], 'full', 'en', Date.now());
    const { headlines } = await find('us israel launch new strikes on iran');
    assert.deepEqual(headlines.map(h => [h.link, h.otherSources]), [[asked.link, ['AP News']]]);
  });

  it('lists the wording that was asked for', async () => {
    await writeHeadlineHistory(QUAKES, 'full', 'en', Date.now());
    const { headlines } = await find('hits abu dhabi s ghuwaifat ncm reports');
    assert.equal(headlines[0]!.link, QUAKES[2]!.link);
  });
});

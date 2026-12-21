// #4920: completeness measurement — feed-health payload/silent-zeros,
// recall benchmark math, selection-gate drop stats, coverage-ledger and
// provenance wiring.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildFeedHealthPayload,
  isCbcRss,
  isGoogleNewsWrapper,
  SILENT_ZERO_THRESHOLD,
  SUSTAINED_FAILURE_THRESHOLD,
  sustainedAlarmCount,
} from '../scripts/_feed-health.mjs';
import { computeRecall } from '../scripts/_recall-benchmark-core.mjs';
import { selectTopStories } from '../scripts/_clustering.mjs';
import { extractFeeds, extractServerFeeds } from '../scripts/validate-rss-feeds.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readSrc = (rel) => readFileSync(resolve(root, rel), 'utf-8');

const GN = 'https://news.google.com/rss/search?q=site%3Areuters.com&hl=en-US&gl=US&ceid=US:en';

describe('feed-health payload (#4920a)', () => {
  it('includes CBC native RSS so daily feed-health monitors it (#6624)', () => {
    const feeds = extractServerFeeds();
    const cbc = feeds.find((f) => f.name === 'CBC News');
    assert.ok(cbc, 'CBC News must be in the server digest catalog feed-health publishes');
    assert.equal(cbc.url, 'https://www.cbc.ca/webfeed/rss/rss-world');
    assert.equal(isGoogleNewsWrapper(cbc.url), false, 'CBC is native RSS, not a GNews workaround');
    assert.equal(isCbcRss(cbc.url), true);
  });

  it('CBC sustained fetch failure alerts after N consecutive DEAD/EMPTY runs, not a single blip (#6624)', () => {
    const url = 'https://www.cbc.ca/webfeed/rss/rss-world';
    assert.equal(SUSTAINED_FAILURE_THRESHOLD, SILENT_ZERO_THRESHOLD,
      'CBC uses the same consecutive-run window as silent-zeros');

    const blip = buildFeedHealthPayload(
      [{ name: 'CBC News', url, status: 'DEAD', detail: 'HTTP 403' }],
      null,
      1,
    );
    assert.equal(blip.feeds[url].consecutiveEmpty, 1);
    assert.equal(blip.feeds[url].cbc, true);
    assert.equal(blip.feeds[url].sustainedFailure, undefined);
    assert.deepEqual(blip.sustainedFailures, [], 'one 403 is a blip, not an alert');
    assert.deepEqual(blip.silentZeros, [], 'CBC is native RSS — not a silent-zero wrapper');

    const sustained = buildFeedHealthPayload(
      [{ name: 'CBC News', url, status: 'DEAD', detail: 'HTTP 403' }],
      blip,
      2,
    );
    assert.equal(sustained.feeds[url].consecutiveEmpty, SUSTAINED_FAILURE_THRESHOLD);
    assert.equal(sustained.feeds[url].sustainedFailure, true);
    assert.equal(sustained.sustainedFailures.length, 1, 'N consecutive CBC failures = alert');
    assert.equal(sustained.sustainedFailures[0].name, 'CBC News');
    assert.equal(sustained.sustainedFailures[0].url, url);
    assert.equal(sustained.sustainedFailures[0].status, 'DEAD');
    assert.deepEqual(sustained.silentZeros, [], 'CBC still must not enter silentZeros');

    const recovered = buildFeedHealthPayload(
      [{ name: 'CBC News', url, status: 'OK' }],
      sustained,
      3,
    );
    assert.equal(recovered.feeds[url].consecutiveEmpty, 0);
    assert.equal(recovered.feeds[url].sustainedFailure, undefined);
    assert.deepEqual(recovered.sustainedFailures, [], 'recovery clears the CBC alert');
  });

  it('classifies wrappers and counts statuses', () => {
    const payload = buildFeedHealthPayload([
      { name: 'BBC', url: 'https://feeds.bbci.co.uk/news/world/rss.xml', status: 'OK', catalog: 'both' },
      { name: 'Reuters GN', url: GN, status: 'EMPTY', catalog: 'server' },
      { name: 'Dead Feed', url: 'https://example.com/rss', status: 'DEAD', detail: 'Timeout (15s)' },
    ], null, 1_000);
    assert.equal(payload.summary.ok, 1);
    assert.equal(payload.summary.empty, 1);
    assert.equal(payload.summary.dead, 1);
    assert.equal(payload.feeds[GN].wrapper, true);
    assert.equal(payload.feeds[GN].consecutiveEmpty, 1);
    assert.deepEqual(payload.silentZeros, [], 'one empty run is not yet a silent zero');
  });

  it('silent zero fires for a wrapper after consecutive empty runs, and resets on recovery', () => {
    const run1 = buildFeedHealthPayload([{ name: 'R', url: GN, status: 'EMPTY' }], null, 1);
    const run2 = buildFeedHealthPayload([{ name: 'R', url: GN, status: 'EMPTY' }], run1, 2);
    assert.equal(run2.feeds[GN].consecutiveEmpty, SILENT_ZERO_THRESHOLD);
    assert.equal(run2.silentZeros.length, 1, 'wrapper empty across runs = silent zero');

    const run3 = buildFeedHealthPayload([{ name: 'R', url: GN, status: 'OK' }], run2, 3);
    assert.equal(run3.feeds[GN].consecutiveEmpty, 0, 'recovery resets the streak');
    assert.deepEqual(run3.silentZeros, []);
  });

  it('non-wrapper feeds never appear in silentZeros regardless of streak', () => {
    const url = 'https://example.com/rss';
    let prev = null;
    for (let i = 0; i < 4; i++) {
      prev = buildFeedHealthPayload([{ name: 'X', url, status: 'EMPTY' }], prev, i);
    }
    assert.equal(prev.feeds[url].consecutiveEmpty, 4);
    assert.deepEqual(prev.silentZeros, [], 'silent-zero is a wrapper-specific signal');
  });

  it('names native feeds dead across consecutive runs as sustained failures (#12826)', () => {
    const url = 'https://feeds.bbci.co.uk/news/world/rss.xml';
    const run1 = buildFeedHealthPayload(
      [{ name: 'BBC World', url, status: 'DEAD', detail: 'Timeout (15s)' }],
      null,
      1,
    );
    assert.deepEqual(run1.sustainedFailures, [], 'one dead run is a blip');
    assert.equal(run1.feeds[url].sustainedFailure, undefined);

    const run2 = buildFeedHealthPayload(
      [{ name: 'BBC World', url, status: 'DEAD', detail: 'Timeout (15s)' }],
      run1,
      2,
    );
    assert.equal(run2.feeds[url].consecutiveEmpty, SUSTAINED_FAILURE_THRESHOLD);
    assert.equal(run2.feeds[url].sustainedFailure, true);
    assert.equal(run2.sustainedFailures.length, 1, 'native feed dead across runs must be named');
    assert.equal(run2.sustainedFailures[0].name, 'BBC World');
    assert.equal(run2.sustainedFailures[0].url, url);
    assert.equal(run2.sustainedFailures[0].status, 'DEAD');
    assert.deepEqual(run2.silentZeros, [], 'native RSS is not a silent-zero wrapper');
    assert.equal(sustainedAlarmCount(run2), 0, 'third-party native listing is not a seed-meta alarm');
  });

  it('lists native EMPTY streaks and keeps Google News wrappers in silentZeros (#12826)', () => {
    const bbc = 'https://feeds.bbci.co.uk/news/world/rss.xml';
    const reuters = 'https://www.reutersagency.com/feed/?taxonomy=best-topics&post_type=best';
    const cbc = 'https://www.cbc.ca/webfeed/rss/rss-world';
    const results = [
      { name: 'BBC World', url: bbc, status: 'EMPTY' },
      { name: 'Reuters', url: reuters, status: 'DEAD', detail: 'HTTP 403' },
      { name: 'CBC News', url: cbc, status: 'DEAD', detail: 'HTTP 403' },
      { name: 'Reuters GN', url: GN, status: 'EMPTY' },
      { name: 'Live', url: 'https://www.aljazeera.com/xml/rss/all.xml', status: 'OK' },
    ];
    const run1 = buildFeedHealthPayload(results, null, 1);
    assert.deepEqual(run1.sustainedFailures, []);
    assert.deepEqual(run1.silentZeros, []);
    assert.equal(sustainedAlarmCount(run1), 0);

    const run2 = buildFeedHealthPayload(results, run1, 2);
    assert.equal(run2.sustainedFailures.length, 3, 'every native dead/empty streak is named');
    assert.deepEqual(run2.sustainedFailures.map((f) => f.name), ['BBC World', 'CBC News', 'Reuters']);
    assert.equal(run2.feeds[bbc].sustainedFailure, true);
    assert.equal(run2.feeds[reuters].sustainedFailure, true);
    assert.equal(run2.feeds[cbc].sustainedFailure, true);
    assert.equal(run2.silentZeros.length, 1);
    assert.equal(run2.silentZeros[0].url, GN);
    assert.equal(run2.feeds[GN].sustainedFailure, undefined, 'wrappers stay off the native list');
    assert.equal(sustainedAlarmCount(run2), 1, 'only CBC escalates seed-meta');

    const recovered = buildFeedHealthPayload(
      results.map((r) => (r.url === bbc ? { ...r, status: 'OK' } : r)),
      run2,
      3,
    );
    assert.equal(recovered.feeds[bbc].sustainedFailure, undefined);
    assert.equal(recovered.feeds[bbc].consecutiveEmpty, 0);
    assert.equal(recovered.sustainedFailures.length, 2);
    assert.ok(!recovered.sustainedFailures.some((f) => f.url === bbc));
  });

  it('sorts listed native failures by streak then name (#12826)', () => {
    const shortUrl = 'https://feeds.bbci.co.uk/news/world/rss.xml';
    const longUrl = 'https://www.aljazeera.com/xml/rss/all.xml';
    const prev = {
      feeds: {
        [shortUrl]: { consecutiveEmpty: 1 },
        [longUrl]: { consecutiveEmpty: 29 },
      },
    };
    const payload = buildFeedHealthPayload([
      { name: 'BBC World', url: shortUrl, status: 'DEAD' },
      { name: 'Al Jazeera', url: longUrl, status: 'EMPTY' },
    ], prev, 1);
    assert.equal(payload.sustainedFailures[0].url, longUrl);
    assert.equal(payload.sustainedFailures[0].consecutiveEmpty, 30);
    assert.equal(payload.sustainedFailures[1].url, shortUrl);
    assert.equal(payload.sustainedFailures[1].consecutiveEmpty, 2);
    assert.equal(sustainedAlarmCount(payload), 0);
  });

  it('isGoogleNewsWrapper matches search wrappers only', () => {
    assert.equal(isGoogleNewsWrapper(GN), true);
    assert.equal(isGoogleNewsWrapper('https://feeds.bbci.co.uk/news/world/rss.xml'), false);
  });
});

describe('recall benchmark math (#4920c)', () => {
  const digest = [
    'Iran threatens to close Strait of Hormuz if US blockade continues',
    'Turkey hikes interest rates to 50% in surprise move',
    'Magnitude 6.8 earthquake strikes northern Chile',
  ];

  it('matches edit-variants of carried stories and reports misses with evidence', () => {
    const external = [
      { title: 'Iran threatens to close Strait of Hormuz — live updates', url: 'https://a' },
      { title: 'Turkey hikes rates to 50% in surprise move', url: 'https://b' },
      { title: 'Nigeria fuel subsidy protests spread to Lagos', url: 'https://c' },
    ];
    const result = computeRecall(external, digest);
    assert.equal(result.matched, 2);
    assert.equal(result.total, 3);
    assert.equal(result.recallPct, 66.7);
    assert.equal(result.missed.length, 1);
    assert.match(result.missed[0].title, /Nigeria/);
    assert.ok(result.missed[0].bestScore < result.threshold);
  });

  it('excludes unvectorizable external titles from the denominator', () => {
    const result = computeRecall(
      [{ title: '!!!' }, { title: 'Turkey hikes rates to 50% in surprise move' }],
      digest,
    );
    assert.equal(result.total, 1);
    assert.equal(result.unvectorizable, 1);
    assert.equal(result.recallPct, 100);
  });

  it('empty external set yields null recall, never NaN', () => {
    const result = computeRecall([], digest);
    assert.equal(result.recallPct, null);
  });
});

describe('selectTopStories drop stats (#4920b)', () => {
  const mkCluster = (title, source, sources = 1, score = 150) => ({
    primaryTitle: title,
    primarySource: source,
    primaryLink: 'https://x',
    pubDate: new Date().toISOString(),
    sources: Array.from({ length: sources }, (_, i) => `${source}-${i}`),
    // High tier + alert to clear admissibility deterministically
    isAlert: score > 100,
    tier: 1,
  });

  it('populates considered/admissibility/sourceCap counters', () => {
    const clusters = [
      mkCluster('Iran threatens Hormuz closure blockade', 'Reuters', 3),
      mkCluster('Turkey hikes interest rates surprise move', 'Reuters', 2),
      mkCluster('Chile earthquake magnitude strikes north', 'Reuters', 2),
      mkCluster('Kenya protests spread across Nairobi city', 'Reuters', 2),
      mkCluster('Totally inadmissible single-source story here', 'BlogX', 1, 10),
    ];
    // Make the last one inadmissible: single source, no alert, low score
    clusters[4].isAlert = false;
    const stats = {};
    const selected = selectTopStories(clusters, 8, stats);
    assert.equal(stats.considered, 5);
    assert.ok(stats.admissibilityDropped >= 1, 'single-source low-score cluster dropped');
    assert.ok(stats.sourceCapDropped >= 1, 'fourth same-source cluster hits MAX_PER_SOURCE=3');
    assert.ok(selected.length <= 8);
  });

  it('stats argument is optional (call sites without it keep working)', () => {
    assert.doesNotThrow(() => selectTopStories([], 8));
  });
});

describe('server catalog extraction (#4920a)', () => {
  it('extracts the digest feed catalog with rebuilt Google News URLs', () => {
    const feeds = extractServerFeeds();
    const wrapper = feeds.find((f) => f.url.includes('news.google.com'));
    assert.ok(wrapper, 'gn() URLs must be rebuilt');
    assert.match(wrapper.url, /^https:\/\/news\.google\.com\/rss\/search\?q=.+&hl=/);
    assert.ok(feeds.every((f) => f.catalog === 'server'));
  });

  it('extracts double-quoted names (Tom\'s Hardware class — #4927 cross-model)', () => {
    const feeds = extractServerFeeds();
    assert.ok(feeds.some((f) => f.name === "Tom's Hardware"), 'double-quoted names must not be skipped');
  });

  it('uses Nature\'s canonical RSS endpoint with the runtime redirect budget', () => {
    const canonicalNatureUrl = 'https://www.nature.com/nature.rss';
    const natureFeed = extractServerFeeds().find((feed) => feed.name === 'Nature News');
    assert.equal(natureFeed?.url, canonicalNatureUrl, 'server digest must use Nature\'s canonical RSS URL');

    const clientNature = extractFeeds().find((feed) => feed.name === 'Nature News');
    assert.equal(clientNature?.url, canonicalNatureUrl, 'client catalog must use the same canonical Nature RSS endpoint');

    const validator = readSrc('scripts/validate-rss-feeds.mjs');
    assert.match(validator, /const MAX_REDIRECTS = 3;/);
    assert.match(
      validator,
      /for \(let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount\+\+\)/,
      'CI validator must allow the same three redirects as the runtime RSS proxy',
    );
  });
});

describe('coverage-ledger and provenance wiring (source-textual)', () => {
  it('digest counts every drop gate and publishes the ledger', () => {
    const src = readSrc('server/worldmonitor/news/v1/list-feed-digest.ts');
    assert.match(src, /droppedFeedCap = Math\.max\(0, matches\.length - ITEMS_PER_FEED\)/);
    // #7084: counted off the post-revocation `servable` list, not the raw one —
    // a revoked item must not occupy a cap slot NOR be counted as having
    // displaced the item behind it.
    assert.match(src, /ledgerDrops\.perCategoryCap \+= Math\.max\(0, servable\.length - MAX_ITEMS_PER_CATEGORY\)/);
    assert.match(src, /ledgerDrops\.freshnessFloor = droppedStaleTotal/);
    assert.match(src, /news:coverage-ledger:v1/);
  });

  it('insights payload carries provenance and the panel renders it', () => {
    const seedSrc = readSrc('scripts/seed-insights.mjs');
    assert.match(seedSrc, /storiesConsidered: normalizedItems\.length/);
    assert.match(seedSrc, /selectTopStories\(clusters, 8, selectionStats\)/);
    const panelSrc = readSrc('src/components/InsightsPanel.ts');
    assert.match(panelSrc, /components\.insights\.compiledFrom/);
    const en = JSON.parse(readSrc('src/locales/en.json'));
    assert.match(en.components.insights.compiledFrom, /\{\{stories\}\}.*\{\{sources\}\}/);
  });

  it('both completeness keys are registered in health surfaces', () => {
    const seedHealth = readSrc('api/seed-health.js');
    assert.match(seedHealth, /'news:feed-health'/);
    assert.match(seedHealth, /'news:recall-benchmark'/);
    const health = readSrc('api/health.js');
    assert.match(health, /news:feed-health:v1/);
    assert.match(health, /seed-meta:news:recall-benchmark/);
  });

  it('workflow passes Upstash secrets to both publishers', () => {
    const wf = readSrc('.github/workflows/feed-validation.yml');
    assert.match(wf, /UPSTASH_REDIS_REST_URL/);
    assert.match(wf, /seed-recall-benchmark\.mjs/);
  });
});

// ── #4927 review-round additions ───────────────────────────────────────────

import {
  GDELT_BULK_MAX_FUTURE_SKEW_MS,
  GDELT_BULK_REFERENCE_MAX_AGE_MS,
  materializedReferenceItems,
  runRecallBenchmark,
  unwrapEnvelope,
} from '../scripts/seed-recall-benchmark.mjs';
import { GDELT_BULK_ARTICLES_KEY } from '../scripts/_gdelt-bulk-contract.mjs';
import { publishFeedHealth } from '../scripts/validate-rss-feeds.mjs';
import { getOptionalUpstashCreds } from '../scripts/_upstash-rest.mjs';

describe('validator reads the URLs the views serve (#4927 review)', () => {
  // The validator reads shared/news-catalog.json without executing app code.
  // Its extraction must equal what the server digest and the browser fetch,
  // or the health report validates URLs nobody requests (or skips ones they do).
  it('extractServerFeeds equals the server view', async () => {
    const { buildServerVariantFeeds, buildServerIntelSources } = await import('../shared/news-catalog.ts');
    const served = new Set([
      ...Object.values(buildServerVariantFeeds()).flatMap((byCategory) => Object.values(byCategory).flat()),
      ...buildServerIntelSources(),
    ].map((feed) => feed.url));
    const extracted = extractServerFeeds().map((feed) => feed.url);
    assert.ok(served.size > 0, 'the server view is empty');
    assert.ok(extracted.length > 0, 'server extraction is empty');
    assert.deepEqual(new Set(extracted), served);
  });

  it('extractFeeds equals the browser view', async () => {
    const { NEWS_CATALOG, buildBrowserCategoryFeeds, buildBrowserIntelSources } = await import('../shared/news-catalog.ts');
    const urls = new Set();
    const add = (url) => (typeof url === 'string' ? urls.add(url) : Object.values(url).forEach((href) => urls.add(href)));
    for (const edition of Object.keys(NEWS_CATALOG.layout.browser)) {
      for (const feeds of Object.values(buildBrowserCategoryFeeds(edition))) feeds.forEach((feed) => add(feed.url));
    }
    buildBrowserIntelSources().forEach((feed) => add(feed.url));
    const extracted = extractFeeds().map((feed) => feed.url);
    assert.ok(extracted.length > 500, `browser extraction looks empty (${extracted.length})`);
    assert.deepEqual(new Set(extracted), urls);
  });
});

describe('selectTopStories overflow stat (#4927 review)', () => {
  it('counts admissible clusters that never fit under maxCount', () => {
    const clusters = Array.from({ length: 12 }, (_, i) => ({
      primaryTitle: `Distinct breaking story number ${i} about topic ${i}`,
      primarySource: `Source${i}`,
      primaryLink: `https://x/${i}`,
      pubDate: new Date().toISOString(),
      sources: [`Source${i}`, `Other${i}`],
      isAlert: true,
      tier: 1,
    }));
    const stats = {};
    const selected = selectTopStories(clusters, 8, stats);
    assert.equal(selected.length, 8);
    assert.equal(stats.overflowDropped, 4, '12 admissible distinct-source clusters, 8 slots → 4 overflow');
    assert.equal(stats.sourceCapDropped, 0);
  });
});

describe('publisher orchestration seams (#4927 review)', () => {
  it('publishFeedHealth skips cleanly without credentials', async () => {
    const prevUrl = process.env.UPSTASH_REDIS_REST_URL;
    const prevToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    try {
      const out = await publishFeedHealth([{ name: 'X', url: 'https://x/rss', status: 'OK' }]);
      assert.deepEqual(out, { published: false, reason: 'no-creds' });
      assert.equal(getOptionalUpstashCreds(), null);
    } finally {
      if (prevUrl !== undefined) process.env.UPSTASH_REDIS_REST_URL = prevUrl;
      if (prevToken !== undefined) process.env.UPSTASH_REDIS_REST_TOKEN = prevToken;
    }
  });

  it('materializedReferenceItems validates and deduplicates the bulk index', () => {
    assert.deepEqual(materializedReferenceItems({
      articles: [
        { title: 'A sufficiently long headline', url: 'https://example.com/a' },
        { title: 'A duplicate URL with another title', url: 'https://example.com/a' },
        { title: 'short', url: 'https://example.com/short' },
        { title: 'Unsafe URL is omitted but title remains', url: 'javascript:alert(1)' },
      ],
    }), [
      {
        title: 'A sufficiently long headline',
        url: 'https://example.com/a',
        vertical: 'gdelt-bulk',
      },
      {
        title: 'Unsafe URL is omitted but title remains',
        url: undefined,
        vertical: 'gdelt-bulk',
      },
    ]);
  });

  it('recall accepts the exact reference-age boundary and preserves fetchedAt in the publication', async () => {
    const nowMs = Date.parse('2026-07-30T15:00:00.000Z');
    const referenceFetchedAt = nowMs - GDELT_BULK_REFERENCE_MAX_AGE_MS;
    const writes = [];
    const articles = Array.from({ length: 20 }, (_, index) => ({
      title: `Reference headline number ${index} with enough words`,
      url: `https://example.com/reference-${index}`,
    }));
    const digest = {
      categories: {
        world: {
          items: [{ title: articles[0].title }],
        },
      },
    };

    await runRecallBenchmark({
      _getCreds: () => ({ url: 'https://redis.invalid', token: 'test' }),
      _now: () => nowMs,
      _redisCommand: async (_creds, command) => {
        if (command[0] === 'GET' && command[1] === 'news:digest:v1:full:en') {
          return { result: JSON.stringify(digest) };
        }
        if (command[0] === 'GET' && command[1] === GDELT_BULK_ARTICLES_KEY) {
          return {
            result: JSON.stringify({ articles, fetchedAt: referenceFetchedAt }),
          };
        }
        writes.push(command);
        return { result: 'OK' };
      },
      _logger: { log() {}, warn() {} },
    });

    const publication = JSON.parse(
      writes.find((command) => command[0] === 'SET' && command[1] === 'news:recall-benchmark:v1')[2],
    );
    assert.equal(publication.checkedAt, nowMs);
    assert.equal(publication.referenceFetchedAt, referenceFetchedAt);
  });

  it('recall rejects stale and future-skewed references before any publication', async () => {
    const nowMs = Date.parse('2026-07-30T15:00:00.000Z');
    const articles = Array.from({ length: 20 }, (_, index) => ({
      title: `Reference headline number ${index} with enough words`,
      url: `https://example.com/reference-${index}`,
    }));
    const digest = {
      categories: {
        world: {
          items: [{ title: articles[0].title }],
        },
      },
    };

    for (const fetchedAt of [
      nowMs - GDELT_BULK_REFERENCE_MAX_AGE_MS - 1,
      nowMs + GDELT_BULK_MAX_FUTURE_SKEW_MS + 1,
    ]) {
      const writes = [];
      await assert.rejects(
        runRecallBenchmark({
          _getCreds: () => ({ url: 'https://redis.invalid', token: 'test' }),
          _now: () => nowMs,
          _redisCommand: async (_creds, command) => {
            if (command[0] === 'GET' && command[1] === 'news:digest:v1:full:en') {
              return { result: JSON.stringify(digest) };
            }
            if (command[0] === 'GET' && command[1] === GDELT_BULK_ARTICLES_KEY) {
              return { result: JSON.stringify({ articles, fetchedAt }) };
            }
            writes.push(command);
            return { result: 'OK' };
          },
          _logger: { log() {}, warn() {} },
        }),
        fetchedAt < nowMs ? /stale/ : /future/,
      );
      assert.deepEqual(writes, [], 'a rejected reference must not publish checkedAt or activation');
    }
  });

  it('unwrapEnvelope tolerates enveloped and bare payloads', () => {
    assert.deepEqual(unwrapEnvelope({ data: { a: 1 }, fetchedAt: 5 }), { a: 1 });
    assert.deepEqual(unwrapEnvelope({ categories: {} }), { categories: {} });
    assert.equal(unwrapEnvelope(null), null);
  });
});

describe('locale integrity for provenance keys (#4927 review)', () => {
  it('every parity-tested locale carries compiledFrom with double-brace tokens', () => {
    const fs = readdirSyncLocales();
    for (const file of fs) {
      const d = JSON.parse(readSrc(`src/locales/${file}`));
      const val = d?.components?.insights?.compiledFrom;
      assert.ok(typeof val === 'string' && val.length > 0, `${file} missing compiledFrom`);
      assert.ok(val.includes('{{stories}}') && val.includes('{{sources}}'),
        `${file} compiledFrom must keep {{stories}}/{{sources}} tokens, got: ${val}`);
    }
  });
});

import { readdirSync } from 'node:fs';
function readdirSyncLocales() {
  return readdirSync(resolve(root, 'src/locales'))
    .filter((f) => f.endsWith('.json') && f !== 'en.shell.json');
}

describe('feed-health streak continuity (#4927 external review)', () => {
  it('a failed previous-state read skips publish instead of resetting streaks', async () => {
    process.env.UPSTASH_REDIS_REST_URL = 'https://stub.upstash.example';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'stub-token';
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error('ECONNRESET'); };
    try {
      const out = await publishFeedHealth([{ name: 'X', url: 'https://x/rss', status: 'EMPTY' }]);
      assert.deepEqual(out, { published: false, reason: 'previous-read-failed' });
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.UPSTASH_REDIS_REST_URL;
      delete process.env.UPSTASH_REDIS_REST_TOKEN;
    }
  });

  it('seed-meta status=error after sustained CBC failure, ok after a single blip (#6624)', async () => {
    process.env.UPSTASH_REDIS_REST_URL = 'https://stub.upstash.example';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'stub-token';
    const url = 'https://www.cbc.ca/webfeed/rss/rss-world';
    const realFetch = globalThis.fetch;

    const publishAndReadMeta = async (results, previousPayload) => {
      const sets = [];
      globalThis.fetch = async (_u, init) => {
        const cmd = JSON.parse(init.body);
        if (cmd[0] === 'GET') {
          return new Response(JSON.stringify({
            result: previousPayload ? JSON.stringify(previousPayload) : null,
          }), { status: 200 });
        }
        if (cmd[0] === 'SET') sets.push(cmd);
        return new Response(JSON.stringify({ result: 'OK' }), { status: 200 });
      };
      const out = await publishFeedHealth(results);
      const metaCmd = sets.find((c) => c[1] === 'seed-meta:news:feed-health');
      assert.ok(metaCmd, 'must SET seed-meta:news:feed-health');
      return { out, meta: JSON.parse(metaCmd[2]) };
    };

    try {
      const blip = await publishAndReadMeta(
        [{ name: 'CBC News', url, status: 'DEAD', detail: 'HTTP 403' }],
        null,
      );
      assert.equal(blip.out.published, true);
      assert.equal(blip.out.payload.sustainedFailures.length, 0);
      assert.equal(blip.meta.status, 'ok', 'a single CBC 403 must not mark seed-meta unhealthy');
      assert.equal(blip.meta.sustainedFailureCount, 0);

      const sustained = await publishAndReadMeta(
        [{ name: 'CBC News', url, status: 'DEAD', detail: 'HTTP 403' }],
        blip.out.payload,
      );
      assert.equal(sustained.out.payload.sustainedFailures.length, 1);
      assert.equal(sustained.meta.status, 'error', 'N consecutive CBC failures mark seed-meta unhealthy');
      assert.equal(sustained.meta.sustainedFailureCount, 1);
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.UPSTASH_REDIS_REST_URL;
      delete process.env.UPSTASH_REDIS_REST_TOKEN;
    }
  });

  it('lists dead third-party natives without marking seed-meta unhealthy (#12826)', async () => {
    process.env.UPSTASH_REDIS_REST_URL = 'https://stub.upstash.example';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'stub-token';
    const bbc = 'https://feeds.bbci.co.uk/news/world/rss.xml';
    const cbc = 'https://www.cbc.ca/webfeed/rss/rss-world';
    const realFetch = globalThis.fetch;

    const publishAndReadMeta = async (results, previousPayload) => {
      const sets = [];
      globalThis.fetch = async (_u, init) => {
        const cmd = JSON.parse(init.body);
        if (cmd[0] === 'GET') {
          return new Response(JSON.stringify({
            result: previousPayload ? JSON.stringify(previousPayload) : null,
          }), { status: 200 });
        }
        if (cmd[0] === 'SET') sets.push(cmd);
        return new Response(JSON.stringify({ result: 'OK' }), { status: 200 });
      };
      const out = await publishFeedHealth(results);
      const metaCmd = sets.find((c) => c[1] === 'seed-meta:news:feed-health');
      assert.ok(metaCmd, 'must SET seed-meta:news:feed-health');
      return { out, meta: JSON.parse(metaCmd[2]) };
    };

    try {
      const natives = [
        { name: 'BBC World', url: bbc, status: 'DEAD', detail: 'Timeout (15s)' },
        { name: 'Reuters', url: 'https://www.reutersagency.com/feed/?taxonomy=best-topics&post_type=best', status: 'EMPTY' },
      ];
      const blip = await publishAndReadMeta(natives, null);
      assert.equal(blip.out.payload.sustainedFailures.length, 0);
      assert.equal(blip.meta.status, 'ok');
      assert.equal(blip.meta.sustainedFailureCount, 0);

      const listed = await publishAndReadMeta(natives, blip.out.payload);
      assert.equal(listed.out.payload.sustainedFailures.length, 2, 'both natives are named');
      assert.equal(listed.meta.status, 'ok', 'ordinary third-party outages must not mark the seed unhealthy');
      assert.equal(listed.meta.sustainedFailureCount, 2, 'listing count is still published');

      const withCbc = await publishAndReadMeta(
        [...natives, { name: 'CBC News', url: cbc, status: 'DEAD', detail: 'HTTP 403' }],
        {
          ...listed.out.payload,
          feeds: {
            ...listed.out.payload.feeds,
            [cbc]: { consecutiveEmpty: 1 },
          },
        },
      );
      assert.equal(withCbc.out.payload.sustainedFailures.length, 3);
      assert.equal(withCbc.meta.status, 'error', 'CBC still escalates seed-meta');
      assert.equal(withCbc.meta.sustainedFailureCount, 3);
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.UPSTASH_REDIS_REST_URL;
      delete process.env.UPSTASH_REDIS_REST_TOKEN;
    }
  });
});

describe('selection attribution: same-source overflow (#4927 re-review)', () => {
  it('REGRESSION: candidates past maxCount are cap-attributed when their source already hit the cap', () => {
    const pubDate = '2026-01-01T00:00:00.000Z';
    const mk = (title, source) => ({
      primaryTitle: title, primarySource: source, primaryLink: `https://x/${title}`,
      pubDate, sources: [source, 'Wire'], isAlert: true, tier: 1,
    });
    // 3 selected from SameSource (hits MAX_PER_SOURCE), then 2 distinct fill
    // maxCount=5; then: 1 more SameSource (cap drop even though selection is
    // full) + 2 distinct (genuine overflow).
    const clusters = [
      mk('s1', 'SameSource'), mk('s2', 'SameSource'), mk('s3', 'SameSource'),
      mk('d1', 'A'), mk('d2', 'B'),
      mk('s4', 'SameSource'),
      mk('d3', 'C'), mk('d4', 'D'),
    ];
    const stats = {};
    const selected = selectTopStories(clusters, 5, stats);
    assert.equal(selected.length, 5);
    assert.equal(stats.sourceCapDropped, 1, 's4 is a source-cap drop, not overflow');
    assert.equal(stats.overflowDropped, 2, 'only genuinely rankable candidates count as overflow');
    assert.equal(stats.admissibilityDropped + stats.sourceCapDropped + stats.overflowDropped + selected.length, clusters.length,
      'every considered cluster is attributed exactly once');
  });
});

describe('durable activation lifecycle (#4927 re-review P1)', () => {
  it('classifyKey: on-demand softening is revoked once the activation marker exists', async () => {
    const { __testing__ } = await import('../api/health.js');
    const { classifyKey, ACTIVATION_MARKERS } = __testing__;
    assert.ok(ACTIVATION_MARKERS.newsFeedHealth.startsWith('seed-activated:'), 'marker namespace pinned');

    const baseCtx = {
      keyStrens: new Map([['news:feed-health:v1', 0]]),
      keyErrors: new Map(),
      keyMetaValues: new Map(),
      keyMetaErrors: new Map(),
      now: Date.now(),
    };
    // Never activated: missing data reads soft EMPTY_ON_DEMAND.
    const pending = classifyKey('newsFeedHealth', 'news:feed-health:v1', { allowOnDemand: true },
      { ...baseCtx, activationStates: new Map([['newsFeedHealth', false]]) });
    assert.equal(pending.status, 'EMPTY_ON_DEMAND');
    // Activated then died (marker present, data+meta expired): must alarm.
    const dead = classifyKey('newsFeedHealth', 'news:feed-health:v1', { allowOnDemand: true },
      { ...baseCtx, activationStates: new Map([['newsFeedHealth', true]]) });
    assert.equal(dead.status, 'EMPTY', 'post-activation missing data must be EMPTY, not softened');
  });

  it('publishers persist the durable marker with NO TTL alongside every publish', () => {
    const feedSrc = readSrc('scripts/validate-rss-feeds.mjs');
    assert.match(feedSrc, /\['SET', 'seed-activated:news:feed-health', '1'\]/,
      'feed-health publisher must SET the marker');
    assert.doesNotMatch(feedSrc, /'seed-activated:news:feed-health', '1', 'EX'/,
      'marker must be durable — no TTL');
    const recallSrc = readSrc('scripts/seed-recall-benchmark.mjs');
    assert.match(recallSrc, /\['SET', 'seed-activated:news:recall-benchmark', '1'\]/);
    const seedHealthSrc = readSrc('api/seed-health.js');
    assert.match(seedHealthSrc, /activationKey: 'seed-activated:news:feed-health'/,
      'seed-health gates pending-activation on the marker');
  });

  // The claim above ("missing meta with the marker present must fall through to
  // missing") used to be a regex over the exact gate expression in
  // api/seed-health.js. That guard passed for the shape of the line rather than
  // for its behaviour: it went red when #6095 rewrote the same gate to a
  // three-valued read, and it would have stayed green if the gate had been
  // inverted while keeping the expression's spelling. Drive the handler instead.
  it('seed-health: the durable marker, not the missing meta, decides pending vs missing', async () => {
    const { default: seedHealthHandler } = await import('../api/seed-health.js');
    const FEED_HEALTH_MARKER = 'seed-activated:news:feed-health';
    const FEED_HEALTH_META_KEY = 'seed-meta:news:feed-health';
    const realFetch = globalThis.fetch;
    const realKeys = process.env.WORLDMONITOR_VALID_KEYS;
    const realUrl = process.env.UPSTASH_REDIS_REST_URL;
    const realToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    process.env.WORLDMONITOR_VALID_KEYS = 'test-completeness-key';
    process.env.UPSTASH_REDIS_REST_URL = 'https://mock-upstash.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'mock-token';

    const readFeedHealth = async (markerExists) => {
      globalThis.fetch = async (_url, init) => {
        const results = JSON.parse(init.body).map(([op, key]) => {
          if (op === 'EXISTS') return { result: key === FEED_HEALTH_MARKER && markerExists ? 1 : 0 };
          if (key === FEED_HEALTH_META_KEY) return { result: null };
          return { result: JSON.stringify({ fetchedAt: Date.now(), recordCount: 10_000 }) };
        });
        return new Response(JSON.stringify(results), { status: 200 });
      };
      const res = await seedHealthHandler(new Request('https://api.worldmonitor.app/api/seed-health', {
        headers: { 'X-WorldMonitor-Key': 'test-completeness-key' },
      }));
      return (await res.json()).seeds['news:feed-health'];
    };

    try {
      assert.equal((await readFeedHealth(false)).status, 'pending-activation',
        'before the first publish an absent meta is deploy lag, not a fault');
      assert.equal((await readFeedHealth(true)).status, 'missing',
        'a publisher that ran once and died must alarm, not read as pending');
    } finally {
      globalThis.fetch = realFetch;
      if (realKeys == null) delete process.env.WORLDMONITOR_VALID_KEYS;
      else process.env.WORLDMONITOR_VALID_KEYS = realKeys;
      if (realUrl == null) delete process.env.UPSTASH_REDIS_REST_URL;
      else process.env.UPSTASH_REDIS_REST_URL = realUrl;
      if (realToken == null) delete process.env.UPSTASH_REDIS_REST_TOKEN;
      else process.env.UPSTASH_REDIS_REST_TOKEN = realToken;
    }
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  GOOGLE_BACKOFF_S,
  GOOGLE_INTERVAL_S,
  googleBackoffGate,
  googleDecision,
  mergeRecord,
  observeDigest,
  parseFeedItems,
  foldRecords,
  lookupDays,
  placeRecord,
  recordField,
  referenceFeeds,
  rotateFeeds,
} from '../scripts/lib/alert-reference-capture.mjs';
import { MAX_GOOGLE_GAP_MS } from '../scripts/lib/alert-preclassifier-summary.mts';

const NOW = Date.parse('2026-11-28T12:00:00Z');
const at = (hhmm) => Date.parse(`2026-11-28T${hhmm}:00Z`);

describe('referenceFeeds', () => {
  const catalog = {
    feeds: [
      { name: 'Reuters World', url: 'https://r/world', placements: [{ edition: 'full', category: 'politics', serverOrder: 0 }] },
      { name: 'Le Monde', url: 'https://lm', lang: 'fr', placements: [{ edition: 'intel', category: 'intel', serverOrder: 3 }] },
      { name: 'Small Blog', url: 'https://blog', placements: [{ edition: 'full', category: 'politics', serverOrder: 9 }] },
      { name: 'Browser Only', url: 'https://browser', placements: [{ edition: 'full', category: 'politics', browserOrder: 2 }] },
      { name: 'CNBC', url: 'https://cnbc', placements: [{ edition: 'finance', category: 'markets', serverOrder: 1 }] },
      { name: 'CNBC Markets', url: 'https://cnbc', placements: [{ edition: 'commodity', category: 'markets', serverOrder: 1 }] },
    ],
  };
  const tiers = { 'Le Monde': 1, 'Small Blog': 3, 'Browser Only': 1, CNBC: 1, 'CNBC Markets': 2 };

  it('keeps server-placed tier-1 and wire feeds, one per URL, intel stored under full', () => {
    assert.deepEqual(referenceFeeds(catalog, tiers), [
      { name: 'Reuters World', url: 'https://r/world', lang: 'en', editions: ['full'] },
      { name: 'Le Monde', url: 'https://lm', lang: 'fr', editions: ['full'] },
      { name: 'CNBC', url: 'https://cnbc', lang: 'en', editions: ['finance'] },
    ]);
  });
});

describe('parseFeedItems', () => {
  it('reads RSS items in document order with decoded titles', () => {
    const xml = `<rss><channel><title>Feed</title>
      <item><title><![CDATA[Sudan&apos;s capital shelled]]></title><link>https://x/1</link><pubDate>Sat, 28 Nov 2026 10:00:00 GMT</pubDate></item>
      <item><title>Oil &amp; gas talks - Reuters</title><link>https://x/2</link><source url="https://www.reuters.com">Reuters</source></item>
      <item><title></title><link>https://x/untitled</link></item>
      <item><title>Too far ahead</title><link>javascript:alert(1)</link><pubDate>Sat, 28 Nov 2026 14:00:00 GMT</pubDate></item>
    </channel></rss>`;
    assert.deepEqual(parseFeedItems(xml, NOW), [
      { title: "Sudan's capital shelled", link: 'https://x/1', originPublisher: '', publishedAt: at('10:00'), rank: 0 },
      { title: 'Oil & gas talks - Reuters', link: 'https://x/2', originPublisher: 'Reuters', publishedAt: null, rank: 1 },
      { title: 'Too far ahead', link: '', originPublisher: '', publishedAt: null, rank: 2 },
    ]);
  });

  it('keeps block boundaries when a title lowercases to a longer string', () => {
    const xml = `<rss><item><title>İstanbul İzmir İzmit</title><link>https://x/tr</link></item><item><title>Next</title><link>https://x/n</link></item></rss>`;
    assert.deepEqual(parseFeedItems(xml, NOW).map((i) => [i.title, i.link]), [['İstanbul İzmir İzmit', 'https://x/tr'], ['Next', 'https://x/n']]);
  });

  it('reads Atom entries and their href links', () => {
    const xml = `<feed><title>F</title>
      <entry><title type="html">First</title><link rel="alternate" href="https://a/1"/><updated>2026-11-28T09:00:00Z</updated><published>2026-11-28T08:00:00Z</published></entry>
      <entry><title>Second</title><link href="https://a/2"/></entry>
    </feed>`;
    assert.deepEqual(parseFeedItems(xml, NOW), [
      { title: 'First', link: 'https://a/1', originPublisher: '', publishedAt: at('08:00'), rank: 0 },
      { title: 'Second', link: 'https://a/2', originPublisher: '', publishedAt: null, rank: 1 },
    ]);
  });

  it('reads hostile unterminated title markup in linear time', () => {
    // A run of unterminated openers made the old tag regex backtrack quadratically.
    const xml = `<rss><channel><item><title>Real headline</title><link>https://example.com/a</link></item><item>${'<title '.repeat(200_000)}</item></channel></rss>`;
    const started = performance.now();
    const items = parseFeedItems(xml, NOW);
    assert.ok(performance.now() - started < 2000, `took ${Math.round(performance.now() - started)} ms`);
    assert.deepEqual(items.map((i) => i.title), ['Real headline']);
  });

  it('reads news sitemaps', () => {
    const xml = `<urlset><url><loc>https://s/1</loc><news:news><news:publication_date>2026-11-28T07:00:00Z</news:publication_date><news:title>Sitemap story</news:title></news:news></url></urlset>`;
    assert.deepEqual(parseFeedItems(xml, NOW), [{ title: 'Sitemap story', link: 'https://s/1', originPublisher: '', publishedAt: at('07:00'), rank: 0 }]);
  });
});

describe('observeDigest', () => {
  const item = { title: 'Tanker hit by mine in Strait of Hormuz - Reuters', link: 'https://r/tanker', publishedAt: at('09:00'), firstSeenAt: at('09:20') };
  const row = (title, link = `https://r/${title}`) => ({ title, link });
  const entry = (over = {}) => ({
    items: [row('a'), row('b'), row('c'), row('d'), row('e')],
    parsedTotal: 5, droppedUndated: 0, droppedFeedCap: 40,
    attempt: { source: 'direct', failure: null, negativeCache: false },
    fetchedAt: at('10:00'), parsedAt: at('10:00'),
    ...over,
  });
  const observe = (slots) => observeDigest(item, slots, NOW);

  it('kept: in the entry items, by link or by normalized title', () => {
    assert.deepEqual(observe({ full: { entry: entry({ items: [row('a'), row('x', 'https://r/tanker')] }) } }), { state: 'kept', rank: 1, observedAt: NOW });
    assert.equal(observe({ full: { entry: entry({ items: [row('Tanker hit by mine in Strait of Hormuz!', '')] }) } }).state, 'kept');
  });

  it('beyondCap: in the same parse\'s country rows, ranked after the cap', () => {
    const country = { parsedAt: at('10:00'), items: [row('f'), row('g'), { title: item.title, link: item.link }] };
    assert.deepEqual(observe({ full: { entry: entry(), country } }), { state: 'beyondCap', rank: 7, observedAt: NOW });
  });

  it('country rows from another parse do not count', () => {
    const country = { parsedAt: at('09:00'), items: [{ title: item.title, link: item.link }] };
    assert.deepEqual(observe({ full: { entry: entry(), country } }), { state: 'beyondCapInferred', rank: null, observedAt: NOW });
  });

  it('notListed: parsed after it appeared, with no cap drop to blame', () => {
    assert.equal(observe({ tech: { entry: entry({ droppedFeedCap: 0 }) } }).state, 'notListed');
    assert.equal(observe({ full: { entry: entry(), country: { parsedAt: at('10:00'), items: [] } } }).state, 'notListed');
  });

  it('a parse with more rows than the country rows hold cannot rule out the cap', () => {
    const country = { parsedAt: at('10:00'), items: [] };
    assert.equal(observe({ full: { entry: entry({ droppedFeedCap: 95 }), country } }).state, 'notListed');
    assert.equal(observe({ full: { entry: entry({ droppedFeedCap: 96 }), country } }).state, 'beyondCapInferred');
  });

  it('fetchFailed: no entry, an empty parse, or a failed attempt', () => {
    assert.equal(observe({ full: { entry: null } }).state, 'fetchFailed');
    assert.equal(observe({}).state, 'fetchFailed');
    assert.equal(observe({ full: { entry: entry({ items: [], parsedTotal: 0 }) } }).state, 'fetchFailed');
    assert.equal(observe({ full: { entry: entry({ attempt: { source: 'direct', failure: 'per-feed-timeout', negativeCache: false } }) } }).state, 'fetchFailed');
  });

  it('notParsedSince: a 304 renewed fetchedAt but the last full parse predates the item', () => {
    assert.equal(observe({ full: { entry: entry({ fetchedAt: at('10:00'), parsedAt: at('08:30') }) } }).state, 'notParsedSince');
    const undated = { ...item, publishedAt: null };
    assert.equal(observeDigest(undated, { full: { entry: entry({ parsedAt: at('09:10') }) } }, NOW).state, 'notParsedSince');
  });

  it('a kept row wins even when the latest attempt failed (stale entry still served)', () => {
    const failedButKept = entry({ items: [row('x', item.link)], attempt: { source: 'cache', failure: 'direct-error', negativeCache: false } });
    assert.equal(observe({ full: { entry: failedButKept } }).state, 'kept');
  });

  it('takes the best state over the feed\'s editions', () => {
    const slots = { finance: { entry: null }, full: { entry: entry({ items: [row('x', item.link)] }) }, tech: { entry: entry({ droppedFeedCap: 0 }) } };
    assert.deepEqual(observe(slots), { state: 'kept', rank: 0, observedAt: NOW });
  });
});

describe('mergeRecord', () => {
  const obs = (seenAt, state, rank, digestRank = null, over = {}) => ({
    feed: 'Reuters World', url: 'https://r/world', lang: 'en', editions: ['full'],
    title: 'T', link: 'https://r/t', originPublisher: '', publishedAt: at('09:00'),
    seenAt, rank, digest: { state, rank: digestRank, observedAt: seenAt },
    ...over,
  });

  it('unions editions across captures, sorted', () => {
    let record = mergeRecord(null, obs(at('09:20'), 'kept', 1, 1, { editions: ['tech'] }));
    record = mergeRecord(record, obs(at('09:40'), 'kept', 1, 1, { editions: ['full', 'tech'] }));
    assert.deepEqual(record.editions, ['full', 'tech']);
  });

  it('backfills a publication date and origin publisher a first capture lacked, and keeps the first ones after', () => {
    // parseFeedItems gives '' for an item with no <source>.
    let record = mergeRecord(null, obs(at('09:20'), 'kept', 1, 1, { publishedAt: null, originPublisher: '' }));
    record = mergeRecord(record, obs(at('09:40'), 'kept', 1, 1, { publishedAt: at('09:00'), originPublisher: 'Reuters' }));
    assert.equal(record.publishedAt, at('09:00'));
    assert.equal(record.originPublisher, 'Reuters');
    record = mergeRecord(record, obs(at('10:00'), 'kept', 1, 1, { publishedAt: at('09:30'), originPublisher: 'AP' }));
    assert.equal(record.publishedAt, at('09:00'));
    assert.equal(record.originPublisher, 'Reuters');
    record = mergeRecord(record, obs(at('10:20'), 'kept', 1, 1, { originPublisher: '' }));
    assert.equal(record.originPublisher, 'Reuters');
  });

  it('a stored record with an unknown digest state yields to any known state', () => {
    const stored = { ...mergeRecord(null, obs(at('09:20'), 'kept', 1, 1)), digest: { state: 'retiredState', rank: null, observedAt: at('09:20') } };
    assert.equal(mergeRecord(stored, obs(at('09:40'), 'notParsedSince', 1)).digest.state, 'notParsedSince');
  });

  it('is idempotent', () => {
    const once = mergeRecord(null, obs(at('09:20'), 'notParsedSince', 3));
    assert.deepEqual(mergeRecord(once, obs(at('09:20'), 'notParsedSince', 3)), once);
    const twice = mergeRecord(once, obs(at('09:40'), 'beyondCap', 7, 9));
    assert.deepEqual(mergeRecord(twice, obs(at('09:40'), 'beyondCap', 7, 9)), twice);
  });

  it('keeps the best digest state and the widest seen window', () => {
    let record = mergeRecord(null, obs(at('09:20'), 'notParsedSince', 3));
    record = mergeRecord(record, obs(at('09:40'), 'kept', 1, 2));
    record = mergeRecord(record, obs(at('10:00'), 'beyondCap', 8, 6));
    assert.deepEqual(record.digest, { state: 'kept', rank: 2, observedAt: at('09:40') });
    assert.equal(record.firstSeenAt, at('09:20'));
    assert.equal(record.lastSeenAt, at('10:00'));
    assert.equal(record.bestRank, 1);
  });

  it('on equal state keeps the better rank, then the earlier observation', () => {
    let record = mergeRecord(null, obs(at('09:20'), 'beyondCap', 9, 9));
    record = mergeRecord(record, obs(at('09:40'), 'beyondCap', 6, 6));
    assert.equal(record.digest.rank, 6);
    record = mergeRecord(record, obs(at('10:00'), 'beyondCap', 6, 6));
    assert.equal(record.digest.observedAt, at('09:40'));
  });
});

describe('record placement', () => {
  it('fields differ by feed, link and wording', () => {
    const base = recordField('https://r/world', 'https://r/t', 'T');
    assert.equal(base.length, 16);
    assert.notEqual(base, recordField('https://r/other', 'https://r/t', 'T'));
    assert.notEqual(base, recordField('https://r/world', 'https://r/t', 'T2'));
  });

  it('looks an item up in every retained day and its publication day', () => {
    const days = lookupDays(null, NOW);
    assert.equal(days.length, 9);
    assert.equal(days[0], '2026-11-20');
    assert.equal(days.at(-1), '2026-11-28');
    assert.deepEqual(lookupDays(Date.parse('2026-11-27T23:59:00Z'), NOW), days);
    assert.equal(lookupDays(Date.parse('2026-11-29T00:30:00Z'), NOW).at(-1), '2026-11-29');
  });

  it('a dated item lives under its publication day and moves there from an undated filing', () => {
    assert.deepEqual(placeRecord(Date.parse('2026-11-27T23:59:00Z'), NOW, []), { day: '2026-11-27', moveFrom: [] });
    assert.deepEqual(placeRecord(Date.parse('2026-11-27T23:59:00Z'), NOW, ['2026-11-28']), { day: '2026-11-27', moveFrom: ['2026-11-28'] });
    assert.deepEqual(placeRecord(Date.parse('2026-11-27T23:59:00Z'), NOW, ['2026-11-27', '2026-11-28']), { day: '2026-11-27', moveFrom: ['2026-11-28'] });
  });

  it('an undated item stays under the earliest day holding it, else the capture day', () => {
    assert.deepEqual(placeRecord(null, NOW, []), { day: '2026-11-28', moveFrom: [] });
    assert.deepEqual(placeRecord(null, NOW, ['2026-11-26', '2026-11-25']), { day: '2026-11-25', moveFrom: ['2026-11-26'] });
  });

  it('folding stored copies keeps the widest seen window, the best state and a backfilled date', () => {
    const undated = { feed: 'F', url: 'u', lang: 'en', editions: ['full'], title: 'T', link: 'l', originPublisher: '', publishedAt: null, firstSeenAt: 100, lastSeenAt: 200, bestRank: 4, digest: { state: 'notListed', rank: null, observedAt: 100 } };
    const dated = { ...undated, editions: ['intel'], publishedAt: 50, firstSeenAt: 300, lastSeenAt: 400, bestRank: 2, digest: { state: 'kept', rank: 1, observedAt: 300 } };
    const folded = foldRecords([undated, dated]);
    assert.equal(folded.firstSeenAt, 100);
    assert.equal(folded.lastSeenAt, 400);
    assert.equal(folded.bestRank, 2);
    assert.equal(folded.publishedAt, 50);
    assert.deepEqual(folded.editions, ['full', 'intel']);
    assert.equal(folded.digest.state, 'kept');
    assert.equal(foldRecords([]), null);
  });
});

describe('Google schedule', () => {
  it('a run with no live gate fetches and claims the next 30 minutes', () => {
    assert.deepEqual(googleDecision(null, NOW), { fetch: true, skip: null, claim: { reason: 'schedule', until: NOW + GOOGLE_INTERVAL_S * 1000 } });
    assert.equal(googleDecision({ reason: 'schedule', until: NOW }, NOW).fetch, true);
  });

  it('a live gate skips the searches and says why', () => {
    assert.deepEqual(googleDecision({ reason: 'schedule', until: NOW + 1 }, NOW), { fetch: false, skip: 'schedule' });
    assert.equal(GOOGLE_BACKOFF_S, 5 * 60);
    assert.deepEqual(googleDecision(googleBackoffGate(NOW), NOW + 4 * 60_000), { fetch: false, skip: 'backoff' });
    assert.equal(googleDecision(googleBackoffGate(NOW), NOW + GOOGLE_BACKOFF_S * 1000).fetch, true);
  });

  // #12383: the scheduled run starts logged on 2026-12-12. The first Google
  // attempt after the 07:32 capture was throttled (at 08:35, 53/135 searches
  // answered), and under a 55-minute claim and a 15-minute backoff (set when the
  // batch finished, about 3 minutes in) the next full capture came at 09:17: a
  // 105-minute gap. That failed the day against the 90-minute limit. The replay
  // throttles whichever attempt comes first after 07:32, so it exercises the
  // retry under any claim interval.
  it('one throttled batch is retried in time to keep the Google gap under MAX_GOOGLE_GAP_MS (#12383)', () => {
    const at = (hhmmss) => Date.parse(`2026-12-12T${hhmmss}Z`);
    const runs = ['07:32:57', '07:51:24', '08:21:25', '08:35:28', '08:51:08', '09:17:40'].map(at);
    const BATCH_MS = 3 * 60_000;
    let gate = null;
    let lastCapture = null;
    let largestGap = 0;
    let throttles = 0;
    let retriedAfterThrottle = false;
    for (const ts of runs) {
      const decision = googleDecision(gate, ts);
      if (!decision.fetch) continue;
      if (lastCapture !== null && throttles === 0) {
        throttles += 1;
        gate = googleBackoffGate(ts + BATCH_MS);
        continue;
      }
      if (throttles === 1 && !retriedAfterThrottle) retriedAfterThrottle = true;
      if (lastCapture !== null) largestGap = Math.max(largestGap, ts - lastCapture);
      lastCapture = ts;
      gate = decision.claim;
    }
    assert.equal(throttles, 1);
    assert.equal(retriedAfterThrottle, true);
    assert.ok(
      largestGap <= MAX_GOOGLE_GAP_MS,
      `largest Google gap ${largestGap / 60_000} min exceeds ${MAX_GOOGLE_GAP_MS / 60_000} min`,
    );
  });

  // Scheduled runs (:07/:27/:47) start up to about 30 minutes apart once GitHub
  // delays them. A success, a throttled next attempt and one retry must still
  // fit inside the limit, and a backoff set at the end of a batch must expire
  // before the next scheduled run (observed as close as 14 minutes after it).
  it('the claim interval and backoff leave room for one retry inside MAX_GOOGLE_GAP_MS (#12383)', () => {
    const MAX_RUN_SPACING_MS = 30 * 60_000;
    const MIN_RUN_SPACING_MS = 14 * 60_000;
    const MAX_BATCH_MS = 5 * 60_000;
    assert.ok(GOOGLE_INTERVAL_S * 1000 + 2 * MAX_RUN_SPACING_MS <= MAX_GOOGLE_GAP_MS);
    assert.ok(MAX_BATCH_MS + GOOGLE_BACKOFF_S * 1000 <= MIN_RUN_SPACING_MS);
  });

  it('rotates feeds modulo length so omitted tail searches run first next batch (#11492)', () => {
    assert.deepEqual(rotateFeeds([], 3), []);
    assert.deepEqual(rotateFeeds(['a', 'b', 'c', 'd'], 0), ['a', 'b', 'c', 'd']);
    assert.deepEqual(rotateFeeds(['a', 'b', 'c', 'd'], 2), ['c', 'd', 'a', 'b']);
    assert.deepEqual(rotateFeeds(['a', 'b', 'c', 'd'], 6), ['c', 'd', 'a', 'b']);
    assert.deepEqual(rotateFeeds(['a', 'b', 'c', 'd'], -1), ['d', 'a', 'b', 'c']);
  });
});

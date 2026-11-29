import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  COUNTRY_BUCKETS, DIGEST_KEPT_ROWS, MAX_DIRECT_ITEMS, auditLosses, boundDirectItems, candidateDays, captureWrites, countryBucket, nextCountryBucket,
  formatLossAudit, isDirectFetchDue, lateEvidence, latePending, mergeObservation, observeTick, pendingChanges,
  parseFeedItems, recordChanged, rowFinder, storedFeedCopy, withLabels,
} from '../scripts/lib/alert-loss-audit.mjs';

const at = (hhmm, day = '2026-11-29') => Date.parse(`${day}T${hhmm}:00Z`);
const DAY_START = at('00:00');
const DAY_END = DAY_START + 24 * 60 * 60 * 1000;
const FEED_URL = 'https://feeds.example.com/world.xml';

describe('feed parser', () => {
  it('reads RSS titles through CDATA and entities, with null for missing or unparseable dates', () => {
    const xml = `<?xml version="1.0"?><rss><channel><title>Example World</title>
      <item><title><![CDATA[Strikes hit Kyiv   and
        Odesa overnight]]></title><link>https://example.com/a?x=1&amp;y=2</link><pubDate>Sun, 29 Nov 2026 08:00:00 GMT</pubDate></item>
      <item><title>Fed holds rates &quot;steady&quot; &#8211; minutes &amp; more</title><link>https://example.com/b</link><pubDate>sometime soon</pubDate></item>
      <item><title>Ceasefire talks resume</title><link>https://example.com/c</link></item>
    </channel></rss>`;
    assert.deepEqual(parseFeedItems(xml), [
      { title: 'Strikes hit Kyiv and Odesa overnight', link: 'https://example.com/a?x=1&y=2', publishedAt: at('08:00') },
      { title: 'Fed holds rates "steady" – minutes & more', link: 'https://example.com/b', publishedAt: null },
      { title: 'Ceasefire talks resume', link: 'https://example.com/c', publishedAt: null },
    ]);
  });

  it('takes an Atom entry link from its alternate href and its date from updated', () => {
    const xml = `<feed xmlns="http://www.w3.org/2005/Atom"><title>Agency</title><link href="https://example.com/"/>
      <entry><title type="html">Quake &amp; tsunami warning</title><link rel="self" href="https://example.com/self"/>
        <link rel="alternate" href="https://example.com/quake?a=1&amp;b=2"/><updated>2026-11-29T07:30:00Z</updated></entry>
    </feed>`;
    assert.deepEqual(parseFeedItems(xml), [{ title: 'Quake & tsunami warning', link: 'https://example.com/quake?a=1&b=2', publishedAt: at('07:30') }]);
  });
});

const row = (title, publishedAt = at('09:00')) => ({ title, link: `https://example.com/${encodeURIComponent(title)}`, publishedAt });

function tick({ now = at('10:00'), direct = [], kept = [], pastCap = [], pool = [], served = [], stored = true } = {}) {
  const parsedAt = now - 60_000;
  const copy = stored ? storedFeedCopy({ items: kept, parsedAt, attempt: { source: 'direct', failure: null }, droppedUndated: 0 }, { parsedAt, items: pastCap }) : null;
  return observeTick({
    now,
    feeds: [{ name: 'Example World', url: FEED_URL, lang: 'en', direct, stored: copy }],
    poolRows: pool,
    servedRows: served,
  });
}
const byTitle = (observations) => new Map(observations.map((o) => [o.title, o]));

describe('stage of an item at one tick', () => {
  it('places each item at the furthest stage it reached, with its rank in the digest rows', () => {
    const observed = byTitle(tick({
      direct: [row('Kept headline'), row('Only in the feed')],
      kept: [row('Kept headline'), row('Labelled headline'), row('Skipped headline')],
      pastCap: [row('Past cap zero'), row('Pooled headline'), row('Past cap two')],
      pool: [{ title: 'Pooled headline' }],
    }));
    const labelled = withLabels(observed.get('Labelled headline'), [JSON.stringify({ level: 'high', category: 'conflict' }), null]);
    const skipped = withLabels(observed.get('Skipped headline'), [JSON.stringify({ level: '_skip' }), null]);

    assert.deepEqual([observed.get('Kept headline').stage, observed.get('Kept headline').rank], ['kept', 0]);
    assert.deepEqual([observed.get('Past cap two').stage, observed.get('Past cap two').rank], ['pastCap', 7]);
    assert.deepEqual([observed.get('Only in the feed').stage, observed.get('Only in the feed').rank], ['absent', null]);
    assert.equal(observed.get('Pooled headline').stage, 'pooled');
    assert.deepEqual([labelled.stage, labelled.label], ['labelled', 'high']);
    assert.deepEqual([skipped.stage, skipped.label, skipped.skipped], ['kept', null, true]);
  });

  it('ignores past-cap rows from a different parse than the kept rows', () => {
    const copy = storedFeedCopy({ items: [row('Kept')], parsedAt: 1000, attempt: { failure: null } }, { parsedAt: 999, items: [row('Stale pool row')] });
    assert.deepEqual(copy.pastCap, []);
  });

  it('keeps items published in the last 48 hours, up to an hour ahead, or undated', () => {
    const now = at('10:00');
    const kept = tick({
      now,
      direct: [
        row('Forty seven hours old', now - 47 * 3_600_000),
        row('Forty nine hours old', now - 49 * 3_600_000),
        row('Half an hour ahead', now + 30 * 60_000),
        row('Two hours ahead', now + 2 * 3_600_000),
        row('Undated', null),
      ],
    }).map((o) => o.title);
    assert.deepEqual(kept, ['Forty seven hours old', 'Half an hour ahead', 'Undated']);
  });

  it('files a dated item under its publish day and an undated one under any retained day', () => {
    const now = at('10:00');
    // A dated item checks its publish day first, then every retained day: an item dated days ahead
    // stays undated until its date arrives, so its record may sit under the day it was first seen.
    const dated = candidateDays({ publishedAt: at('23:30', '2026-11-27') }, now);
    assert.deepEqual([dated[0], dated.length], ['2026-11-27', 9]);
    assert.ok(dated.includes('2026-11-21'), 'a record first filed undated six days earlier is still found');
    const days = candidateDays({ publishedAt: null }, now);
    assert.equal(days.length, 9);
    assert.deepEqual([days[0], days.at(-1)], ['2026-11-21', '2026-11-29']);
  });
});

describe('merging observations', () => {
  const title = 'Missile strike on port';
  const first = byTitle(tick({ now: at('10:00'), kept: [row('a'), row('b'), row('c'), row(title)] })).get(title);
  const later = byTitle(tick({ now: at('10:10'), kept: [row('v'), row('w'), row('x'), row('y'), row('z')], pastCap: [row('p'), row('q'), row(title)] })).get(title);

  it('never lowers the stage or raises the best rank, and keeps a label once set', () => {
    const labelled = withLabels(first, [JSON.stringify({ level: 'critical' }), null]);
    const merged = mergeObservation(mergeObservation(null, labelled), later);
    assert.equal(later.stage, 'pastCap');
    assert.deepEqual([merged.stage, merged.bestRank, merged.label, merged.sightings], ['labelled', 3, 'critical', 2]);
    assert.deepEqual([merged.firstSeenAt, merged.lastSeenAt], [at('10:00'), at('10:10')]);
  });

  it('converges when the same tick is merged twice', () => {
    const once = mergeObservation(null, first);
    const twice = mergeObservation(once, first);
    assert.equal(recordChanged(once, twice), false);
    assert.deepEqual({ ...twice, sightings: 1 }, once);
  });

  it('counts a digest parse as evidence only when it ran after the item was first seen', () => {
    const [direct] = tick({ now: at('10:00'), direct: [row('Only in the feed')] });
    const record = mergeObservation(null, direct);
    assert.deepEqual([record.digestHealthy, record.digestFailure], [false, 'no parse after the item appeared']);
    const [reparsed] = tick({ now: at('10:10'), direct: [row('Only in the feed')] });
    assert.equal(mergeObservation(record, reparsed).digestHealthy, true);
  });

  it('takes no digest evidence from a tick that read no stored copy at all', () => {
    const [hole] = tick({ stored: false, direct: [row('Only in the feed')] });
    const record = mergeObservation(null, hole);
    assert.deepEqual([record.digestHealthy, record.digestFailure], [false, null]);
  });
});

describe('capture writes', () => {
  it('chunks each day hash at 300 fields and gives every key a 9-day TTL', () => {
    const record = (id, day) => ({ day, record: { id } });
    const records = [...Array.from({ length: 650 }, (_, i) => record(`a${i}`, '2026-11-29')), record('b0', '2026-11-28')];
    const ts = at('10:00');
    const { evidence, marker } = captureWrites({ records, tick: { ts, feeds: 152 } });
    const commands = [...evidence, ...marker];
    // The tick marker is its own pipeline, sent after the evidence.
    assert.ok(marker.every(([, key]) => key === 'alerts:loss-capture:v1:ticks'));
    assert.ok(evidence.every(([, key]) => key !== 'alerts:loss-capture:v1:ticks'));
    const hsets = commands.filter(([verb]) => verb === 'HSET');
    assert.deepEqual(hsets.map((c) => [c[1], (c.length - 2) / 2]), [
      ['alerts:loss-capture:v1:items:2026-11-29', 300],
      ['alerts:loss-capture:v1:items:2026-11-29', 300],
      ['alerts:loss-capture:v1:items:2026-11-29', 50],
      ['alerts:loss-capture:v1:items:2026-11-28', 1],
    ]);
    assert.deepEqual(commands.filter(([verb]) => verb === 'EXPIRE').map((c) => [c[1], c[2]]), [
      ['alerts:loss-capture:v1:items:2026-11-29', '777600'],
      ['alerts:loss-capture:v1:items:2026-11-28', '777600'],
      ['alerts:loss-capture:v1:pending', '777600'],
      ['alerts:loss-capture:v1:ticks', '777600'],
    ]);
    assert.deepEqual(commands.find(([verb]) => verb === 'ZREMRANGEBYSCORE'), ['ZREMRANGEBYSCORE', 'alerts:loss-capture:v1:ticks', '-inf', `(${ts - 9 * 86_400_000}`]);
    assert.ok(commands.every((c) => c[1].startsWith('alerts:loss-capture:v1:')));
  });
});

const record = (title, overrides = {}) => ({
  id: title, feed: 'Example World', feedUrl: FEED_URL, lang: 'en', title, link: '', publishedAt: at('10:00'),
  firstSeenAt: at('10:05'), lastSeenAt: at('12:00'), sightings: 10, stage: 'absent', bestRank: null, label: null,
  skipped: false, digestHealthy: true, digestFailure: null, droppedUndated: 0, ...overrides,
});
const fullDayTicks = (skip = () => false) => Array.from({ length: 144 }, (_, i) => DAY_START + 5 * 60_000 + i * 10 * 60_000)
  .filter((ts) => !skip(ts))
  .map((ts) => ({ ts, feeds: 152, storedMissing: 0, fetchFailed: [], countryBucket: Math.floor((ts - DAY_START) / 600_000) % 6 }));
const isCritical = (title) => /earthquake|missile/i.test(title);
const audit = ({ items, ticks = fullDayTicks(), scoreRows = [] }) => auditLosses({ from: DAY_START, to: DAY_END, items, ticks, scoreRows, scoreLogChecked: true, isCritical });

describe('daily loss audit', () => {
  it('counts a story as seen when one of its copies was labelled', () => {
    const result = audit({ items: [
      record('Magnitude 7.4 earthquake strikes off northern Japan', { stage: 'pastCap', bestRank: 9 }),
      record('Magnitude 7.4 earthquake strikes off northern Japan - Reuters', { feed: 'Reuters World', stage: 'labelled', label: 'critical' }),
    ] });
    assert.deepEqual([result.referenceStories, result.lost.length], [1, 0]);
  });

  it('counts a story as seen when a reworded copy reached the score log', () => {
    const items = [record('Magnitude 7.4 earthquake strikes off northern Japan coast')];
    const scoreRows = [{ ts: at('10:20'), eventType: 'rss_alert', title: 'Strong 7.4 magnitude earthquake strikes northern Japan', source: 'NHK' }];
    assert.equal(audit({ items, scoreRows }).lost.length, 0);
    assert.equal(audit({ items, scoreRows: [{ ...scoreRows[0], ts: at('12:00', '2026-11-30') }] }).lost.length, 1);
  });

  it('names the per-feed cap and how far it would have to rise for a critical story kept past it', () => {
    const result = audit({ items: [
      record('Missile strike hits Odesa port overnight', { stage: 'pastCap', bestRank: 9 }),
      record('Missile strike hits Odesa port', { feed: 'BBC World', stage: 'pastCap', bestRank: 7 }),
    ] });
    assert.equal(result.critical.length, 1);
    assert.equal(result.critical[0].gate, 'per-feed cap (best rank 7)');
    assert.ok(formatLossAudit(result).includes('  per-feed cap: ITEMS_PER_FEED would need to be at least 8 to keep these (a lower bound)'));
  });

  it('reports an item the stored copy never had, from a feed the digest could not parse, as a fetch failure', () => {
    const result = audit({ items: [record('Earthquake shakes Lima', { digestHealthy: false, digestFailure: 'direct-error' })] });
    assert.equal(result.critical[0].gate, 'feed fetch failure (digest: direct-error)');
  });

  it('never counts a non-English item as a reference story or a loss', () => {
    const result = audit({ items: [record('Erdbeben erschüttert Japan', { lang: 'de', feed: 'Tagesschau' })] });
    assert.deepEqual([result.referenceStories, result.lost.length, result.otherLanguageStories], [0, 0, 1]);
  });

  it('never hides a lost story behind a labelled one it only reaches through a third headline', () => {
    const result = audit({ items: [
      record('Earthquake drill held in Tokyo schools on Friday', { stage: 'labelled', label: 'low' }),
      record('Earthquake drill held in Osaka schools after Tokyo drill', { stage: 'pastCap', bestRank: 8 }),
      record('Earthquake strikes Osaka schools, killing dozens after drill', { stage: 'pastCap', bestRank: 9 }),
    ] });
    assert.deepEqual(result.lost.map((s) => s.title).sort(), [
      'Earthquake strikes Osaka schools, killing dozens after drill',
    ]);
  });

  it('counts a lost story once when a seen copy is what linked its unseen copies', () => {
    const result = audit({ items: [
      record('Earthquake drill held in Tokyo schools on Friday', { stage: 'labelled', label: 'low' }),
      record('Earthquake drill held in Osaka schools after Tokyo drill', { stage: 'pastCap', bestRank: 8 }),
      record('Earthquake strikes Osaka schools, killing dozens after drill', { stage: 'pastCap', bestRank: 9 }),
      record('Tokyo drill held as Osaka quake warning issued', { stage: 'pastCap', bestRank: 7 }),
    ] });
    assert.deepEqual([result.referenceStories, result.lost.length], [1, 1]);
    assert.equal(result.lost[0].title, 'Earthquake strikes Osaka schools, killing dozens after drill');
  });

  it('keeps two unrelated headlines that share one word apart', () => {
    const result = audit({ items: [record('Floods kill dozens across southern Brazil'), record('Brazil central bank raises interest rates again')] });
    assert.equal(result.lost.length, 2);
  });

  it('prints a clean zero only for a day the capture observed end to end', () => {
    const items = [record('Earthquake drill held in Tokyo', { stage: 'labelled', label: 'low' })];
    assert.ok(formatLossAudit(audit({ items }))[0].endsWith('COMPLETE'));
    assert.ok(formatLossAudit(audit({ items })).includes('  0 critical stories lost before the classifier'));

    const gapped = formatLossAudit(audit({ items, ticks: fullDayTicks((ts) => ts > at('12:00') && ts < at('13:20')) }));
    assert.match(gapped[0], /largest gap 90 min, 0 evidence holes, INCOMPLETE$/);
    assert.ok(!gapped.some((line) => line.includes('0 critical stories lost before the classifier')));
  });

  it('marks a day INCOMPLETE when a tick read no stored copy for any feed', () => {
    const ticks = fullDayTicks().map((t, i) => (i === 40 ? { ...t, storedMissing: t.feeds } : t));
    const result = audit({ items: [], ticks });
    assert.deepEqual([result.coverage.holes, result.coverage.complete], [1, false]);
  });

  it('marks a day INCOMPLETE when the capture missed its start or never ran', () => {
    const items = [record('Earthquake drill held in Tokyo', { stage: 'labelled', label: 'low' })];
    const late = formatLossAudit(audit({ items, ticks: fullDayTicks((ts) => ts < at('02:00')) }));
    assert.match(late[0], /largest gap 125 min, 0 evidence holes, INCOMPLETE$/);
    assert.ok(!late.includes('  0 critical stories lost before the classifier'));

    const none = audit({ items: [], ticks: [] });
    assert.deepEqual([none.coverage.ticks, none.coverage.complete], [0, false]);
    assert.ok(!formatLossAudit(none).includes('  0 critical stories lost before the classifier'));
  });

  it('marks a day INCOMPLETE when a tick read no alert pool or served digest', () => {
    for (const field of ['poolItems', 'servedItems']) {
      const ticks = fullDayTicks().map((t, i) => (i === 40 ? { ...t, [field]: null } : { ...t, poolItems: 300, servedItems: 300 }));
      assert.deepEqual([audit({ items: [], ticks }).coverage.holes, audit({ items: [], ticks }).coverage.complete], [1, false], field);
    }
  });

  it('marks a day INCOMPLETE when a feed\'s direct read failed or came back empty on most of its ticks', () => {
    const items = [record('Earthquake drill held in Tokyo', { stage: 'labelled', label: 'low' })];
    for (const field of ['fetchFailed', 'fetchEmpty']) {
      const ticks = fullDayTicks().map((t, i) => (i % 3 === 0 ? t : { ...t, [field]: ['Example World'] }));
      const result = audit({ items, ticks });
      assert.deepEqual([result.coverage.unreadFeeds, result.coverage.complete], [['Example World'], false], field);
      assert.ok(!formatLossAudit(result).includes('  0 critical stories lost before the classifier'), field);
    }
    const rare = fullDayTicks().map((t, i) => (i % 3 === 0 ? { ...t, fetchFailed: ['Example World'] } : t));
    assert.deepEqual([audit({ items, ticks: rare }).coverage.unreadFeeds, audit({ items, ticks: rare }).coverage.complete], [[], true]);
  });

  it('counts an hourly country feed\'s misses against the ticks that read the country searches', () => {
    const ticks = fullDayTicks().map((t) => (t.countryBucket === countryBucket('AP — Japan') ? { ...t, fetchFailed: ['AP — Japan'] } : t));
    assert.deepEqual(audit({ items: [], ticks }).coverage.unreadFeeds, ['AP — Japan']);
  });

  it('marks a day INCOMPLETE when the hourly country searches went unread for over two hours', () => {
    const ticks = fullDayTicks().map((t) => (t.ts > at('09:00') && t.ts < at('12:00') ? { ...t, countryBucket: undefined } : t));
    const result = audit({ items: [], ticks });
    assert.deepEqual([result.coverage.largestCountryGapMs, result.coverage.complete], [4 * 60 * 60_000, false]);
    const none = audit({ items: [], ticks: fullDayTicks().map((t) => ({ ...t, countryBucket: undefined })) });
    assert.equal(none.coverage.complete, false);
  });

  it('counts a feed whose direct read was cut short on most ticks as unread', () => {
    const ticks = fullDayTicks().map((t) => ({ ...t, fetchTruncated: ['Example World'] }));
    assert.deepEqual(audit({ items: [], ticks }).coverage.unreadFeeds, ['Example World']);
  });

  it('names the parse gate from the item\'s own date, not the feed\'s undated count', () => {
    const undated = audit({ items: [record('Earthquake hits Lima undated', { publishedAt: null, droppedUndated: 0 })] });
    assert.equal(undated.critical[0].kind, 'undatedDrop');
    const dated = audit({ items: [record('Earthquake hits Chile dated', { droppedUndated: 2 })] });
    assert.deepEqual([dated.critical[0].kind, dated.critical[0].gate], ['parseDrop', 'dropped at parse (feed filter)']);
  });

  it('names the gate for each stage a lost story stopped at', () => {
    const gates = {
      served: 'served but never labelled (relay did not classify it)',
      pooled: 'pool entry never labelled',
      kept: 'category cap without pool entry',
    };
    for (const [stage, gate] of Object.entries(gates)) {
      assert.equal(audit({ items: [record(`Missile strike ${stage}`, { stage, bestRank: 2 })] }).critical[0].gate, gate);
    }
    const kept = formatLossAudit(audit({ items: [record('Missile strike kept', { stage: 'kept', bestRank: 2 })] }));
    assert.ok(kept.includes('  category cap without pool entry: 1 critical story was kept by the feed but never entered the alert pool'));
    const parse = formatLossAudit(audit({ items: [record('Earthquake hits Chile dated')] }));
    assert.ok(parse.includes('  no cap change would keep these: they stopped at dropped at parse (feed filter)'));
  });

  it('marks a day INCOMPLETE when the capture stopped during the settle window after it', () => {
    const settleTo = DAY_END + 6 * 60 * 60_000;
    const run = (ticks) => auditLosses({ from: DAY_START, to: DAY_END, settleTo, items: [], ticks, scoreRows: [], scoreLogChecked: true, isCritical });
    const stopped = run(fullDayTicks());
    assert.deepEqual([stopped.coverage.settleGapMs, stopped.coverage.complete], [6 * 60 * 60_000, false]);
    assert.ok(formatLossAudit(stopped).includes('Largest gap in the settle window after the day (late labels): 360 min'));
    const settleTicks = Array.from({ length: 36 }, (_, i) => ({ ts: DAY_END + 5 * 60_000 + i * 10 * 60_000, feeds: 152, storedMissing: 0, fetchFailed: [] }));
    assert.equal(run([...fullDayTicks(), ...settleTicks]).coverage.complete, true);
    const holed = run([...fullDayTicks(), ...settleTicks.map((t, i) => (i === 3 ? { ...t, poolItems: null } : t))]);
    assert.deepEqual([holed.coverage.holes, holed.coverage.complete], [1, false]);
  });

  it('counts a feed as unread when its usable reads are further apart than the tick gap, even with few misses', () => {
    // Seven failed reads in a row: 7 of 144 is far under half, but the feed went 80 minutes unread.
    const ticks = fullDayTicks().map((t) => (t.ts > at('12:00') && t.ts < at('13:10') ? { ...t, fetchFailed: ['Example World'] } : t));
    assert.deepEqual(audit({ items: [], ticks }).coverage.unreadFeeds, ['Example World']);
  });

  it('names the gate from the furthest lost copy, critical or not', () => {
    const result = audit({ items: [
      record('Missile strike hits Odesa port overnight', { stage: 'pastCap', bestRank: 9 }),
      record('Strike hits Odesa port overnight', { feed: 'BBC World', stage: 'served', bestRank: 1 }),
    ] });
    assert.equal(result.lost.length, 1);
    assert.deepEqual([result.critical[0].kind, result.critical[0].title], ['served', 'Missile strike hits Odesa port overnight']);
  });

  it('still uses the retained score rows when part of the day is past the score log, and says the check was partial', () => {
    const items = [record('Magnitude 7.4 earthquake strikes off northern Japan coast')];
    const scoreRows = [{ ts: at('10:20'), eventType: 'rss_alert', title: 'Strong 7.4 magnitude earthquake strikes northern Japan', source: 'NHK' }];
    const result = auditLosses({ from: DAY_START, to: DAY_END, items, ticks: fullDayTicks(), scoreRows, scoreLogChecked: false, isCritical });
    assert.equal(result.lost.length, 0);
    assert.ok(formatLossAudit(result).includes("Score-log cross-check partial: part of the day is past the score log's 7-day retention, so a story from that part counts as seen only by a label row"));
  });

  it('counts a story the relay classified without a verdict apart from the losses', () => {
    const result = audit({ items: [record('Missile strike hits Odesa port', { stage: 'served', skipped: true })] });
    assert.deepEqual([result.lost.length, result.classifierSkipped], [0, 1]);
    assert.ok(formatLossAudit(result).includes("Stories the relay's classifier returned no verdict for (not counted as losses): 1"));
  });
});

describe('capture scheduling and bounds', () => {
  it('reads each country search in its bucket, the buckets in turn from the previous tick\'s', () => {
    assert.deepEqual([nextCountryBucket(undefined), nextCountryBucket(2), nextCountryBucket(COUNTRY_BUCKETS - 1)], [0, 3, 0]);
    const b = countryBucket('AP — Japan');
    assert.deepEqual([isDirectFetchDue('AP — Japan', b), isDirectFetchDue('AP — Japan', (b + 1) % COUNTRY_BUCKETS), isDirectFetchDue('Reuters World', (b + 1) % COUNTRY_BUCKETS)], [true, false, true]);
  });

  it('keeps the newest items of an oversized direct read, and calls it cut only when it dropped a counted item', () => {
    const now = at('12:00');
    const hourly = (n, start) => Array.from({ length: n }, (_, i) => ({ title: `t${i}`, publishedAt: start - i * 60 * 60_000 }));
    // An archive: the items past the cap are weeks old.
    const archive = boundDirectItems([...hourly(MAX_DIRECT_ITEMS, now), ...hourly(5, now - 30 * 86_400_000)], now);
    assert.deepEqual([archive.items.length, archive.truncated], [MAX_DIRECT_ITEMS, false]);
    assert.ok(archive.items.every((item) => item.publishedAt > now - 30 * 86_400_000 + 1));
    // A busy feed: items past the cap are minutes old.
    const minutely = Array.from({ length: MAX_DIRECT_ITEMS + 5 }, (_, i) => ({ title: `m${i}`, publishedAt: now - i * 60_000 }));
    assert.equal(boundDirectItems(minutely, now).truncated, true);
    // An undated item past the cap always counts.
    assert.equal(boundDirectItems([...hourly(MAX_DIRECT_ITEMS, now), { title: 'u', publishedAt: null }], now).truncated, true);
    assert.deepEqual(boundDirectItems(minutely.slice(0, 3), now), { items: minutely.slice(0, 3), truncated: false });
  });

  it('clamps an observed title and link to the digest\'s bounds', () => {
    const [obs] = observeTick({ now: at('10:00'), poolRows: [], servedRows: [], feeds: [{
      name: 'Example World', url: FEED_URL, lang: 'en', stored: null,
      direct: [{ title: 'x'.repeat(5000), link: `https://e.com/${'y'.repeat(5000)}`, publishedAt: at('09:00') }],
    }] });
    assert.deepEqual([obs.title.length, obs.link.length], [1000, 2048]);
  });
});

describe('late labels', () => {
  const rec = (id, overrides = {}) => ({ day: '2026-11-29', record: { id, title: `title ${id}`, link: `https://x/${id}`, lang: 'en', firstSeenAt: at('10:00'), stage: 'pooled', label: null, skipped: false, ...overrides } });

  it('keeps pooled and served items with no verdict pending until a label or the wait settles them', () => {
    const now = at('11:00');
    const pending = new Map([
      ['labelled-now', { day: '2026-11-29', title: 'a', firstSeenAt: at('10:00') }],
      ['gone-waiting', { day: '2026-11-29', title: 'b', firstSeenAt: at('10:00') }],
      ['gone-expired', { day: '2026-11-27', title: 'c', firstSeenAt: at('10:00', '2026-11-27') }],
      ['late-label', { day: '2026-11-29', title: 'd', firstSeenAt: at('10:00') }],
    ]);
    const { set, del } = pendingChanges({
      now, pending, resolved: ['late-label'],
      records: [rec('new-pooled'), rec('new-served', { stage: 'served' }), rec('kept', { stage: 'kept' }), rec('past-cap', { stage: 'pastCap' }),
        rec('foreign', { lang: 'fr' }), rec('skipped', { skipped: true }), rec('labelled-now', { stage: 'labelled', label: 'high' })],
    });
    // A kept item is followed too: it can leave the feed before the pool picks it up.
    assert.deepEqual(set.map(([id]) => id), ['new-pooled', 'new-served', 'kept']);
    assert.deepEqual(set[0][1], { day: '2026-11-29', title: 'title new-pooled', link: 'https://x/new-pooled', firstSeenAt: at('10:00') });
    assert.deepEqual(del.sort(), ['gone-expired', 'labelled-now', 'late-label']);
    // An expired entry is read once more, on the tick that removes it.
    assert.deepEqual(latePending({ pending, observedIds: new Set(['labelled-now']) }).map((e) => e.id), ['gone-waiting', 'gone-expired', 'late-label']);
  });

  it('moves a record that left its feed on by the pool, the served digest or a label found later', () => {
    const prev = record('Missile strike hits Odesa port', { stage: 'kept', link: 'https://x/odesa' });
    const none = rowFinder([]);
    const inPool = rowFinder([{ title: 'Missile strike hits Odesa port' }]);
    const inServed = rowFinder([{ title: 'Different headline', link: 'https://x/odesa' }]);
    assert.equal(lateEvidence(prev, { inPool, inServed: none, labelRows: [] }).stage, 'pooled');
    assert.equal(lateEvidence(prev, { inPool: none, inServed, labelRows: [] }).stage, 'served');
    const labelled = lateEvidence(prev, { inPool: none, inServed: none, labelRows: [JSON.stringify({ level: 'critical' })] });
    assert.deepEqual([labelled.stage, labelled.label], ['labelled', 'critical']);
    const unchanged = lateEvidence(prev, { inPool: none, inServed: none, labelRows: [] });
    assert.equal(recordChanged(prev, unchanged), false);
  });

  it('writes the pending set under the capture prefix', () => {
    const { evidence, cleanup } = captureWrites({ records: [], tick: { ts: at('10:00') }, pendingSet: [['x', { day: '2026-11-29' }]], pendingDel: ['y'] });
    assert.deepEqual(evidence.filter(([, key]) => key === 'alerts:loss-capture:v1:pending').map(([verb]) => verb), ['HSET', 'EXPIRE']);
    // Deletions are their own pipeline, sent only after the record writes succeed.
    assert.deepEqual(cleanup, [['HDEL', 'alerts:loss-capture:v1:pending', 'y']]);
  });
});

describe('mirrored digest behaviour', () => {
  it('reads an item\'s date the way the digest does when the capture passes the digest\'s reader', async () => {
    const { feedItemDateMs } = await import('../server/worldmonitor/news/v1/list-feed-digest.ts');
    const rss = (dates) => `<rss><channel><item><title>Quake</title>${dates}</item></channel></rss>`;
    const date = (xml) => parseFeedItems(xml, feedItemDateMs)[0].publishedAt;
    // The digest takes the first non-empty tag, so an unparseable pubDate leaves the item undated.
    // Fixed past dates: the digest drops dates ahead of the clock, so a date near today would make this test depend on when it runs.
    assert.equal(date(rss('<pubDate>yesterday</pubDate><dc:date>2025-11-29T10:00:00Z</dc:date>')), null);
    // RSS items are not dated by <updated>.
    assert.equal(date(rss('<updated>2025-11-29T10:00:00Z</updated>')), null);
    // A named zone the digest normalises still dates the item.
    assert.equal(date(rss('<pubDate>Fri, 28 Nov 2025 10:00:00 CET</pubDate>')), Date.parse('2025-11-28T09:00:00Z'));
    assert.equal(parseFeedItems('<feed><entry><title>Quake</title><updated>2025-11-29T10:00:00Z</updated></entry></feed>', feedItemDateMs)[0].publishedAt, Date.parse('2025-11-29T10:00:00Z'));
  });


  it('keeps DIGEST_KEPT_ROWS equal to the digest\'s ITEMS_PER_FEED', () => {
    const source = readFileSync(new URL('../server/worldmonitor/news/v1/list-feed-digest.ts', import.meta.url), 'utf8');
    const match = source.match(/^const ITEMS_PER_FEED = (\d+);/m);
    assert.ok(match, 'ITEMS_PER_FEED declaration not found');
    assert.equal(DIGEST_KEPT_ROWS, Number(match[1]));
  });
});

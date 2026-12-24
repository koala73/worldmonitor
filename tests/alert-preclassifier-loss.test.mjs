import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { auditableFrom, auditLoss, auditCriticalReferences, keywordRecall, representativeCopy, storyVerdict } from '../scripts/lib/alert-preclassifier-loss.mjs';
import { titleHash } from '../scripts/lib/alert-reference-capture.mjs';
import { auditSummary, validateSummaryForDay } from '../scripts/lib/alert-preclassifier-summary.mts';

const { isOtherLanguageCandidate } = createRequire(import.meta.url)('../scripts/lib/digest-stale-gate.cjs');

const DAY = '2026-11-28';
const at = (hhmm) => Date.parse(`${DAY}T${hhmm}:00Z`);
const record = (feed, title, state, { rank = null, lang = 'en', seen = '09:00' } = {}) => ({
  feed, url: `https://${feed}`, lang, editions: ['full'], title, link: `https://${feed}/${title.length}`,
  publishedAt: at(seen) - 60_000, firstSeenAt: at(seen), lastSeenAt: at(seen), bestRank: 0,
  digest: { state, rank, observedAt: at(seen) },
});
// Every 20 minutes from midnight.
const fullDay = Array.from({ length: 72 }, (_, i) => ({ ts: at('00:05') + i * 20 * 60_000, feeds: 3, fetched: 3, failed: [], googleBackoff: false }));
const CRITICAL = /mine|missile|attack/i;
const labels = (title) => ({ cached: null, keyword: CRITICAL.test(title) ? 'critical' : 'low' });
const audit = (records, pipeline = {}, runs = fullDay, extra = {}) => auditLoss({
  records, runs, day: DAY, labels, ...extra,
  pipeline: { trackedHashes: new Set(), titles: [], ...pipeline },
});

describe('seen exact, seen fuzzy, lost', () => {
  const tracked = record('Reuters World', 'Earthquake of magnitude 7.4 strikes off northern Japan - Reuters', 'kept', { rank: 0 });
  const served = record('BBC World', 'Parliament passes budget after marathon session', 'kept', { rank: 1 });
  const fuzzy = record('AP News', 'Two tankers hit mines in the Strait of Hormuz', 'beyondCap', { rank: 9 });
  const lost = record('Reuters World', 'Missile attack on Odesa port kills four, governor says', 'beyondCap', { rank: 12 });

  const result = audit([tracked, served, fuzzy, lost], {
    trackedHashes: new Set([titleHash('Earthquake of magnitude 7.4 strikes off northern Japan')]),
    titles: [
      { title: 'Parliament passes budget after marathon session!', origin: 'served' },
      { title: 'Tankers hit by mines in Strait of Hormuz, two damaged', origin: 'scored' },
    ],
  });

  it('counts wordings by how they were seen, and lost stories', () => {
    assert.deepEqual(result.counts.all, { wordings: 4, seenExact: 2, seenFuzzy: 1, unseen: 1, lost: 1, lostCritical: 1, lostHigh: 0 });
    assert.deepEqual(result.largestLost, { wordings: 1, title: lost.title });
  });

  it('keeps the pipeline title a fuzzy story matched', () => {
    assert.deepEqual(result.fuzzyCritical, [{
      title: fuzzy.title,
      matched: { title: 'Tankers hit by mines in Strait of Hormuz, two damaged', origin: 'scored' },
      classSource: 'keyword',
    }]);
  });

  it('lists the lost critical story with its gate, feed and digest rank', () => {
    assert.equal(result.lostCritical.length, 1);
    assert.deepEqual({ ...result.lostCritical[0], publishedAt: undefined }, {
      title: lost.title, firstSeenAt: at('09:00'), publishedAt: undefined,
      gate: 'feed_cap', state: 'beyondCap', feeds: ['Reuters World'], rank: 12, classSource: 'keyword', classifiedTitle: lost.title,
    });
  });

  it('an alias hash counts as tracked like a track hash', () => {
    const r = audit([lost], { trackedHashes: new Set([titleHash(lost.title)]) });
    assert.equal(r.counts.all.seenExact, 1);
  });
});

describe('grouping', () => {
  it('two unseen wordings of one story from two feeds are one lost story', () => {
    const a = record('Reuters World', 'Missile strike hits Kharkiv apartment block, killing five', 'beyondCap', { rank: 8 });
    const b = record('AP News', 'Missile strike on Kharkiv apartment block kills five people', 'kept', { rank: 2 });
    const r = audit([a, b]);
    assert.deepEqual(r.counts.all, { wordings: 2, seenExact: 0, seenFuzzy: 0, unseen: 2, lost: 1, lostCritical: 1, lostHigh: 0 });
    assert.equal(r.largestLost.wordings, 2);
  });

  it('a tracked wording makes a close rewording seen by a direct fuzzy match', () => {
    const a = record('Reuters World', 'Missile strike hits Kharkiv apartment block, killing five', 'beyondCap', { rank: 8 });
    const b = record('AP News', 'Missile strike on Kharkiv apartment block kills five people', 'kept', { rank: 2 });
    const r = audit([a, b], { trackedHashes: new Set([titleHash(b.title)]) });
    assert.deepEqual(r.counts.all, { wordings: 2, seenExact: 1, seenFuzzy: 1, unseen: 0, lost: 0, lostCritical: 0, lostHigh: 0 });
  });

  it('a seen wording does not hide a different story that only chains to it', () => {
    const seen = record('BBC World', 'Zebra quartz violin', 'kept', { rank: 0 });
    const bridge = record('AP News', 'Zebra quartz cobalt', 'beyondCap', { rank: 7 });
    const critical = record('Reuters World', 'Quartz cobalt mine', 'beyondCap', { rank: 9 });
    const r = audit([seen, bridge, critical], { trackedHashes: new Set([titleHash(seen.title)]) });
    assert.equal(r.counts.all.lostCritical, 1);
    assert.equal(r.lostCritical[0].title, critical.title);
    assert.equal(r.counts.all.seenFuzzy, 1);
  });

  it('the gate comes from the best digest state over the copies', () => {
    const a = record('Reuters World', 'Missile strike hits Kharkiv apartment block, killing five', 'notParsedSince');
    const b = record('AP News', 'Missile strike on Kharkiv apartment block kills five people', 'beyondCap', { rank: 6 });
    const [story] = audit([a, b]).lostCritical;
    assert.equal(story.gate, 'feed_cap');
    assert.deepEqual(story.feeds, ['AP News']);
    assert.equal(story.rank, 6);
  });
});

describe('fuzzy match boundary', () => {
  const wording = record('Reuters World', 'Zebra quartz violin maple', 'beyondCap', { rank: 7 });
  const seenBy = (title) => audit([wording], { titles: [{ title, origin: 'served' }] }).counts.all;

  it(`matches at exactly the story threshold (2 of 5 stems)`, () => {
    assert.equal(seenBy('Zebra quartz ember').seenFuzzy, 1);
  });

  it('does not match just under it (2 of 6 stems)', () => {
    assert.equal(seenBy('Zebra quartz ember cobalt').unseen, 1);
  });

  it('a pipeline title with no content words matches nothing, even a wording with none', () => {
    assert.equal(seenBy('!!! — ???').unseen, 1);
    const empty = record('Reuters World', '?!', 'notListed');
    assert.equal(audit([empty], { titles: [{ title: '!!!', origin: 'served' }] }).counts.all.unseen, 1);
  });
});

describe('critical reference verification', () => {
  const title = 'Aftermath of an Israel-U.S. strike on a police station in Tehran - Reuters';
  const gallery = 'https://www.reuters.com/pictures/one-photo-every-week-2026-2026-12-21/EXAMPLE/';
  const google = 'https://news.google.com/rss/articles/ABCDEFGHIJKLMNOP';
  const copy = { ...record('Reuters — Kuwait', title, 'kept', { rank: 3 }), link: google,
    url: 'https://news.google.com/rss/search?q=site%3Areuters.com+Kuwait', publishedAt: at('00:00') };
  const check = (records, transport, previous) => auditCriticalReferences({
    records, day: DAY, runs: fullDay, pipeline: { trackedHashes: new Set(), titles: [] },
    labels: () => ({ cached: 'critical', keyword: 'low' }),
  }, transport, previous);

  it('resolves a repeated Google link once and removes the annual gallery from the loss and reference totals', async () => {
    const calls = [];
    const result = await check([copy, { ...copy, feed: 'Reuters — Congo', digest: { state: 'notListed', rank: null } }], async (url, init) => {
      calls.push(new URL(url).hostname);
      return { status: 200, text: init.method === 'GET' ? 'data-n-a-ts="123" data-n-a-sg="test"'
        : JSON.stringify([['wrb.fr', 'Fbv4je', JSON.stringify(['garturlres', gallery])]]) };
    });
    assert.deepEqual(calls, ['news.google.com', 'news.google.com']);
    assert.deepEqual(result.retrospectives, [title]);
    assert.equal(result.pendingRetrospectives, 0);
    assert.equal(result.referenceStories.alertable, 0);
    assert.equal(result.counts.alertable.lost, 0);
    assert.equal(result.counts.alertable.lostCritical, 0);
    assert.deepEqual(result.gates, {});
  });

  it('does not trust a publisher label or a gallery link from an unrelated feed', async () => {
    let calls = 0;
    for (const link of [google, gallery]) {
      const result = await check([{ ...copy, url: 'https://example.org/rss', originPublisher: 'Reuters', link }], async () => { calls++; });
      assert.equal(result.counts.alertable.lostCritical, 1);
    }
    assert.equal(calls, 0);
  });

  it('keeps unresolved links, regular photo reports and mixed evidence critical', async () => {
    const direct = { ...copy, url: 'https://www.reuters.com/rss', link: gallery };
    assert.equal((await check([direct])).retrospectives.length, 1);
    for (const link of [google, gallery.replace('reuters.com', 'reuters.com.example'), gallery.replace('one-photo-every-week', 'tehran-strike')]) {
      const result = await check([direct, { ...direct, link, url: link === google ? copy.url : direct.url }], async () => { throw new Error('timeout'); });
      assert.equal(result.lostCritical[0].gate, 'late_reference');
      assert.equal(result.pendingRetrospectives, link === google ? 1 : 0);
    }
  });

  it('skips links in a disqualified wording but checks a link shared with another candidate', async () => {
    const mixed = Array.from({ length: 9 }, (_, i) => ({ ...copy, link: google + i }));
    const other = { ...mixed[8], title: 'Missile attack damages port facilities in a coastal city' };
    let requests = 0;
    const result = await check([...mixed, { ...copy, url: 'https://example.org/feed' }, other], async (_url, init) => {
      requests++;
      return { status: 200, text: init.method === 'GET' ? 'data-n-a-ts="123" data-n-a-sg="test"'
        : JSON.stringify([['wrb.fr', 'Fbv4je', JSON.stringify(['garturlres', gallery])]]) };
    });
    assert.equal(requests, 2);
    assert.deepEqual(result.retrospectives, [other.title]);
    assert.equal(result.pendingRetrospectives, 0);
  });

  it('finishes nine verifications over two runs using the persisted daily summary', async () => {
    let requests = 0;
    const copies = Array.from({ length: 9 }, (_, i) => ({ ...copy, link: google + i }));
    const transport = async (_url, init) => {
      requests++;
      return { status: 200, text: init.method === 'GET' ? 'data-n-a-ts="123" data-n-a-sg="test"'
        : JSON.stringify([['wrb.fr', 'Fbv4je', JSON.stringify(['garturlres', gallery])]]) };
    };
    const result = await check(copies, transport);
    assert.equal(requests, 16);
    assert.equal(result.pendingRetrospectives, 1);
    assert.equal(result.counts.alertable.lostCritical, 1);
    const classifier = { llm: true, ready: true, verdicts: 1, wanted: 1, fallbacks: 0 };
    const stored = JSON.stringify(auditSummary(DAY, result, classifier, true));
    assert.equal(stored.includes('ABCDEFGHIJKLMNOP'), false);
    const previous = validateSummaryForDay(JSON.parse(stored), DAY);
    assert.equal(previous.settled, false);
    const retry = await check(copies, transport, previous);
    assert.equal(requests, 18);
    assert.equal(retry.pendingRetrospectives, 0);
    assert.equal(retry.counts.alertable.lostCritical, 0);
    assert.equal(auditSummary(DAY, retry, classifier, true).settled, true);
  });

  it('reaches a healthy ninth link even when the first eight keep failing', async () => {
    const copies = Array.from({ length: 9 }, (_, i) => ({ ...copy, link: google + i }));
    const transport = async (url, init) => {
      if (init.method === 'GET' && !String(url).includes('8?') && !String(url).endsWith('8')) throw new Error('timeout');
      return { status: 200, text: init.method === 'GET' ? 'data-n-a-ts="123" data-n-a-sg="test"'
        : JSON.stringify([['wrb.fr', 'Fbv4je', JSON.stringify(['garturlres', gallery])]]) };
    };
    const first = await check(copies, transport);
    assert.deepEqual(first.galleryChecksV1, {});
    const previous = auditSummary(DAY, first, { llm: true, ready: true, verdicts: 1, wanted: 1, fallbacks: 0 }, true);
    const second = await check(copies, transport, validateSummaryForDay(previous, DAY));
    assert.deepEqual(Object.values(second.galleryChecksV1), [true]);
    assert.equal(second.pendingRetrospectives, 1);
  });

  it('retries failures and reuses confirmed non-gallery decisions', async () => {
    const failed = await check([copy], async () => { throw new Error('timeout'); });
    assert.deepEqual(failed.galleryChecksV1, {});
    const copies = [copy, { ...copy, link: google + '2' }];
    const retry = await check(copies, async (_url, init) => ({
      status: 200, text: init.method === 'GET' ? 'data-n-a-ts="123" data-n-a-sg="test"'
        : JSON.stringify([['wrb.fr', 'Fbv4je', JSON.stringify(['garturlres', 'https://www.reuters.com/world/news/'])]]),
    }), { day: DAY, galleryChecksV1: failed.galleryChecksV1 });
    assert.deepEqual(Object.values(retry.galleryChecksV1), [false]);
    const cached = await check(copies, async () => assert.fail('cached negative rules out this wording'),
      { day: DAY, galleryChecksV1: retry.galleryChecksV1 });
    assert.equal(cached.pendingRetrospectives, 0);
    assert.equal(cached.counts.alertable.lostCritical, 1);
  });

  it('does not require a retry if a second copy rules out exclusion', async () => {
    const result = await check([copy, record('AP', title, 'kept')], async () => { throw new Error('timeout'); });
    assert.equal(result.pendingRetrospectives, 0);
    assert.equal(result.counts.alertable.lostCritical, 1);
  });

  it('preserves a new attack alongside a retrospective on the same subject', async () => {
    const live = 'Missile attack hits Tehran police station on anniversary of strike';
    const result = await check([
      record('AP News', 'Flashback: Missile attack hits Tehran police station', 'kept'),
      record('AP News', live, 'beyondCap', { rank: 8 }),
    ]);
    assert.equal(result.retrospectives.length, 1);
    assert.equal(result.lostCritical[0].title, live);
    assert.equal(result.capNeed[0].cap, 9);
  });
});

describe('gate mapping', () => {
  it('keeps a critical loss when every reference arrived after pool expiry, without blaming the category cap', () => {
    const title = 'Missile attack on a police station';
    const first = { ...record('Wire A', title, 'notListed', { seen: '11:00' }), publishedAt: at('00:00') };
    const kept = { ...record('Wire B', title, 'kept', { seen: '19:00', rank: 3 }), publishedAt: at('00:00') };
    const result = audit([kept, first]);
    assert.equal(result.counts.alertable.lostCritical, 1);
    assert.deepEqual(result.gates, { late_reference: 1 });
    assert.equal(result.lostCritical[0].gate, 'late_reference');
    assert.equal(result.lostCritical[0].firstSeenAt, first.firstSeenAt);
    assert.deepEqual(result.capNeed, []);

    // A single copy at the inclusive six-hour boundary or without a date prevents that inference.
    for (const publishedAt of [at('05:00'), null]) {
      assert.equal(audit([kept, { ...first, publishedAt }]).lostCritical[0].gate, 'category_cap_no_pool');
    }
  });

  const cases = [
    ['kept', 'category_cap_no_pool'],
    ['beyondCap', 'feed_cap'],
    ['beyondCapInferred', 'feed_cap'],
    ['notListed', 'parse_gate'],
    ['fetchFailed', 'feed_fetch_failure'],
    ['notParsedSince', 'feed_not_refreshed'],
  ];
  for (const [state, gate] of cases) {
    it(`${state} -> ${gate}`, () => {
      const r = audit([record('Reuters World', 'Mine explodes near Odesa harbour', state, { rank: state === 'kept' ? 3 : null })]);
      assert.equal(r.lostCritical[0].gate, gate);
      assert.deepEqual(r.gates, { [gate]: 1 });
    });
  }
});

describe('unknown stored digest state', () => {
  it('reports its own gate instead of borrowing a known one', () => {
    const r = audit([record('Reuters World', 'Mine explodes near Odesa harbour', 'retiredState')]);
    assert.deepEqual(r.gates, { unknown_digest_state: 1 });
    assert.equal(r.lostCritical[0].state, 'retiredState');
  });

  it('a known state on another copy still wins', () => {
    const r = audit([
      record('Reuters World', 'Mine explodes near Odesa harbour', 'retiredState'),
      record('AP News', 'Mine explodes near Odesa harbour, port says', 'beyondCap', { rank: 8 }),
    ]);
    assert.deepEqual(r.gates, { feed_cap: 1 });
  });
});

describe('cap recommendation', () => {
  it('per feed, the cap that keeps every feed-capped critical story; inferred ones are unranked', () => {
    const r = audit([
      record('Reuters World', 'Missile attack on Odesa port kills four', 'beyondCap', { rank: 12 }),
      record('Reuters World', 'Mine hits cargo ship off Romania coast', 'beyondCap', { rank: 7 }),
      record('AP News', 'Drone attack sets Saratov refinery ablaze overnight', 'beyondCapInferred'),
      record('BBC World', 'Missile lands in Polish field near border village', 'notListed'),
      record('Reuters US', 'Senate passes the farm bill after long delays', 'beyondCap', { rank: 30 }),
    ]);
    assert.deepEqual(r.capNeed, [
      { feed: 'Reuters World', cap: 13, stories: 2, unranked: 0 },
      { feed: 'AP News', cap: null, stories: 1, unranked: 1 },
    ]);
  });
});

describe('alert language', () => {
  // The relay's own rule: a feed tagged with another language, or a headline
  // that reads as one, can never alert.
  const alertable = (c) => !isOtherLanguageCandidate(c.feed, c.title);
  const run = (records, extra = {}) => audit(records, {}, fullDay, { alertable, ...extra });

  it('a lost critical story from an Italian feed is not a lost critical story', () => {
    const ansa = record('ANSA', 'Attacco missilistico su Odessa, quattro morti', 'beyondCap', { rank: 13, lang: 'it' });
    const r = run([ansa], { llmLevels: new Map([[ansa.title, 'critical']]) });
    assert.equal(r.counts.alertable.lost, 0);
    assert.equal(r.counts.notAlertable.lost, 1);
    assert.equal(r.counts.alertable.lostCritical + r.counts.notAlertable.lostCritical, 0);
    assert.deepEqual(r.lostCritical, []);
    assert.deepEqual(r.gates, {});
    assert.deepEqual(r.notAlertGates, { not_alert_language: 1 });
    assert.deepEqual(r.capNeed, []);
    assert.deepEqual(r.classifyTitles, []);
  });

  it('an English Google News search stays alertable even when its feed routes to another language', () => {
    const bangkok = record('Bangkok Post', 'Missile attack on Thai border post kills four', 'beyondCap', { rank: 7, lang: 'th' });
    const r = run([bangkok]);
    assert.equal(r.counts.alertable.lostCritical, 1);
    assert.deepEqual(r.gates, { feed_cap: 1 });
  });

  it('a German headline on an untagged feed is not alertable', () => {
    const german = record('Reuters World', 'Raketenangriff auf den Hafen von Odessa tötet vier Menschen, sagt der Gouverneur', 'beyondCap', { rank: 6 });
    const r = run([german]);
    assert.equal(r.counts.notAlertable.lost, 1);
    assert.equal(r.counts.alertable.lostCritical, 0);
    assert.deepEqual(r.notAlertGates, { not_alert_language: 1 });
  });

  it('a group with one alertable wording is alertable and judged on that wording only', () => {
    const it_ = record('ANSA', 'Missile attack on Odesa port kills four, Italian desk', 'beyondCap', { rank: 9, lang: 'it' });
    const en = record('Reuters World', 'Odesa port strike kills four, governor', 'beyondCap', { rank: 6 });
    const r = run([it_, en], { llmLevels: new Map([[it_.title, 'critical'], [en.title, 'low']]) });
    assert.equal(r.counts.alertable.lost, 1);
    assert.equal(r.counts.alertable.lostCritical, 0);
    assert.deepEqual(r.classifyTitles, [en.title]);
  });

  it('counts reference stories over alertable wordings and over all wordings', () => {
    const r = run([
      record('Tagesschau', 'Raketenangriff auf Odessa', 'beyondCap', { rank: 12, lang: 'de' }),
      record('Reuters World', 'Missile attack on Odesa port kills four', 'beyondCap', { rank: 6 }),
    ]);
    assert.deepEqual(r.referenceStories, { alertable: 1, all: 2 });
  });
});

describe('gate and cap from alertable copies', () => {
  const alertable = (c) => !isOtherLanguageCandidate(c.feed, c.title);
  const title = 'Missile attack on Odesa port kills four, governor says';

  it('an Italian feed keeping the same English title does not hide the Reuters feed cap', () => {
    const r = audit([
      record('ANSA', title, 'kept', { rank: 2, lang: 'it' }),
      record('Reuters World', title, 'beyondCap', { rank: 8 }),
    ], {}, fullDay, { alertable });
    assert.deepEqual(r.gates, { feed_cap: 1 });
    assert.deepEqual(r.lostCritical.map((s) => [s.gate, s.feeds, s.rank]), [['feed_cap', ['Reuters World'], 8]]);
    assert.deepEqual(r.capNeed, [{ feed: 'Reuters World', cap: 9, stories: 1, unranked: 0 }]);
  });

  it('a feed-capped story counts both ranked and inferred feed-cap copies toward the cap', () => {
    const r = audit([
      record('Reuters World', title, 'beyondCap', { rank: 7 }),
      record('AP News', title, 'beyondCapInferred'),
    ]);
    assert.deepEqual(r.lostCritical.map((s) => s.feeds), [['Reuters World', 'AP News']]);
    assert.deepEqual(r.capNeed, [
      { feed: 'Reuters World', cap: 8, stories: 1, unranked: 0 },
      { feed: 'AP News', cap: null, stories: 1, unranked: 1 },
    ]);
  });
});

describe('settle and unsettled coverage', () => {
  it('a day can be audited once the recorder window has passed after it ends', () => {
    assert.equal(new Date(auditableFrom(DAY)).toISOString(), '2026-11-30T12:00:00.000Z');
  });

  it('an audit before the day ends measures gaps up to the observation time', () => {
    const runs = Array.from({ length: 18 }, (_, i) => ({ ts: at('00:05') + i * 20 * 60_000, failed: [], googleBackoff: false }));
    const c = audit([], {}, runs, { observedAt: at('06:00') }).coverage;
    assert.equal(c.largestGapMs, 20 * 60_000);
    assert.equal(c.partial, false);
    assert.equal(audit([], {}, runs).coverage.largestGapMs, Date.parse('2026-11-29T00:00:00Z') - (at('00:05') + 17 * 20 * 60_000));
  });

  it('an audit of a day not yet started reports no negative gap', () => {
    const c = audit([], {}, [], { observedAt: at('00:00') - 12 * 60 * 60_000 }).coverage;
    assert.ok(c.largestGapMs >= 0, `largest gap ${c.largestGapMs}`);
  });
});

describe('fuzzy matching stays within English', () => {
  const alertable = (c) => !isOtherLanguageCandidate(c.feed, c.title);
  const english = record('Reuters World', 'Iran attacks Israel with missiles overnight', 'beyondCap', { rank: 6 });
  const german = 'Iran attackiert Israel mit Raketen';

  it('a German pipeline title sharing stems does not make an English wording seen', () => {
    const r = audit([english], { titles: [{ title: german, origin: 'served', english: false }] }, fullDay, { alertable });
    assert.equal(r.counts.alertable.seenFuzzy, 0);
    assert.equal(r.counts.alertable.lostCritical, 1);
  });

  it('the same title from an English source does match', () => {
    const r = audit([english], { titles: [{ title: german, origin: 'served', english: true }] }, fullDay, { alertable });
    assert.equal(r.counts.alertable.seenFuzzy, 1);
  });

  it('a title served in English and another language stays a fuzzy target', () => {
    const titles = [{ title: german, origin: 'served', english: true }, { title: german, origin: 'served', english: false }];
    assert.equal(audit([english], { titles }, fullDay, { alertable }).counts.alertable.seenFuzzy, 1);
  });

  it('an exact match still counts whatever the language', () => {
    const r = audit([english], { titles: [{ title: english.title, origin: 'served', english: false }] }, fullDay, { alertable });
    assert.equal(r.counts.alertable.seenExact, 1);
  });

  it('a tracked German wording is not a one-hop fuzzy target for an English one', () => {
    const tracked = record('Tagesschau', german, 'kept', { rank: 0, lang: 'de' });
    const r = audit([english, tracked], { trackedHashes: new Set([titleHash(german)]) }, fullDay, { alertable });
    assert.equal(r.counts.notAlertable.seenExact, 1);
    assert.equal(r.counts.alertable.seenFuzzy, 0);
    assert.equal(r.counts.alertable.lostCritical, 1);
  });
});

describe('fresh verdicts on fuzzy-seen wordings', () => {
  const fuzzy = record('AP News', 'Two tankers damaged in the Strait of Hormuz', 'beyondCap', { rank: 9 });
  const pipeline = { titles: [{ title: 'Tankers damaged in Strait of Hormuz, two crew hurt', origin: 'scored' }] };

  it('asks for a verdict on a fuzzy-seen wording and uses it', () => {
    const first = audit([fuzzy], pipeline);
    assert.deepEqual(first.classifyTitles, [fuzzy.title]);
    assert.deepEqual(first.fuzzyCritical, []);
    const second = audit([fuzzy], pipeline, fullDay, { llmLevels: new Map([[fuzzy.title, 'critical']]) });
    assert.equal(second.fuzzyCritical.length, 1);
    assert.equal(second.fuzzyCritical[0].classSource, 'llm');
  });
});

describe('coverage', () => {
  it('a full day of runs is complete', () => {
    const c = audit([]).coverage;
    assert.equal(c.runs, 72);
    assert.equal(c.partial, false);
    assert.ok(c.largestGapMs <= 20 * 60_000);
  });

  it('flags a late first run, the largest gap, backoffs and per-feed failures', () => {
    const runs = [
      { ts: at('06:00'), failed: ['CBC News'], googleBackoff: false },
      { ts: at('06:20'), failed: ['CBC News', 'Reuters World'], googleBackoff: true },
      { ts: at('18:20'), failed: [], googleBackoff: false },
      { ts: at('00:00') - 60_000, failed: ['Ignored'], googleBackoff: true },
    ];
    const c = audit([], {}, runs).coverage;
    assert.equal(c.runs, 3);
    assert.equal(c.partial, true);
    assert.equal(c.firstRunAt, at('06:00'));
    assert.equal(c.largestGapMs, 12 * 60 * 60_000);
    assert.equal(c.googleBackoffRuns, 1);
    assert.deepEqual(c.feedFailures, [{ feed: 'CBC News', runs: 2 }, { feed: 'Reuters World', runs: 1 }]);
  });

  it('counts empty fetches apart from failures', () => {
    const runs = [
      { ts: at('00:05'), empty: ['Kyiv Independent', 'Thai PBS'], failed: ['CBC News'], googleBackoff: false },
      { ts: at('00:25'), empty: ['Thai PBS'], failed: [], googleBackoff: false },
    ];
    const c = audit([], {}, runs).coverage;
    assert.deepEqual(c.empty, { feeds: 2, fetches: 3 });
    assert.deepEqual(c.feedFailures, [{ feed: 'CBC News', runs: 1 }]);
  });

  it('Google searches fetched hourly are not a gap; a backoff hour is reported', () => {
    const runs = Array.from({ length: 72 }, (_, i) => {
      const ts = at('00:05') + i * 20 * 60_000;
      const hour = Math.floor(i / 3);
      if (hour === 10) return { ts, failed: [], googleFetched: false, googleSkip: 'backoff', googleBackoff: i % 3 === 0 };
      return { ts, failed: [], googleFetched: i % 3 === 0, googleSkip: i % 3 === 0 ? null : 'schedule', googleBackoff: false };
    });
    const c = audit([], {}, runs).coverage;
    assert.equal(c.runs, 72);
    assert.ok(c.largestGapMs <= 20 * 60_000);
    assert.equal(c.googleRuns, 23);
    assert.equal(c.googleLargestGapMs, 2 * 60 * 60_000);
    assert.equal(c.googleBackoffRuns, 3);
  });

  // Hourly batches; 10:00 is the one that falls short.
  const hourly = (partial) => Array.from({ length: 24 }, (_, h) => ({
    ts: at(`${String(h).padStart(2, '0')}:00`), failed: [], googleFetched: true, googleBackoff: false, googleSearches: 100, googleAnswered: 95,
    ...(h === 10 ? partial : {}),
  }));

  for (const [why, partial] of [['hit a 429 mid-way', { googleBackoff: true, googleAnswered: 40 }], ['had most searches fail', { googleAnswered: 60 }]]) {
    it(`a Google batch that ${why} is partial: 09:00, partial 10:00, 11:00 is a two-hour gap`, () => {
      const c = audit([], {}, hourly(partial)).coverage;
      assert.equal(c.googleLargestGapMs, 2 * 60 * 60_000);
      assert.equal(c.googlePartialRuns, 1);
      assert.equal(c.googleRuns, 23);
    });
  }

  it('tracks budget-limited Google runs separately from rate-limit backoffs (#11492)', () => {
    const cPartial = audit([], {}, hourly({ googleBudgetExceeded: true, googleAnswered: 60 })).coverage;
    assert.equal(cPartial.googleBudgetExceededRuns, 1);
    assert.equal(cPartial.googleBackoffRuns, 0);
    assert.equal(cPartial.googlePartialRuns, 1);

    const cComplete = audit([], {}, hourly({ googleBudgetExceeded: true, googleAnswered: 95 })).coverage;
    assert.equal(cComplete.googleBudgetExceededRuns, 1);
    assert.equal(cComplete.googleBackoffRuns, 0);
    assert.equal(cComplete.googleRuns, 24);
  });

  it('counts Google batches answered through the proxy (#11492)', () => {
    const runs = hourly({}).map((r, h) => ({ ...r, googleProxy: h !== 5, googleProxied: h === 6 ? 0 : 90 }));
    assert.equal(audit([], {}, runs).coverage.googleProxyRuns, 22, 'skips the direct batch and the one whose tunnel answered nothing');
    assert.equal(audit([], {}, hourly({})).coverage.googleProxyRuns, 0, 'runs logged before the proxy carry no proxy fields');
  });

  it('runs logged before the Google schedule count as Google fetches', () => {
    assert.equal(audit([]).coverage.googleRuns, 72);
  });

  it('treats normal GitHub Actions midnight cron jitter (<= 60m) as complete, and flags starts past 60m as partial (#11492)', () => {
    const mkDay = (firstMin) => {
      const start = Date.parse(`${DAY}T00:00:00Z`);
      const out = [{ ts: start - 8 * 60_000, failed: [], googleBackoff: false }];
      for (let m = firstMin; m < 24 * 60; m += 20) out.push({ ts: start + m * 60_000, failed: [], googleBackoff: false });
      return out;
    };
    const at56 = audit([], {}, mkDay(56)).coverage;
    assert.equal(at56.partial, false);
    assert.equal(at56.largestGapMs, 56 * 60_000);

    const at61 = audit([], {}, mkDay(61)).coverage;
    assert.equal(at61.partial, true);
    assert.equal(at61.largestGapMs, 61 * 60_000);
  });

  it('counts pool-classified headlines as seen by the pipeline (#11492)', () => {
    const title = 'Russian drone attacks kill eight, hit city centre, Zelenskiy says';
    const rec = record('Reuters World', title, 'beyondCap', { rank: 12 });
    const r = audit([rec], { titles: [{ title, origin: 'pool', english: true }] });
    assert.equal(r.counts.alertable.seenExact, 1);
    assert.equal(r.counts.alertable.lost, 0);
  });

  it('a day with no runs is partial, not empty', () => {
    const c = audit([], {}, []).coverage;
    assert.equal(c.partial, true);
    assert.equal(c.largestGapMs, 24 * 60 * 60_000);
  });
});

describe('storyVerdict', () => {
  it('prefers the shared LLM label, then a fresh verdict, then the keyword level', () => {
    assert.deepEqual(storyVerdict({ cached: 'medium', llm: 'critical', keyword: 'critical' }), { level: 'medium', source: 'llm-cache' });
    assert.deepEqual(storyVerdict({ cached: null, llm: 'critical', keyword: 'info' }), { level: 'critical', source: 'llm' });
    assert.deepEqual(storyVerdict({ cached: null, llm: null, keyword: 'high' }), { level: 'high', source: 'keyword' });
  });
  it('ignores a skip sentinel or an unknown level', () => {
    assert.deepEqual(storyVerdict({ cached: '_skip', llm: 'bogus', keyword: 'low' }), { level: 'low', source: 'keyword' });
  });
});

describe('fresh verdicts on lost stories', () => {
  const quiet = record('Reuters World', 'IRGC says two oil tankers catch fire', 'beyondCap', { rank: 9, seen: '10:00' });
  const wire = record('AP News', 'IRGC says two oil tankers catch fire in Gulf', 'beyondCap', { rank: 11, seen: '10:30' });
  const blog = record('Gulf Desk', 'Two oil tankers catch fire, IRGC says', 'notListed', { seen: '09:00' });

  it('classifies a story by a wire copy, else the first seen', () => {
    assert.equal(representativeCopy([blog, quiet, wire]).feed, 'Reuters World');
    assert.equal(representativeCopy([blog]).feed, 'Gulf Desk');
  });

  it('names every unseen wording\'s title, and a fresh verdict makes the story critical with source llm', () => {
    const first = audit([blog, quiet, wire]);
    assert.deepEqual(new Set(first.classifyTitles), new Set([blog.title, quiet.title, wire.title]));
    assert.equal(first.counts.all.lostCritical, 0);
    const second = audit([blog, quiet, wire], {}, fullDay, { llmLevels: new Map([[quiet.title, 'critical']]) });
    assert.equal(second.counts.all.lostCritical, 1);
    assert.deepEqual(second.lostCriticalBySource, { llm: 1 });
    assert.equal(second.lostCritical[0].classSource, 'llm');
    assert.equal(second.lostCritical[0].classifiedTitle, quiet.title);
  });

  it('a shared label on a wording outranks that wording\'s fresh verdict', () => {
    const r = audit([blog, quiet, wire], {}, fullDay, {
      labels: (title) => ({ cached: title === quiet.title ? 'high' : null, keyword: 'info' }),
      llmLevels: new Map([[quiet.title, 'critical']]),
    });
    assert.equal(r.counts.all.lostCritical, 0);
    assert.equal(r.counts.all.lostHigh, 1);
  });

  it('a critical wording chained into a group of quieter ones still makes the story critical', () => {
    const r = audit([blog, quiet, wire], {}, fullDay, { llmLevels: new Map([[blog.title, 'critical'], [quiet.title, 'low'], [wire.title, 'low']]) });
    assert.equal(r.counts.all.lost, 1);
    assert.equal(r.counts.all.lostCritical, 1);
    assert.equal(r.lostCritical[0].classifiedTitle, blog.title);
  });
});

describe('lostHigh and keywordRecall', () => {
  it('counts lost stories whose best verdict is high apart from critical', () => {
    const r = auditLoss({
      records: [record('Reuters World', 'Troops mass near the northern border', 'beyondCap', { rank: 7 })],
      runs: fullDay, day: DAY, pipeline: { trackedHashes: new Set(), titles: [] },
      labels: () => ({ cached: null, keyword: 'high' }),
    });
    assert.equal(r.counts.all.lostHigh, 1);
    assert.equal(r.counts.all.lostCritical, 0);
  });

  it('measures keyword recall on the relay\'s critical headlines, once per wording', () => {
    const rows = [
      { title: 'Mine hits tanker', severity: 'critical' },
      { title: 'Mine hits tanker', severity: 'critical' },
      { title: 'Ship disabled in blockade', severity: 'critical' },
      { title: 'Budget passes', severity: 'low' },
    ];
    assert.deepEqual(keywordRecall(rows, (t) => (t.startsWith('Mine') ? 'critical' : 'info')), { critical: 2, keywordCritical: 1 });
  });
});

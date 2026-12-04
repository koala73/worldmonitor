import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { createRequire } from 'node:module';
import { ALERT_POOL_MAX_ITEMS, alertPoolItems } from '../server/worldmonitor/news/v1/list-feed-digest';
import { INTEL_SOURCES, VARIANT_FEEDS } from '../server/worldmonitor/news/v1/_feeds';

const { buildClassifyCandidateMap } = createRequire(import.meta.url)('../scripts/lib/digest-stale-gate.cjs');

const now = Date.now();
const item = (title: string, ageMin: number, extra: Record<string, unknown> = {}) => ({
  title, source: 'Al Arabiya', link: `https://english.alarabiya.net/${encodeURIComponent(title)}`,
  publishedAt: now - ageMin * 60_000, corroborationCount: 1, lang: 'en', ...extra,
}) as never;

it('pools fresh items the category cap kept off the dashboard, newest first, once per title (#10978)', () => {
  const served = [item('served', 1)];
  const servable = [item('served', 1), item('older', 30), item('newer', 5, { linkVerified: true }), item('newer', 6), item('stale', 7 * 60)];
  assert.deepEqual(alertPoolItems(servable, served, now, 'en').map(i => [i.title, i.linkVerified === true]), [['newer', true], ['older', false]]);
});

it('bounds the pool', () => {
  const servable = Array.from({ length: ALERT_POOL_MAX_ITEMS + 50 }, (_, i) => item(`t${i}`, i % 300));
  assert.equal(alertPoolItems(servable, [], now, 'en').length, ALERT_POOL_MAX_ITEMS);
});

it('keeps the original publisher a topic feed carries, so the relay scores on its tier (#10977)', () => {
  const topic = item('topic', 1, { source: 'Strategic Chokepoints', originPublisher: 'Reuters', originPublisherTrusted: true });
  const untrusted = item('untrusted', 2, { source: 'Strategic Chokepoints', originPublisher: 'Reuters', originPublisherTrusted: false });
  assert.deepEqual(alertPoolItems([topic, untrusted], [], now, 'en').map(i => [i.title, (i as { originPublisher?: string }).originPublisher]), [['topic', 'Reuters'], ['untrusted', undefined]]);
});

it('keeps the name the aggregator gave a publisher, so a pooled alert is not labelled with its tier key', () => {
  // Google News attributes BBC Hausa to "BBC"; the bbc family's tier key is "BBC Middle East".
  const bbc = item('bbc', 1, { source: 'BBC — El Salvador', originPublisher: 'BBC', originPublisherTrusted: true });
  const untrusted = item('untrusted', 2, { source: 'Strategic Chokepoints', originPublisher: 'BBC', originPublisherTrusted: false });
  assert.deepEqual(alertPoolItems([bbc, untrusted], [], now, 'en').map(i => [i.title, i.originPublisher, i.publisherName]), [['bbc', 'BBC Middle East', 'BBC'], ['untrusted', undefined, undefined]]);
});

it('pools only headlines in the digest language, so local-language outlets cannot alert an English edition', () => {
  const servable = [item('Trump, Xi and Putin end summit', 1), item('Baigėsi Trumpo, Putino, Xi Jinpingo susitikimas', 2, { source: '15min.lt', lang: 'lt' })];
  assert.deepEqual(alertPoolItems(servable, [], now, 'en').map(i => i.title), ['Trump, Xi and Putin end summit']);
});

it('the digest writes the pool key the relay reads, and a relay from before the language filter reads neither', () => {
  const keyIn = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8').match(/`(news:alert-pool:v\d+):\$\{variant\}`/)?.[1];
  assert.equal(keyIn('../server/worldmonitor/news/v1/list-feed-digest.ts'), 'news:alert-pool:v2');
  assert.equal(keyIn('../scripts/ais-relay.cjs'), 'news:alert-pool:v2');
});

it('pools an English Google News query whatever language its feed is routed to', () => {
  // Hankyoreh is routed to Korean digests (lang ko) but queried in English.
  const servable = [item('Supreme Court overturns jail term', 1, { source: 'Hankyoreh', lang: 'ko' })];
  assert.deepEqual(alertPoolItems(servable, [], now, 'en').map(i => i.title), ['Supreme Court overturns jail term']);
});

it('keeps a feed out of the pool when the catalog states its headlines are in another language', () => {
  // NRK has no routing language; El País Uruguay is an English query that returns Spanish.
  const servable = [item('Oil tanker struck near Hormuz', 1, { source: 'NRK', lang: 'en' }), item('Court rules on extradition', 2, { source: 'El País Uruguay', lang: 'es' })];
  assert.deepEqual(alertPoolItems(servable, [], now, 'en'), []);
});

it('the pool keeps exactly the feeds the relay lets alert, for every feed in the catalog', () => {
  const feeds = [...Object.values(VARIANT_FEEDS).flatMap(byCategory => Object.values(byCategory).flat()), ...INTEL_SOURCES];
  const names = [...new Set(feeds.map(feed => feed.name))];
  // An English title per feed: this compares the feed rule, not the per-headline check.
  const titleOf = (name: string) => `Headline ${names.indexOf(name)}`;
  const candidates = buildClassifyCandidateMap({ categories: { all: { items: names.map(name => ({ title: titleOf(name), source: name, publishedAt: now })) } } }, [], 'full', now, 3_600_000);
  const alerting = names.filter(name => !candidates.get(titleOf(name)).otherLanguage);
  // lang 'xx': a catalog feed is decided by the catalog, not by the item.
  const poolKeeps = (name: string) => alertPoolItems([item(name, 1, { source: name, lang: 'xx' })], [], now, 'en').length === 1;
  assert.deepEqual(names.filter(name => alerting.includes(name) !== poolKeeps(name)), []);
  assert.ok(alerting.length > 500 && alerting.length < names.length);
});

it('a served copy that cannot alert does not keep an English copy of the same headline out of the pool', () => {
  const title = 'Ukraine says missiles damaged Kerch Bridge';
  const served = [item(title, 1, { source: 'Hromadske', lang: 'uk' })];
  const servable = [...served, item(title, 2, { source: 'Kyiv Independent' })];
  assert.deepEqual(alertPoolItems(servable, served, now, 'en').map(i => i.source), ['Kyiv Independent']);
});

it('excludes opinion, feel-good, ephemeral live coverage, and historical retrospectives from the alert pool while keeping anniversary live attacks', () => {
  const servable = [
    item('Real breaking strike', 1),
    item('Russian missile strike kills 20 in Kyiv on war anniversary', 2),
    item('Russia pounds Kharkiv power grid on war anniversary', 3),
    item('Opinion: Iran blockade', 4, { isOpinion: true }),
    item('Veterans reunite for airshow', 5, { isFeelGood: true }),
    item('WATCH LIVE: White House briefing', 6, { isEphemeralLiveCoverage: true }),
    item('On this day in 1986: Chernobyl reactor explodes', 7),
    item('40th anniversary of the Chernobyl reactor explosion', 8),
  ];
  assert.deepEqual(alertPoolItems(servable, [], now, 'en').map(i => i.title), [
    'Real breaking strike',
    'Russian missile strike kills 20 in Kyiv on war anniversary',
    'Russia pounds Kharkiv power grid on war anniversary',
  ]);
});

it('keeps a 3-hour-old Tier-1 wire item ahead of a saturated pool of older lower-tier and local opt-in items (#11492)', () => {
  const wire = item('Myanmar military strikes central heartland to crush resistance - Reuters', 183, {
    source: 'Reuters — Myanmar (Burma)',
  });
  const globalTier2 = item('BBC regional update', 120, { source: 'BBC News' });
  const localOptInFlood = Array.from({ length: ALERT_POOL_MAX_ITEMS }, (_, i) =>
    item(`Local story ${i}`, (i % 60) + 20, { source: 'The St. Kitts-Nevis Observer' }),
  );
  const pool = alertPoolItems([...localOptInFlood, globalTier2, wire], [], now, 'en');
  assert.equal(pool.length, ALERT_POOL_MAX_ITEMS);
  assert.equal(pool[0]?.title, wire.title);
  assert.equal(pool[1]?.title, globalTier2.title);
});

it('keeps the freshest non-Tier-4 duplicate while carrying its best tier into cross-title slot ranking (#11492)', () => {
  // Inside the 15-minute window, a fresher BBC copy (1m) must beat an older Reuters copy (14m)
  // so the relay does not reject the 14m copy after async classification under RELAY_GATES_READY=1.
  const sameBandTitle = 'Tanker struck in Strait of Hormuz';
  const olderReuters = item(sameBandTitle, 14, { source: 'Reuters World' });
  const fresherBbc = item(sameBandTitle, 1, { source: 'BBC News' });
  const otherFreshBbc = item('Regional summit opens in Geneva', 0.5, { source: 'BBC News' });
  assert.deepEqual(
    alertPoolItems([olderReuters, fresherBbc, otherFreshBbc], [], now, 'en').map(i => [i.title, i.source]),
    [
      // Keeps BBC's 1m copy for recency headroom while inheriting Reuters' Tier-1 slot priority
      // ahead of another Tier-2 BBC title.
      [sameBandTitle, 'BBC News'],
      [otherFreshBbc.title, 'BBC News'],
    ],
  );
  // Input-order independent when the fresher copy arrives first.
  assert.deepEqual(
    alertPoolItems([fresherBbc, olderReuters, otherFreshBbc], [], now, 'en').map(i => [i.title, i.source]),
    [
      [sameBandTitle, 'BBC News'],
      [otherFreshBbc.title, 'BBC News'],
    ],
  );

  // Across bands, a <=15m copy still beats an older high-tier copy of the same title.
  const crossBandTitle = 'Missile strike reported near port';
  const freshLocal = item(crossBandTitle, 5, { source: 'The St. Kitts-Nevis Observer' });
  const staleWire = item(crossBandTitle, 90, { source: 'Reuters World' });
  assert.deepEqual(
    alertPoolItems([staleWire, freshLocal], [], now, 'en').map(i => [i.title, i.source]),
    [[crossBandTitle, 'The St. Kitts-Nevis Observer']],
  );

  // An explicit Tier-4 copy (dropped by RELAY_TIER4_SOURCES) must not shadow an alertable copy.
  const tier4ShadowTitle = 'Explosion reported at refinery';
  const tier4Copy = item(tier4ShadowTitle, 1, { source: 'Crypto News' });
  const wireCopy = item(tier4ShadowTitle, 5, { source: 'Reuters World' });
  assert.deepEqual(
    alertPoolItems([tier4Copy, wireCopy], [], now, 'en').map(i => [i.title, i.source]),
    [[tier4ShadowTitle, 'Reuters World']],
  );

  // Equal timestamps break ties by higher effective source tier.
  const tiedTitle = 'Airspace closed over capital';
  const tiedLocal = item(tiedTitle, 4, { source: 'The St. Kitts-Nevis Observer' });
  const tiedWire = item(tiedTitle, 4, { source: 'Reuters World' });
  assert.deepEqual(
    alertPoolItems([tiedLocal, tiedWire], [], now, 'en').map(i => [i.title, i.source]),
    [[tiedTitle, 'Reuters World']],
  );
});

it('orders pool slots by freshness band (<=15m first) then effective tier (Tier 1, Tier 2 / corroborated opt-in, Tier 3 / local opt-in, unlisted, explicit Tier 4)', () => {
  const candidates = [
    item('fresh-local', 5, { source: 'The St. Kitts-Nevis Observer', corroborationCount: 1 }),
    item('fresh-wire', 10, { source: 'Reuters World' }),
    item('explicit-tier4', 20, { source: 'Crypto News' }),
    item('unlisted', 25, { source: 'Arab News' }),
    item('local-opt-in', 30, { source: 'The St. Kitts-Nevis Observer', corroborationCount: 1 }),
    item('corroborated-opt-in', 40, { source: 'The St. Kitts-Nevis Observer', corroborationCount: 2 }),
    item('global-tier2', 50, { source: 'BBC News' }),
    item('tier1-wire', 200, { source: 'Reuters — Myanmar (Burma)' }),
  ];
  assert.deepEqual(alertPoolItems(candidates, [], now, 'en').map(i => i.title), [
    'fresh-wire',
    'fresh-local',
    'tier1-wire',
    'corroborated-opt-in',
    'global-tier2',
    'local-opt-in',
    'unlisted',
    'explicit-tier4',
  ]);
});

/**
 * Publisher-family map contract (#6428).
 *
 * `shared/publisher-families.js` carries the data every corroboration gate now
 * counts with. Curated data rots in two directions, so both are locked here:
 *
 *   - DEAD ENTRIES: a label in the map that no feed config declares is a typo
 *     or a rename, and it silently stops merging the publisher it named.
 *   - MISSING ENTRIES: a NEW feed for a publisher already in the map would
 *     otherwise be counted as an independent source. The host invariant below
 *     derives that case from the feed configs themselves, so a future feed
 *     addition fails here instead of quietly inflating a corroboration count.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  MIN_CORROBORATING_PUBLISHERS,
  PUBLISHER_FAMILIES,
  countPublisherFamilies,
  publisherFamiliesFor,
  publisherFamilyFor,
  publisherFamilyForDomain,
  PUBLISHER_FAMILY_DOMAIN_TABLE,
  publisherNameForFamily,
} from '../shared/publisher-families.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

const NEWS_CATALOG = resolve(ROOT, 'scripts/shared/news-catalog.json');
const SOURCE_TIERS = resolve(ROOT, 'scripts/shared/source-tiers.json');

/**
 * Hosts that carry someone else's journalism. Two labels sharing one of these
 * prove nothing about the publisher, so the host invariant must not merge on
 * them — those cases are curated by hand or left as separate families.
 */
const NON_PUBLISHER_HOSTS = new Set([
  'news.google.com',
  'feeds.feedburner.com',
  'feedburner.com',
  'feeds.content.dowjones.io',
  'feeds.megaphone.fm',
  'feeds.simplecast.com',
  'rss.libsyn.com',
  'rss.app',
  'mshibanami.github.io',
]);

/**
 * The publisher host a feed URL points at.
 *
 * A Google News URL is only evidence of a publisher when the query is
 * `site:`-scoped; a bare keyword query returns the open web and identifies
 * nobody.
 */
function publisherHostFor(href) {
  let url;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^www\./, '');
  if (!NON_PUBLISHER_HOSTS.has(host)) return host;
  const query = decodeURIComponent(url.searchParams.get('q') ?? '').replace(/\+/g, ' ');
  const site = query.match(/site:([A-Za-z0-9.-]+)/);
  return site ? site[1].replace(/^www\./, '') : null;
}

/**
 * name -> Set<publisher host>, across the server and browser URLs of every
 * catalog feed. Locale-keyed browser URLs contribute every locale's host,
 * because they are all one label.
 */
function collectFeedLabels() {
  const labels = new Map();
  for (const feed of JSON.parse(readFileSync(NEWS_CATALOG, 'utf-8')).feeds) {
    if (!labels.has(feed.name)) labels.set(feed.name, new Set());
    for (const value of [feed.url, feed.browser?.url]) {
      const hrefs = typeof value === 'string' ? [value] : Object.values(value ?? {});
      for (const href of hrefs) {
        const host = publisherHostFor(href);
        if (host) labels.get(feed.name).add(host);
      }
    }
  }
  for (const name of Object.keys(JSON.parse(readFileSync(SOURCE_TIERS, 'utf-8')))) {
    if (!labels.has(name)) labels.set(name, new Set());
  }
  return labels;
}

const FEED_LABELS = collectFeedLabels();

describe('publisher-families map data', () => {
  it('parsed the feed configs (guards a silently empty inventory)', () => {
    // Named members exercise direct RSS and wrapper-backed feeds. Aggregate
    // floors allowed partial parser collapse while still passing.
    for (const label of ['BBC World', 'Reuters World', 'Nature News']) {
      assert.ok(FEED_LABELS.has(label), `expected critical publisher label ${label}`);
    }
    const withHosts = [...FEED_LABELS.values()].filter((hosts) => hosts.size > 0).length;
    assert.ok(withHosts > 0, 'publisher URL extraction must not be empty');
  });

  it('never merges labels that publish from different hosts without a declared reason', () => {
    // The host invariant above is one-directional: it proves should-be-together
    // labels ARE together. Nothing stopped a family from wrongly folding in an
    // independent outlet — which shrinks the eligible pool (the #5947
    // dark-brief direction) and passes every other check here.
    //
    // Cross-host families are legitimate but must be deliberate, so each one is
    // named with the reason it spans hosts.
    const CROSS_HOST_FAMILIES = {
      matichon: 'Khaosod and Matichon share Matichon Group: https://www.khaosod.co.th/about-us',
      "n1-danas": "Common publisher group across its news brands: https://n1info.rs/english/news/united-media-takes-over-belgarde-danas-daily/",
      "alpha-media-zimbabwe": "Common publisher group across its news brands: https://www.newsday.co.zw/theindependent/terms-and-conditions",
      "rjr-gleaner": "Common publisher group across its news brands: https://rjrgleanergroup.com/about/",
      "guardian-media-tt": "Common publisher group across its news brands: https://guardianmedia.co.tt/about-us/",
      bbc: 'feeds.bbci.co.uk for the English editions, bbc.com for Afrique/Mundo',
      dw: 'rss.dw.com feed subdomain alongside dw.com — one Deutsche Welle newsroom',
      ukrinform: 'ukrinform.net for the English edition, ukrinform.ua for the Ukrainian one — one national news agency',
      bloomberg: 'bloomberg.com plus tier-only "Bloomberg" and a Google News keyword feed',
      'hacker-news': 'hnrss.org feeds, including "YC Launches" (Launch HN posts)',
      reuters: 'reuters.com plus tier-only "Reuters" and a Google News keyword feed',
      'the-verge': 'theverge.com plus tier-only podcast labels and a Google News shows feed',
      'y-combinator': 'ycombinator.com plus the "YC News" Google News keyword feed',
      a16z: 'a16z.com / a16z.news plus Google News keyword feeds — no single host',
      acquired: 'podcast, reached only through Google News keyword feeds',
      asharq: 'asharqbusiness.com and asharq.com — one newsroom, two properties',
      interfax: 'interfax.ru Russian feed and interfax.com English edition — one Interfax newsroom',
      ndtv: 'both labels arrive via feedburner, which identifies no publisher',
      pivot: 'one show across a tier-only label and a megaphone.fm feed',
      'sightline-media': 'defensenews.com and militarytimes.com — two Sightline Media Group titles, one owner',
      aljazeera: 'Arabic and English services of the Al Jazeera Media Network',
      'al-arabiya': 'alarabiya.net Arabic feed and english.alarabiya.net English edition — one Al Arabiya newsroom',
      rferl: 'Language services of Radio Free Europe/Radio Liberty',
      'grupo-globo': 'g1.globo.com and oglobo.globo.com are Grupo Globo titles under one owner',
      'groupe-le-monde': 'Le Monde Libre controls Le Monde, Courrier international and Le Nouvel Obs: https://en.wikipedia.org/wiki/Groupe_Le_Monde',
    };

    const offenders = [];
    for (const [familyId, entry] of Object.entries(PUBLISHER_FAMILIES)) {
      const hosts = new Set();
      for (const label of entry.labels) {
        for (const host of FEED_LABELS.get(label) ?? []) hosts.add(host);
      }
      if (hosts.size <= 1) continue;
      if (familyId in CROSS_HOST_FAMILIES) continue;
      offenders.push(`${familyId} spans ${[...hosts].sort().join(', ')}`);
    }

    assert.deepEqual(
      offenders.sort(),
      [],
      'these families merge labels from different publisher hosts with no declared reason — ' +
        'an over-merge understates corroboration and can starve the brief. Either split them, ' +
        'or add the family to CROSS_HOST_FAMILIES with why it legitimately spans hosts:\n  ' +
        offenders.join('\n  '),
    );

    const stale = Object.keys(CROSS_HOST_FAMILIES).filter((id) => !(id in PUBLISHER_FAMILIES));
    assert.deepEqual(stale, [], 'CROSS_HOST_FAMILIES names families that no longer exist');
  });

  it('maps only labels that a feed config or the tier table declares', () => {
    const unknown = [];
    for (const [familyId, entry] of Object.entries(PUBLISHER_FAMILIES)) {
      for (const label of entry.labels) {
        if (!FEED_LABELS.has(label)) unknown.push(`${familyId} -> "${label}"`);
      }
    }
    assert.deepEqual(
      unknown,
      [],
      'publisher-families.js names labels no feed config declares. A renamed or ' +
        'removed feed leaves a dead entry that stops merging its publisher:\n  ' +
        unknown.join('\n  '),
    );
  });

  it('never puts one label in two families', () => {
    const seen = new Map();
    const duplicates = [];
    for (const [familyId, entry] of Object.entries(PUBLISHER_FAMILIES)) {
      for (const label of entry.labels) {
        if (seen.has(label)) duplicates.push(`"${label}" in ${seen.get(label)} and ${familyId}`);
        seen.set(label, familyId);
      }
    }
    assert.deepEqual(duplicates, [], duplicates.join('\n'));
  });

  it('maps curated domains to existing families, one family per domain (#7748)', () => {
    for (const [familyId, domains] of Object.entries(PUBLISHER_FAMILY_DOMAIN_TABLE)) {
      assert.ok(familyId in PUBLISHER_FAMILIES, `${familyId} lists domains but is not a curated family`);
      assert.ok(domains.length > 0, `${familyId} lists no domains`);
      for (const domain of domains) {
        assert.match(domain, /^[a-z0-9-]+(\.[a-z0-9-]+)+$/, `${familyId}: ${domain} is not a bare registrable domain`);
      }
    }
    const seen = new Map();
    for (const [familyId, domains] of Object.entries(PUBLISHER_FAMILY_DOMAIN_TABLE)) {
      for (const domain of domains) {
        assert.ok(!seen.has(domain), `${domain} is listed under ${seen.get(domain)} and ${familyId}`);
        seen.set(domain, familyId);
      }
    }
    assert.equal(publisherFamilyForDomain('www.bbc.co.uk'), 'bbc');
    assert.equal(publisherFamilyForDomain('bbc.com'), 'bbc');
    assert.equal(publisherFamilyForDomain('amp.theguardian.com'), 'guardian');
    assert.equal(publisherFamilyForDomain('APNEWS.COM'), 'ap-news');
    assert.equal(publisherFamilyForDomain('news.google.com'), '', 'an aggregator host names no newsroom');
    assert.equal(publisherFamilyForDomain('rnz.co.nz'), '', 'an unlisted domain stays its own family');
    assert.equal(publisherFamilyForDomain('com'), '');
    assert.equal(publisherFamilyForDomain(''), '');
    assert.equal(publisherFamilyForDomain(undefined), '');
  });

  it('keeps curated family ids out of the singleton namespace', () => {
    const colliding = Object.keys(PUBLISHER_FAMILIES).filter((id) => id.startsWith('label:'));
    assert.deepEqual(colliding, [], 'a curated id starting with "label:" can collide with an unmapped label');
  });

  it('gives every family a publisher name and useful label or domain normalization', () => {
    // #8398: domain-only families (labels: []) declare an article-host
    // allowance without folding any label — the ingest/relay link gates
    // need wsj.com for Dow Jones delivery-host feeds, but the label must
    // NOT merge (that would understate corroboration). Exempt from the
    // two-label minimum: that rule targets label folding, and an empty
    // label list cannot merge anything.
    const DOMAIN_ONLY_FAMILIES = new Set([
      'wsj',
      'miit',
      'abc-news',
      'ars-technica',
      'axios',
      'business-wire',
      'die-zeit',
      'korea-times',
      'el-mundo',
      'el-pais',
      'fast-company',
      'fox-business',
      'fox-news',
      'infoq',
      'nbc-news',
      'news24',
      'nos',
      'the-hacker-news',
      'kalkine',
      // A wire no feed is named after: Google News names it in <source>.
      'afp',
    ]);
    for (const [familyId, entry] of Object.entries(PUBLISHER_FAMILIES)) {
      assert.equal(typeof entry.publisher, 'string', `${familyId} has no publisher name`);
      assert.ok(entry.publisher.length > 0, `${familyId} has an empty publisher name`);
      if (DOMAIN_ONLY_FAMILIES.has(familyId)) {
        assert.deepEqual(entry.labels, [], `${familyId} must stay domain-only (no label folding)`);
        continue;
      }
      // These single-source families unify RSS labels with URL-only country
      // evidence. Without the mapping, the same publisher could corroborate itself.
      if (entry.labels.length === 1 && PUBLISHER_FAMILY_DOMAIN_TABLE[familyId]?.length) {
        assert.equal(entry.labels.length, 1);
        for (const domain of PUBLISHER_FAMILY_DOMAIN_TABLE[familyId]) {
          assert.equal(publisherFamilyForDomain(domain), publisherFamilyFor(entry.labels[0]));
        }
        continue;
      }
      assert.ok(
        entry.labels.length >= 2,
        `${familyId} lists ${entry.labels.length} label(s) — a one-label family is what the ` +
          'unmapped default already does, so the entry is dead weight',
      );
    }
  });

  it('puts every pair of labels that share a publisher host in one family', () => {
    const byHost = new Map();
    for (const [name, hosts] of FEED_LABELS) {
      for (const host of hosts) {
        if (!byHost.has(host)) byHost.set(host, new Set());
        byHost.get(host).add(name);
      }
    }

    const split = [];
    for (const [host, names] of byHost) {
      if (names.size < 2) continue;
      const families = new Map();
      for (const name of names) families.set(name, publisherFamilyFor(name));
      if (new Set(families.values()).size === 1) continue;
      split.push(
        `${host}: ${[...families].map(([n, f]) => `"${n}" -> ${f}`).join(', ')}`,
      );
    }

    assert.deepEqual(
      split.sort(),
      [],
      'these feed labels publish from the same host but count as separate publishers, ' +
        'so one publisher can corroborate itself. Add them to a family in ' +
        'shared/publisher-families.js:\n  ' + split.join('\n  '),
    );
  });
});

describe('corroboration threshold is one constant, not three literals', () => {
  // #6428 review: the brief-lead gate, the seeder's entity bucket, and the
  // digest's entity bucket all ask "how many publishers make this
  // corroborated?" They were three separate literal 2s. Three gates that must
  // agree, with no mechanism forcing them to, is how one of them gets tuned
  // and the other two silently disagree.
  const GATES = [
    ['scripts/_clustering.mjs', /bucket\.sources\.size < MIN_CORROBORATING_PUBLISHERS/],
    ['scripts/_clustering.mjs', /ownPublisherCount\(cluster\) >= MIN_CORROBORATING_PUBLISHERS/],
    ['server/worldmonitor/news/v1/list-feed-digest.ts', /bucket\.sources\.size < MIN_CORROBORATING_PUBLISHERS/],
    ['scripts/seed-insights.mjs', />= MIN_CORROBORATING_PUBLISHERS/],
  ];

  for (const [file, pattern] of GATES) {
    it(`${file} reads the shared constant (${pattern.source.slice(0, 40)}...)`, () => {
      const src = readFileSync(resolve(ROOT, file), 'utf-8');
      assert.match(
        src,
        pattern,
        `${file} must gate on MIN_CORROBORATING_PUBLISHERS, not a bare literal — ` +
          'a hardcoded threshold here drifts from the others the moment one is tuned',
      );
    });
  }

  it('exposes the threshold as a usable number', () => {
    assert.equal(typeof MIN_CORROBORATING_PUBLISHERS, 'number');
    assert.ok(
      Number.isInteger(MIN_CORROBORATING_PUBLISHERS) && MIN_CORROBORATING_PUBLISHERS >= 2,
      'below 2 no gate would require corroboration at all',
    );
  });
});

describe('publisher-families resolution', () => {
  it('folds the Cyrillic name Google News stamps on Ukrainska Pravda items into its family', () => {
    assert.equal(publisherFamilyFor('Українська правда'), publisherFamilyFor('Ukrainska Pravda EN'));
    assert.equal(countPublisherFamilies(['Ukrainska Pravda', 'Ukrainska Pravda EN', 'Українська правда']), 1);
  });

  it('collapses one wire carried under many of its own labels', () => {
    const reutersLabels = [
      'Reuters',
      'Reuters World',
      'Reuters US',
      'Reuters Business',
      'Reuters Asia',
      'Reuters Energy',
      'Reuters Commodities',
      'Reuters India',
    ];
    assert.equal(countPublisherFamilies(reutersLabels), 1);
    assert.equal(publisherNameForFamily(publisherFamilyFor('Reuters US')), 'Reuters');
  });

  it('counts Sightline Media titles as one publisher', () => {
    // Defense News and Military Times are both Sightline Media Group titles;
    // a story carried by only this pair is not independently corroborated.
    assert.equal(publisherFamilyFor('Defense News'), publisherFamilyFor('Military Times'));
    assert.equal(countPublisherFamilies(['Defense News', 'Military Times']), 1);
    assert.ok(countPublisherFamilies(['Defense News', 'Military Times']) < MIN_CORROBORATING_PUBLISHERS);
    assert.equal(publisherNameForFamily(publisherFamilyFor('Military Times')), 'Sightline Media');
    assert.equal(publisherFamilyForDomain('www.militarytimes.com'), publisherFamilyFor('Defense News'));
    assert.equal(countPublisherFamilies(['Defense News', 'Military Times', 'Defense One']), 2);
  });

  it('counts genuinely distinct publishers separately', () => {
    assert.equal(countPublisherFamilies(['Reuters World', 'BBC World', 'Al Jazeera']), 3);
  });

  it('fails closed: an unmapped label is its own family, never merged', () => {
    const family = publisherFamilyFor('Some Brand New Feed');
    assert.equal(family, 'label:some brand new feed');
    assert.equal(countPublisherFamilies(['Some Brand New Feed', 'Another New Feed']), 2);
    assert.equal(publisherNameForFamily(family), 'some brand new feed');
  });

  it('does not let one unmapped feed become two publishers through casing drift', () => {
    // The client and server feed configs are hand-maintained separately; a
    // label that differs only in case between them would otherwise resolve to
    // two singleton families and clear the two-publisher gate by itself.
    assert.equal(publisherFamilyFor('Brand New Feed'), publisherFamilyFor('brand new feed'));
    assert.equal(countPublisherFamilies(['Brand New Feed', 'brand new feed']), 1);
  });

  it('absorbs casing and whitespace drift between the feed configs', () => {
    assert.equal(publisherFamilyFor('  reuters world  '), publisherFamilyFor('Reuters World'));
  });

  it('drops blank and non-string labels instead of counting them', () => {
    assert.equal(publisherFamilyFor('   '), '');
    assert.equal(publisherFamilyFor(null), '');
    assert.equal(countPublisherFamilies(['Reuters World', '', null, undefined, 42]), 1);
    assert.equal(countPublisherFamilies('Reuters World'), 0);
    assert.deepEqual([...publisherFamiliesFor(undefined)], []);
  });
});

it('counts a direct publisher feed and its Google News origin as one publisher (#10937)', () => {
  // These feeds left Google News, whose trusted <source> named the outlet.
  // A Google News query elsewhere can still carry the same article under that
  // origin name, so the direct label must resolve to the same family.
  for (const [label, origin] of [
    ['CNN World', 'CNN'],
    ['Kyiv Independent', 'The Kyiv Independent'],
    ['NV EN', 'The New Voice of Ukraine'],
  ]) {
    assert.equal(publisherFamilyFor(label), publisherFamilyFor(origin), label);
    assert.equal(countPublisherFamilies([label, origin]), 1, label);
  }
});

it('counts Matichon and Khaosod English as one publisher', () => {
  assert.equal(publisherFamilyFor('Matichon'), publisherFamilyFor('Khaosod English'));
  assert.equal(countPublisherFamilies(['Matichon', 'Khaosod English']), 1);
});

describe('publisher name aliases (#11266)', () => {
  it('resolves the Google News "Bloomberg.com" publisher name to the Bloomberg family', () => {
    assert.equal(publisherFamilyFor('Bloomberg.com'), 'bloomberg');
    assert.equal(publisherFamilyFor('Bloomberg.com'), publisherFamilyFor('Bloomberg Markets'));
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { __testing__ } from '../server/worldmonitor/news/v1/list-feed-digest';
import { DIGEST_COUNTRY_ROWS_END, DIGEST_ITEMS_PER_FEED, normalizeTitle, parseFeedItems, sha256Hex } from '../scripts/lib/alert-reference-capture.mjs';
import { sha256Hex as serverSha256Hex } from '../server/_shared/hash';
import { withoutDigestDroppedPages } from '../scripts/lib/alert-preclassifier-loss.mjs';

// The recorder runs in the relay container, which cannot import the digest,
// so it carries a port of normalizeTitle. A drift would hash every reference
// title to a story:track key the digest never writes and report it lost.
const TITLES = [
  'Tanker hit by mine in Strait of Hormuz - Reuters',
  'OPEC+ set to keep oil output unchanged as Iran war, capacity rifts persist - Reuters',
  'Iran reportedly used Musk\'s Starlink to attack US forces | NHK WORLD-JAPAN News - NHKニュース',
  'Big Tech Has Undermined Democracy. Here’s How to Reverse the Trend.',
  '‘They just kept killing’: Ex-president’s murder trial — BBC News',
  'Ukraine strikes refinery in Russia\'s Saratov region, governor says (reuters.com)',
  'Zelensky: «Nous ne céderons pas» — Le Monde',
  'Москва: взрыв на складе боеприпасов - ТАСС',
  '以色列空袭加沙 造成至少20人死亡 - 新华网',
  'ADNOC vessel attacked in Hormuz; one crew member missing, 11 injured',
  '   Breaking:   Earthquake   7.4   off Japan   ',
  'A'.repeat(300),
  'x - '.repeat(800),
  'Markets | Stocks fall as yields climb | Bloomberg',
  'Strike hits Kyiv power plant | AP News',
];

describe('normalizeTitle port parity with list-feed-digest', () => {
  for (const title of TITLES) {
    it(JSON.stringify(title.slice(0, 60)), () => {
      assert.equal(normalizeTitle(title), __testing__.normalizeTitle(title));
    });
  }

  it('hashes like the server sha256Hex', async () => {
    for (const title of TITLES) assert.equal(sha256Hex(normalizeTitle(title)), await serverSha256Hex(__testing__.normalizeTitle(title)));
  });
});

describe('digest cap constants the recorder mirrors', () => {
  it('per-feed cap and country row end match the digest', () => {
    assert.equal(DIGEST_ITEMS_PER_FEED, __testing__.ITEMS_PER_FEED);
    assert.equal(DIGEST_COUNTRY_ROWS_END, __testing__.COUNTRY_ITEMS_PER_FEED);
  });
});

describe('pages the digest drops before any cap are not counted as lost', () => {
  const record = (title: string, originPublisher?: string) => ({ title, originPublisher });
  const gates = { hasHeadlineText: __testing__.hasHeadlineText, isReferencePageTitle: __testing__.isReferencePageTitle };

  it('splits off attribution-only titles and reference pages with the digest\'s own gates', () => {
    const pages = [
      record(' - Department of Justice (.gov)', 'Department of Justice (.gov)'),
      record('- Reuters', 'Reuters'),
      record('Research Center - PitchBook - PitchBook', 'PitchBook'),
      record('TAG: Iran'),
      record('DJIA | Dow Jones Industrial Average Overview'),
    ];
    const articles = [record('Tanker hit by mine in Strait of Hormuz - Reuters', 'Reuters'), record('Gold price climbs as dollar slips')];
    const { records, excluded } = withoutDigestDroppedPages([...pages, ...articles], gates);
    assert.deepEqual(excluded.map((r) => r.title), pages.map((r) => r.title));
    assert.deepEqual(records.map((r) => r.title), articles.map((r) => r.title));
  });
});

// The recorder decides which day a copy belongs to and whether the digest had
// parsed it yet from its publication time, so it must read every feed date
// the way the digest's parseRssXml does.
describe('feed date parity with list-feed-digest', () => {
  const FEED = { url: 'https://example.com/rss', name: 'Example', lang: 'en' };
  const rss = (tag: string, raw: string) => `<?xml version="1.0"?><rss version="2.0"><channel><item><title>Headline</title><link>https://example.com/a</link><${tag}>${raw}</${tag}></item></channel></rss>`;
  const atom = (tag: string, raw: string) => `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Headline</title><link href="https://example.com/a"/><${tag}>${raw}</${tag}></entry></feed>`;
  const cases: Array<[string, string, string]> = [
    ['Bild', 'pubDate', 'Wed, 28 Oct 2026 10:29:20 CET'],
    ['Folha de S.Paulo', 'pubDate', '28 Oct 2026 06:00:00 -0300'],
    ['Die Zeit', 'pubDate', 'Wed, 28 Oct 2026 09:30:06 -0000'],
    ['Tuoi Tre News', 'pubDate', 'Wed, 28 Oct 2026 16:25:00 GMT+7'],
    ['El Tiempo', 'pubDate', 'Wed, 28 Oct 2026 04:17:02 -0500'],
    ['RAND', 'pubDate', '2026-10-27T19:07:07Z'],
    ['Google News', 'pubDate', 'Wed, 28 Oct 2026 08:47:25 GMT'],
    ['IAEA', 'pubDate', '\n26-10-28  14:21\n'],
    ['CrisisWatch', 'pubDate', 'Friday, October 23, 2026 - 18:13'],
    ['AEDT', 'pubDate', 'Wed, 28 Oct 2026 20:29:20 AEDT'],
    ['JST', 'pubDate', 'Wed, 28 Oct 2026 18:29:20 JST'],
    ['MSK', 'pubDate', 'Wed, 28 Oct 2026 12:29:20 MSK'],
    ['ambiguous IST', 'pubDate', 'Wed, 28 Oct 2026 12:29:20 IST'],
    ['dc:date', 'dc:date', '2026-10-28T09:00:00Z'],
  ];
  for (const [name, tag, raw] of cases) {
    it(`reads ${name} (${JSON.stringify(raw)}) to the digest's instant`, () => {
      const xml = rss(tag, raw);
      const digestItem = __testing__.parseRssXml(xml, FEED as never, 'full')?.items[0];
      assert.equal(parseFeedItems(xml)[0]?.publishedAt, digestItem?.publishedAt ?? null);
    });
  }
  it('reads an Atom entry date to the digest\'s instant', () => {
    const xml = atom('updated', 'Wed, 28 Oct 2026 10:29:20 CEST');
    assert.equal(parseFeedItems(xml)[0]?.publishedAt, __testing__.parseRssXml(xml, FEED as never, 'full')?.items[0]?.publishedAt);
  });
});

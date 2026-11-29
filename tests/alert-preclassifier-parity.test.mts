import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { __testing__ } from '../server/worldmonitor/news/v1/list-feed-digest';
import { DIGEST_COUNTRY_ROWS_END, DIGEST_ITEMS_PER_FEED, normalizeTitle, sha256Hex } from '../scripts/lib/alert-reference-capture.mjs';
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

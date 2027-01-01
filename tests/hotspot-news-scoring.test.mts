import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { scoreHotspotEscalation } from '../shared/analysis-mcp-adapters';
import { CONFLICT_ZONES, INTEL_HOTSPOTS } from '../shared/geo-data';
import { hotspotKeywordCounter } from '../shared/hotspot-news';
import { tokenizeForMatch } from '../shared/keyword-match';
import { matchConflictNews, matchRelatedNews } from '../src/utils/related-news-match';

const hotspot = (id: string) => {
  const found = INTEL_HOTSPOTS.find((entry) => entry.id === id);
  assert.ok(found, `expected hotspot ${id}`);
  return found;
};
const count = (id: string, title: string) => hotspotKeywordCounter(hotspot(id))(tokenizeForMatch(title));
/** The hotspots whose news component is above zero when these stories are the only feed that loaded. */
const scoredByNews = (...titles: string[]) =>
  scoreHotspotEscalation(
    { insights: { topStories: titles.map((primaryTitle) => ({ primaryTitle })) }, riskScores: null, militaryFlights: null, unrest: null, earthquakes: null },
    Date.UTC(2026, 11, 30),
  ).filter((reading) => reading.components.newsActivity > 0).map((reading) => reading.hotspotId).sort();

// A subject reported worldwide, and the hotspot it used to raise.
const TOPIC_ONLY: [string, string][] = [
  ['pak_afghan', 'What’s next after US airstrikes on Cuba?'],
  ['pak_afghan', "SMBC to invest in India's Yes Bank in record cross-border deal"],
  ['taipei', 'Two LNG tankers change course away from Florida Straits'],
  ['houston', 'Oil down more than 2% as inventories rise'],
  ['sahel', 'Benin announces more arrests over foiled 2025 coup'],
  ['baghdad', 'Militia fighters surrender in Colombia'],
  ['pyongyang', 'South Korean won falls against the dollar'],
  ['ankara', 'MIT researchers build a cheaper battery'],
  ['pyongyang', 'Kim Kardashian launches skincare line'],
  ['dc', "Brazil's Supreme Court rules on tax"],
  ['dc', 'French Senate votes on budget'],
  ['beijing', 'Pope Leo XI speaks'],
  ['sahel', 'Young Nigerian tech innovators win prize'],
  ['mexico', 'Wildfire forces evacuations in New Mexico'],
  ['mexico', 'Tropical storm forms in the Gulf of Mexico'],
  ['beijing', 'Taiwan tracks ships in South China Sea'],
];

describe('hotspot news scoring', () => {
  for (const [id, title] of TOPIC_ONLY) {
    it(`does not raise ${id} for "${title}"`, () => {
      assert.equal(count(id, title), 0);
      assert.ok(!scoredByNews(title).includes(id));
      assert.deepEqual(matchRelatedNews([{ title }], hotspot(id)), []);
    });
  }

  it('counts a topic beside a keyword that belongs to the hotspot', () => {
    assert.equal(count('pak_afghan', 'Airstrike hits Waziristan near the border'), 3);
    assert.equal(count('houston', 'Texas oil output climbs'), 2);
    assert.deepEqual(scoredByNews('Airstrike hits Waziristan near the border'), ['pak_afghan']);
  });

  it('keeps scoring people and groups that belong to the hotspot', () => {
    assert.equal(count('sanaa', 'Coalition intercepts two missiles launched by Houthis'), 1);
    assert.equal(count('dc', 'Trump signs sanctions bill'), 1);
    assert.equal(count('dc', 'US Senate votes on sanctions'), 1);
    assert.equal(count('dc', 'U.S. Supreme Court rules on tariffs'), 1);
    assert.equal(count('dc', 'White House urges Senate to pass bill'), 2);
    assert.equal(count('pyongyang', 'North Korean military launches missiles'), 2);
    assert.equal(count('pyongyang', 'Kim Jong Un oversees missile test'), 1);
    assert.equal(count('pyongyang', 'Kim Yo Jong warns South Korea'), 1);
    assert.equal(count('beijing', 'Xi Jinping meets officials'), 2);
    assert.equal(count('beijing', 'President Xi speaks at summit'), 1);
    assert.equal(count('sahel', 'Niger junta expels French forces'), 2);
    assert.equal(count('london', 'Drones spotted over U.K. airbase'), 1);
    assert.deepEqual(scoredByNews('Drones spotted over U.K. airbase'), ['london']);
  });

  it('strips ignored phrases before matching without losing a real mention in the same headline', () => {
    assert.equal(count('mexico', "Wildfire in New Mexico's hills"), 0);
    assert.equal(count('mexico', 'New Mexico: New Mexico evacuates residents'), 0);
    assert.equal(count('mexico', 'New Mexico and Mexico sign border pact'), 1);
    assert.equal(count('beijing', 'China deploys ships to South China Sea'), 1);
    assert.deepEqual(scoredByNews('Taiwan tracks ships in South China Sea'), ['taipei']);

    const counter = hotspotKeywordCounter({ keywords: ["sana'a", 'mexico'], ignorePhrases: ['new mexico'] });
    assert.equal(counter(tokenizeForMatch("New Mexico envoy visits Sana'a")), 1);
    assert.equal(hotspotKeywordCounter({ keywords: ['new deal'], ignorePhrases: ['mexico'] })(tokenizeForMatch('New Mexico deal')), 0);
  });

  it('keeps U.S. Sudan headlines in the Sudan conflict popup while dropping South Sudan', () => {
    const sudan = CONFLICT_ZONES.find((zone) => zone.id === 'sudan');
    assert.ok(sudan);
    assert.equal(matchConflictNews([{ title: 'U.S. Sudan sanctions target military leaders' }], sudan).length, 1);
    assert.equal(matchConflictNews([{ title: 'S. Sudan rebels attack Juba' }], sudan).length, 0);
    assert.equal(matchConflictNews([{ title: 'South Sudan elections delayed' }], sudan).length, 0);
  });

  it('scores the server reading on whole words, not letters inside other words', () => {
    // "uk" in Ukraine, "xi" in Mexico, "ai" in said, "mit" in summit, "eu" in museum.
    assert.deepEqual(scoredByNews('Ukraine says grid repaired'), ['kyiv']);
    assert.deepEqual(scoredByNews('Mexico said the museum summit opens Friday'), ['mexico']);
  });

  it('marks as context only terms the hotspot also lists, and always leaves one that can stand alone', () => {
    for (const { id, keywords, contextKeywords = [] } of INTEL_HOTSPOTS) {
      assert.deepEqual(contextKeywords.filter((term) => !keywords.includes(term)), [], id);
      assert.ok(contextKeywords.length < keywords.length, id);
    }
  });
});

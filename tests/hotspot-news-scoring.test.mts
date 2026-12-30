import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { scoreHotspotEscalation } from '../shared/analysis-mcp-adapters';
import { INTEL_HOTSPOTS } from '../shared/geo-data';
import { hotspotKeywordCounter } from '../shared/hotspot-news';
import { tokenizeForMatch } from '../shared/keyword-match';
import { matchRelatedNews } from '../src/utils/related-news-match';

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
    assert.equal(count('pyongyang', 'North Korean military launches missiles'), 2);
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

import { describe, expect, it } from 'vitest';

import {
  CANONICAL_FEEDS,
  FEEDS,
  FULL_FEEDS,
  INTEL_SOURCES,
  ON_DEMAND_FEEDS,
} from '@/config/feeds';
import {
  CANONICAL_FEEDS_META,
  FEEDS_META,
  FULL_FEEDS_META,
  INTEL_SOURCES_META,
  ON_DEMAND_FEEDS_META,
  getLanguageMatchedSources,
  getLocaleBoostedSources,
  type FeedMeta,
} from '@/config/feeds-meta';
import type { Feed } from '@/types';

function projectMeta(feed: Feed | FeedMeta) {
  return {
    name: feed.name,
    lang: feed.lang ?? null,
    digestLang: feed.digestLang ?? null,
    strategicDefault: Boolean(feed.strategicDefault),
    fetchInAllLanguages: Boolean(feed.fetchInAllLanguages),
  };
}

function expectMapParity(
  fullMap: Record<string, Feed[]>,
  metaMap: Record<string, FeedMeta[]>,
) {
  expect(Object.keys(metaMap)).toEqual(Object.keys(fullMap));
  for (const [category, feeds] of Object.entries(fullMap)) {
    const metaFeeds = metaMap[category] ?? [];
    expect(metaFeeds.map(projectMeta)).toEqual(feeds.map(projectMeta));
  }
}

describe('feeds-meta parity with full URL-bearing feeds catalog', () => {
  it('matches FULL_FEEDS, FEEDS, ON_DEMAND_FEEDS, CANONICAL_FEEDS, and INTEL_SOURCES bit-for-bit', () => {
    expectMapParity(FULL_FEEDS, FULL_FEEDS_META);
    expectMapParity(FEEDS, FEEDS_META);
    expectMapParity(ON_DEMAND_FEEDS, ON_DEMAND_FEEDS_META);
    expectMapParity(CANONICAL_FEEDS, CANONICAL_FEEDS_META);
    expect(INTEL_SOURCES_META.map(projectMeta)).toEqual(INTEL_SOURCES.map(projectMeta));
  });

  it('preserves multi-URL language matching via urlLangs for non-English locales', () => {
    for (const locale of ['fr', 'de', 'es', 'ar', 'pl', 'tr', 'hu', 'it', 'pt', 'ru']) {
      const expected = new Set<string>();
      for (const feed of [...Object.values(FULL_FEEDS).flat(), ...INTEL_SOURCES]) {
        if (feed.lang === locale) expected.add(feed.name);
        if (typeof feed.url === 'object' && locale in feed.url) expected.add(feed.name);
      }
      expect([...getLanguageMatchedSources(locale)].sort()).toEqual([...expected].sort());
      expect(getLocaleBoostedSources(locale).size).toBeGreaterThan(0);
    }
    expect(getLanguageMatchedSources('en').size).toBe(0);
  });
});

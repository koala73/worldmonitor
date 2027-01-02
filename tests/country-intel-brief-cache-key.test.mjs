import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  deriveCountryIntelCacheKey,
  buildSharedCountryContext,
} from '../server/worldmonitor/intelligence/v1/_country-brief-context.ts';
import { countryImageryFlagsFrom } from '../server/worldmonitor/intelligence/v1/_country-brief-evidence.ts';
import { confirmedFlagsTag } from '../shared/orbital/country-rollup.js';
import { CONFIRMED, RAISED, flagAfter, rollupOf, siteOf, watchedRead } from './helpers/orbital-country-rollup.mjs';

describe('country intel brief cache key derivation', () => {
  it('anon callers share one key per country+lang regardless of client context', () => {
    const a = deriveCountryIntelCacheKey({
      countryCode: 'FR', lang: 'en', isPremium: false,
      contextHash: 'aaaaaaaaaaaaaaaa', frameworkHash: '', energyYear: '2024', energyImportYear: '2023',
    });
    const b = deriveCountryIntelCacheKey({
      countryCode: 'FR', lang: 'en', isPremium: false,
      contextHash: 'bbbbbbbbbbbbbbbb', frameworkHash: '', energyYear: '2024', energyImportYear: '2023',
    });
    assert.equal(a, b, 'anon key must not vary with client context');
    assert.ok(a.startsWith('ci-sebuf:v13:FR:en:shared'), `anon key should use shared namespace, got ${a}`);
  });

  it('re-keys a brief when a NOTAM closes or reopens one of its airports', () => {
    const mk = (isPremium, airportTag) => deriveCountryIntelCacheKey({
      countryCode: 'SA', lang: 'en', isPremium, contextHash: 'base', frameworkHash: '', energyYear: '2024', energyImportYear: '2023', airportTag,
    });
    for (const premium of [false, true]) {
      assert.equal(mk(premium, ''), mk(premium, undefined), 'no NOTAM keeps the existing key');
      assert.notEqual(mk(premium, ''), mk(premium, 'OEJN:closed'));
      assert.notEqual(mk(premium, 'OEJN:closed'), mk(premium, 'OEJN:restricted'));
    }
  });

  it('re-keys a brief when a watched site\'s imagery change is confirmed', () => {
    const mk = (isPremium, imageryTag) => deriveCountryIntelCacheKey({
      countryCode: 'IR', lang: 'en', isPremium, contextHash: 'base', frameworkHash: '', energyYear: '2024', energyImportYear: '2023', imageryTag,
    });
    const now = Date.UTC(2026, 8, 21, 12);
    const natanz = siteOf('nuclear:natanz', 'Natanz Enrichment Facility');
    const tagOf = (tail) => confirmedFlagsTag(countryImageryFlagsFrom(watchedRead(rollupOf('IR', now, [{ site: natanz, flag: flagAfter(natanz.id, now, tail) }])), 'IR', now));
    assert.equal(tagOf(RAISED), '', 'a raised flag leaves the key alone');
    for (const premium of [false, true]) {
      assert.equal(mk(premium, tagOf(RAISED)), mk(premium, undefined));
      assert.notEqual(mk(premium, tagOf(CONFIRMED)), mk(premium, ''));
    }
  });

  it('anon key ignores framework hash (framework is premium-only input)', () => {
    const base = deriveCountryIntelCacheKey({
      countryCode: 'FR', lang: 'en', isPremium: false,
      contextHash: 'base', frameworkHash: '', energyYear: '', energyImportYear: '',
    });
    const withFw = deriveCountryIntelCacheKey({
      countryCode: 'FR', lang: 'en', isPremium: false,
      contextHash: 'base', frameworkHash: 'deadbeef', energyYear: '', energyImportYear: '',
    });
    assert.equal(base, withFw);
  });

  it('anon keys separate by country, lang, and energy data-year', () => {
    const mk = (countryCode, lang, energyYear, energyImportYear = '2023') => deriveCountryIntelCacheKey({
      countryCode, lang, isPremium: false, contextHash: 'base', frameworkHash: '', energyYear, energyImportYear,
    });
    assert.notEqual(mk('FR', 'en', '2024'), mk('DE', 'en', '2024'));
    assert.notEqual(mk('FR', 'en', '2024'), mk('FR', 'fr', '2024'));
    assert.notEqual(mk('FR', 'en', '2024'), mk('FR', 'en', '2023'));
    assert.notEqual(mk('FR', 'en', '2024', '2023'), mk('FR', 'en', '2024', '2022'));
  });

  it('premium callers keep per-context and per-framework keys', () => {
    const mk = (contextHash, frameworkHash) => deriveCountryIntelCacheKey({
      countryCode: 'FR', lang: 'en', isPremium: true, contextHash, frameworkHash, energyYear: '2024',
      energyImportYear: '2023',
    });
    assert.notEqual(mk('aaaaaaaaaaaaaaaa', ''), mk('bbbbbbbbbbbbbbbb', ''), 'premium context must personalize the key');
    assert.equal(mk('aaaaaaaaaaaaaaaa', ''), mk('aaaaaaaaaaaaaaaa', ''), 'same premium context must share the key');
    assert.notEqual(mk('aaaaaaaaaaaaaaaa', 'deadbeef'), mk('aaaaaaaaaaaaaaaa', ''), 'framework must personalize the key');
    assert.ok(mk('aaaaaaaaaaaaaaaa', '').startsWith('ci-sebuf:v14:FR:en:sources:aaaaaaaaaaaaaaaa'));
    assert.ok(!mk('aaaaaaaaaaaaaaaa', '').includes(':shared'));
  });

  it('retires premium entries made before context and source parsing agreed', () => {
    const options = { countryCode: 'FR', lang: 'en', isPremium: true, contextHash: 'abc', frameworkHash: '', energyYear: '2024', energyImportYear: '2023' };
    assert.equal(deriveCountryIntelCacheKey(options), 'ci-sebuf:v14:FR:en:sources:abc:e2024:i2023');
    assert.equal(deriveCountryIntelCacheKey({ ...options, frameworkHash: 'def' }), 'ci-sebuf:v14:FR:en:abc:def:e2024:i2023');
    assert.equal(deriveCountryIntelCacheKey({ ...options, lang: 'fr' }), 'ci-sebuf:v11:FR:fr:abc:e2024:i2023');
    assert.equal(deriveCountryIntelCacheKey({ ...options, lang: 'fr', frameworkHash: 'def' }), 'ci-sebuf:v11:FR:fr:abc:def:e2024:i2023');
    assert.equal(deriveCountryIntelCacheKey({ ...options, isPremium: false }), 'ci-sebuf:v13:FR:en:shared:e2024:i2023');
  });
});

describe('country relationship grounding generation namespace', () => {
  it('keeps anonymous generations stable while premium entries use the repaired namespace', () => {
    for (const isPremium of [false, true]) {
      const options = { countryCode: 'FR', lang: 'en', isPremium, contextHash: 'abc', frameworkHash: 'def', energyYear: '2024', energyImportYear: '2023' };
      const key = deriveCountryIntelCacheKey(options);
      assert.ok(key.startsWith(isPremium ? 'ci-sebuf:v14:FR:en:' : 'ci-sebuf:v13:FR:en:'));
      assert.equal(deriveCountryIntelCacheKey({ ...options, lang: 'fr' }), isPremium
        ? 'ci-sebuf:v11:FR:fr:abc:def:e2024:i2023'
        : 'ci-sebuf:v10:FR:fr:shared:e2024:i2023');
    }
  });
});

describe('shared country context from the news digest', () => {
  const digest = {
    categories: {
      politics: {
        items: [
          { title: 'France announces new energy plan', source: 'Reuters', link: 'https://example.com/fr-energy', pubDate: '2026-07-05T08:00:00.000Z' },
          { title: 'Unrelated market rally continues', source: 'Bloomberg', link: 'https://example.com/markets' },
        ],
      },
      conflict: {
        items: [
          { title: 'Strikes reported near France-Spain border corridor', source: 'AFP', link: 'https://example.com/border' },
        ],
      },
    },
  };

  it('filters digest items to the country and emits source lines + headlines', () => {
    const { contextSnapshot, sources } = buildSharedCountryContext(digest, 'FR');
    assert.ok(contextSnapshot.includes('France announces new energy plan'));
    assert.ok(contextSnapshot.includes('Source [1]:'), 'context should carry parseable source lines');
    assert.ok(!contextSnapshot.includes('Unrelated market rally'), 'non-matching items should be excluded when matches exist');
    assert.equal(sources.length, 2);
    assert.equal(sources[0].url, 'https://example.com/fr-energy');
    assert.equal(sources[0].publishedAt, '2026-07-05T08:00:00.000Z');
  });

  it('returns empty context when nothing mentions the country (no global fallback)', () => {
    // A brief grounded on top global items reads as a claim about the country
    // it never made; zero mentions must reach the handler's empty path.
    assert.deepEqual(buildSharedCountryContext(digest, 'JP'), { contextSnapshot: '', sources: [] });
  });

  it('drops sports items and returns empty context when they were the only mentions', () => {
    const sportsOnly = {
      items: [
        { title: 'Burkina Faso beat Mali 2-1 in AFCON qualifier', source: 'Wire', link: 'https://example.com/bf-afcon' },
        { title: 'Burkina Faso striker signs for French club', source: 'Wire', link: 'https://example.com/bf-striker' },
        { title: 'Unrelated market rally continues', source: 'Bloomberg', link: 'https://example.com/markets' },
      ],
    };
    assert.deepEqual(buildSharedCountryContext(sportsOnly, 'BF'), { contextSnapshot: '', sources: [] });
  });

  it('keeps relevant country items while filtering its sports items out of sources and headlines', () => {
    const mixed = {
      items: [
        { title: 'Burkina Faso beat Mali 2-1 in AFCON qualifier', source: 'Wire', link: 'https://example.com/bf-afcon' },
        { title: 'Burkina Faso junta extends transition by five years', source: 'Reuters', link: 'https://example.com/bf-junta' },
      ],
    };
    const { contextSnapshot, sources } = buildSharedCountryContext(mixed, 'BF');
    assert.deepEqual(sources.map((source) => source.url), ['https://example.com/bf-junta']);
    assert.ok(!contextSnapshot.includes('AFCON'), 'sports headline must not reach the Headlines block');
    assert.ok(contextSnapshot.includes('Source [1]: {"title":"Burkina Faso junta'));
  });

  it('returns empty context for an empty or malformed digest', () => {
    assert.deepEqual(buildSharedCountryContext(null, 'FR'), { contextSnapshot: '', sources: [] });
    assert.deepEqual(buildSharedCountryContext({ nope: true }, 'FR'), { contextSnapshot: '', sources: [] });
  });

  it('caps the context snapshot at 4000 chars', () => {
    const bigItems = Array.from({ length: 200 }, (_, i) => ({
      title: `France update ${i} ${'x'.repeat(120)}`,
      source: 'Wire',
      link: `https://example.com/${i}`,
    }));
    const { contextSnapshot } = buildSharedCountryContext({ items: bigItems }, 'FR');
    assert.ok(contextSnapshot.length <= 4000, `snapshot must stay bounded, got ${contextSnapshot.length}`);
  });
});

describe('shared country grounding', () => {
  // The matcher itself is covered in tests/country-mention.test.mjs; these
  // pin that the shared anonymous grounding routes through it.
  it('no longer sweeps unrelated items into stopword-code briefs', () => {
    const digest = {
      items: [
        { title: 'Markets rally in Europe on rate-cut hopes', source: 'Reuters', link: 'https://example.com/eu' },
        { title: 'India launches lunar mission', source: 'AFP', link: 'https://example.com/india' },
      ],
    };
    const { sources } = buildSharedCountryContext(digest, 'IN');
    assert.equal(sources.length, 1, 'only the India item should ground the IN brief');
    assert.equal(sources[0].url, 'https://example.com/india');
  });

  it('never grounds a country on a bare code that is someone else\'s acronym', () => {
    // The freeze published Australia's brief grounded on this headline (#7748).
    const digest = {
      items: [
        { title: 'Sudanese anti-war forces reject AU backing for El Burhan dialogue', source: 'Wire', link: 'https://example.com/au-sudan' },
        { title: 'Australian PM opens Canberra summit', source: 'Wire', link: 'https://example.com/australia' },
      ],
    };
    const { sources } = buildSharedCountryContext(digest, 'AU');
    assert.deepEqual(sources.map((source) => source.url), ['https://example.com/australia']);
  });

  it('does not let a snippet supply the country signal a headline lacks', () => {
    const digest = {
      items: [
        { title: 'Jordan Signs Book Deal With Major Publisher', snippet: 'US officials met on Friday.', source: 'Wire', link: 'https://example.com/person' },
        { title: 'Jordan Signs Film Deal With Major Studio', snippet: 'Israel officials met on Friday.', source: 'Wire', link: 'https://example.com/person-2' },
        { title: 'Flooding in Jordan', snippet: 'Water Levels Remain High', source: 'Wire', link: 'https://example.com/country' },
      ],
    };
    const { sources } = buildSharedCountryContext(digest, 'JO');
    assert.deepEqual(sources.map((source) => source.url), ['https://example.com/country']);
  });

  it('reaches a country through an alias or demonym the display name misses', () => {
    const digest = {
      items: [
        { title: 'UK inflation cools further', source: 'Wire', link: 'https://example.com/uk' },
        { title: 'Ethiopian Airlines adds routes', source: 'Wire', link: 'https://example.com/et' },
      ],
    };
    assert.deepEqual(buildSharedCountryContext(digest, 'GB').sources.map((source) => source.url), ['https://example.com/uk']);
    assert.deepEqual(buildSharedCountryContext(digest, 'ET').sources.map((source) => source.url), ['https://example.com/et']);
  });

  it('supplements digest grounding with fresh unserved alert-pool headlines while honoring revocations and deduplicating URLs', () => {
    const digest = {
      categories: {
        middleeast: {
          items: [
            { title: 'UAE port authority announces trade agreement', source: 'Reuters', link: 'https://example.com/uae-port' },
          ],
        },
      },
    };
    const alertPool = {
      generatedAt: Date.now(),
      items: [
        { title: 'UAE port authority duplicate wording from alert pool', source: 'Reuters', link: 'https://example.com/uae-port' },
        { title: 'UAE: 1 injured by falling debris in Abu Dhabi Sweihan', source: 'Gulf News', link: 'https://gulfnews.com/sweihan', publishedAt: Date.now() },
        { title: 'Revoked UAE headline', source: 'Wire', link: 'https://example.com/revoked-uae' },
        { title: 'UAE Premier League football match postponed', source: 'Wire', link: 'https://example.com/uae-sports' },
      ],
    };
    const { contextSnapshot, sources } = buildSharedCountryContext(
      digest,
      'AE',
      new Set(['https://example.com/revoked-uae']),
      alertPool,
    );
    const headlinesOf = (snapshot) => snapshot.split('Headlines:\n')[1] ?? '';
    assert.deepEqual(sources.map((s) => s.url), [
      'https://example.com/uae-port',
      'https://gulfnews.com/sweihan',
    ]);
    assert.ok(headlinesOf(contextSnapshot).includes('UAE port authority announces trade agreement'));
    assert.ok(!contextSnapshot.includes('duplicate wording from alert pool'));
    assert.ok(headlinesOf(contextSnapshot).includes('falling debris in Abu Dhabi Sweihan'));
    assert.ok(!contextSnapshot.includes('Revoked UAE headline'));
    assert.ok(!contextSnapshot.includes('football match'));

    const poolOnly = buildSharedCountryContext({ categories: {} }, 'AE', new Set(), alertPool);
    assert.deepEqual(poolOnly.sources.map((s) => s.url), [
      'https://example.com/uae-port',
      'https://gulfnews.com/sweihan',
      'https://example.com/revoked-uae',
    ]);

    const longDigestPad = 'regional infrastructure coordination and civil response updates '.repeat(14).trim();
    const crowdedDigest = {
      items: Array.from({ length: 16 }, (_, i) => ({
        title: `UAE routine headline ${i}: ${longDigestPad}`,
        source: 'Reuters',
        link: `https://example.com/uae-digest-${i}`,
      })),
    };
    const fivePool = {
      generatedAt: Date.now(),
      items: Array.from({ length: 5 }, (_, i) => ({
        title: `UAE alert-pool story ${i}: falling debris in Abu Dhabi Sweihan`,
        source: 'Gulf News',
        link: `https://gulfnews.com/sweihan-${i}`,
        publishedAt: Date.now(),
      })),
    };
    const crowded = buildSharedCountryContext(crowdedDigest, 'AE', new Set(['https://example.com/revoked-uae']), fivePool);
    assert.ok(crowded.sources.some((s) => s.url === 'https://gulfnews.com/sweihan-0'), 'alert-pool item must reach sources even when digest has >=15 items');
    const crowdedHeadlines = headlinesOf(crowded.contextSnapshot);
    for (let i = 0; i < 5; i += 1) {
      assert.ok(
        crowdedHeadlines.includes(`UAE alert-pool story ${i}: falling debris in Abu Dhabi Sweihan`),
        `reserved alert-pool headline ${i} must survive the 4000-char Headlines: snapshot even with 800-char digest titles`,
      );
    }

    const longUrlSlug = 'CBMilgFBVV95cUxOSU1wNnRrMERCQ1BwMktocnF4Z3hNcjR1Rl9Tbmo2TmtsUFoxemxDQlc4YnlvaU9sSERlSUZmN1BpWmNnUFZnWExldFpyM0o3SW9NR29vMG9BaE9BUU15bkhwNzlDdmdGRWh0NC16Q0NEVkVwNlZmdkE2ejhZNDRxcDlSNkJfM1R5RmRzU1ptMWJqNG9sWHc'.repeat(2);
    const longUrlDigest = {
      items: Array.from({ length: 15 }, (_, i) => ({
        title: `UAE routine headline ${i}: regional energy update`,
        source: 'Reuters',
        link: `https://news.google.com/rss/articles/${longUrlSlug}-${i}?oc=5`,
      })),
    };
    const longUrlPool = {
      generatedAt: Date.now(),
      items: Array.from({ length: 5 }, (_, i) => ({
        title: `UAE alert-pool story ${i}: falling debris in Abu Dhabi Sweihan`,
        source: 'Gulf News',
        link: `https://news.google.com/rss/articles/${longUrlSlug}-pool-${i}?oc=5`,
        publishedAt: Date.now(),
      })),
    };
    const longUrlCtx = buildSharedCountryContext(longUrlDigest, 'AE', new Set(), longUrlPool);
    assert.equal(longUrlCtx.sources.length, 6, 'returned sources array must still keep all 6 full URLs');
    assert.ok(longUrlCtx.sources.every((s) => s.url.includes(longUrlSlug)));
    const longUrlHeadlines = headlinesOf(longUrlCtx.contextSnapshot);
    for (let i = 0; i < 5; i += 1) {
      assert.ok(
        longUrlHeadlines.includes(`UAE alert-pool story ${i}: falling debris in Abu Dhabi Sweihan`),
        `reserved alert-pool headline ${i} must survive in Headlines: even when all 6 sources have 450-char Google News URLs`,
      );
    }

    const genericFirst = buildSharedCountryContext(
      { items: [{ title: 'Debris injures one resident in Sweihan', source: 'Wire', link: 'https://gulfnews.com/sweihan' }] },
      'AE',
      new Set(),
      { items: [{ title: 'UAE: Debris injures one resident in Sweihan', source: 'Gulf News', link: 'https://gulfnews.com/sweihan' }] },
    );
    assert.deepEqual(genericFirst.sources.map((s) => s.url), ['https://gulfnews.com/sweihan']);
    assert.ok(headlinesOf(genericFirst.contextSnapshot).includes('UAE: Debris injures one resident in Sweihan'));
  });
});

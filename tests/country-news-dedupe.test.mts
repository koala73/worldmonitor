import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  dedupeHeadlines,
  normalizeHeadlineKey,
} from '../src/components/CountryDeepDivePanel-news-utils.ts';
import { isCountryHeadline } from '../shared/country-headline-match.ts';
import type { NewsItem } from '../src/types/index.ts';

function h(
  title: string,
  source: string,
  pubDate: string = '2026-04-12T00:00:00Z',
  tier?: number,
): NewsItem {
  const item: NewsItem = {
    title,
    link: `https://example.com/${encodeURIComponent(title)}::${source}`,
    source,
    pubDate: new Date(pubDate),
    isAlert: false,
  } as NewsItem;
  if (typeof tier === 'number') item.tier = tier;
  return item;
}

describe('normalizeHeadlineKey', () => {
  it('produces identical keys for near-duplicate titles across punctuation and casing', () => {
    const a = normalizeHeadlineKey('Pentagon, FAA sign agreement on deploying anti-drone laser system near Mexico');
    const b = normalizeHeadlineKey('Pentagon FAA Sign Agreement On Deploying Anti Drone Laser System Near Mexico');
    assert.equal(a, b);
    assert.ok(a.length > 0);
  });

  it('strips diacritics so accented duplicates collapse', () => {
    const a = normalizeHeadlineKey('México reaches new trade pact');
    const b = normalizeHeadlineKey('Mexico reaches new trade pact');
    assert.equal(a, b);
  });

  it('returns empty string for titles with only short words (fallback handled by dedupeHeadlines)', () => {
    assert.equal(normalizeHeadlineKey('a of in'), '');
  });

  it('decodes HTML entities so encoded and plain titles normalize the same way', () => {
    const a = normalizeHeadlineKey('AT&amp;T announces new tower buildout');
    const b = normalizeHeadlineKey('AT&T announces new tower buildout');
    assert.equal(a, b);
  });
});

describe('dedupeHeadlines', () => {
  it('collapses same-story items from different sources and records every label', () => {
    const items = [
      h('Pentagon, FAA sign agreement on anti-drone laser system near Mexico', 'Military Times', '2026-04-12T00:00:00Z', 2),
      h('Pentagon FAA Sign Agreement on Anti-Drone Laser System Near Mexico', 'DefenseOne', '2026-04-12T00:00:00Z', 3),
      h('Unrelated headline about shipping delays in the Gulf', 'Reuters', '2026-04-12T00:00:00Z', 1),
    ];
    const out = dedupeHeadlines(items);
    assert.equal(out.length, 2);
    const primary = out[0]!;
    assert.equal(primary.item.source, 'Military Times');
    assert.deepEqual(primary.sources, ['Military Times', 'DefenseOne']);
    assert.deepEqual(out[1]!.sources, ['Reuters']);
  });

  it('does not count the same source twice', () => {
    const items = [
      h('Shared headline text here', 'SourceA'),
      h('Shared headline text here', 'SourceA'),
      h('Shared headline text here', 'SourceB'),
    ];
    const [only] = dedupeHeadlines(items);
    assert.deepEqual(only!.sources, ['SourceA', 'SourceB']);
  });

  it('never drops items whose normalized key is empty (two-letter-only titles)', () => {
    const items = [
      h('UK PM in US', 'BBC'),
      h('US-EU in talks', 'FT'),
    ];
    const out = dedupeHeadlines(items);
    assert.equal(out.length, 2);
    assert.equal(out[0]!.item.title, 'UK PM in US');
    assert.equal(out[1]!.item.title, 'US-EU in talks');
  });

  it('treats AT&T and AT&amp;T as the same story', () => {
    const items = [
      h('AT&T expands fiber rollout across the Southeast', 'Bloomberg'),
      h('AT&amp;T expands fiber rollout across the Southeast', 'SomeBlog'),
    ];
    const out = dedupeHeadlines(items);
    assert.equal(out.length, 1);
    assert.equal(out[0]!.sources.length, 2);
  });

  it('caller re-sort by primary positions the displayed card, not the first-seen duplicate', () => {
    // Repro: A and B are duplicates. A is newer + higher-severity + tier 4 (low quality),
    // B is older + lower-severity + tier 1 (Reuters). C is unrelated, medium severity.
    // dedupeHeadlines picks B (tier 1) as primary for the A/B group. The caller must re-sort
    // by the chosen primary's severity/time; otherwise the group stays anchored at A's
    // pre-dedupe position and slice(0, N) picks the wrong cards.
    type Sev = 'high' | 'medium' | 'low';
    const SEV: Record<Sev, number> = { low: 0, medium: 1, high: 2 };
    const mk = (title: string, source: string, t: string, tier: number, sev: Sev) => {
      const it = h(title, source, t, tier) as NewsItem & { __sev: Sev };
      it.__sev = sev;
      return it;
    };

    const A = mk('Sanctions package advances in Brussels', 'RandoBlog', '2026-04-12T12:00:00Z', 4, 'high');
    const B = mk('Sanctions package advances in Brussels', 'Reuters', '2026-04-12T09:00:00Z', 1, 'low');
    const C = mk('Shipping lanes reopen near Hormuz', 'AP', '2026-04-12T10:00:00Z', 1, 'medium');

    const compare = (a: NewsItem, b: NewsItem) => {
      const sa = SEV[(a as NewsItem & { __sev: Sev }).__sev];
      const sb = SEV[(b as NewsItem & { __sev: Sev }).__sev];
      if (sb !== sa) return sb - sa;
      return new Date(b.pubDate).getTime() - new Date(a.pubDate).getTime();
    };

    const sorted = [A, B, C].sort(compare);
    const deduped = dedupeHeadlines(sorted).sort((x, y) => compare(x.item, y.item));

    assert.equal(deduped.length, 2);
    // B (primary chosen for A/B group) is 'low', C is 'medium' — C must come first now.
    assert.equal(deduped[0]!.item.source, 'AP');
    assert.equal(deduped[1]!.item.source, 'Reuters');
    assert.deepEqual(deduped[1]!.sources, ['Reuters', 'RandoBlog']);
  });

  it('picks the highest-tier source as primary even when a lower-tier item appears first', () => {
    // Lower tier number = better source. T4 arrives first/newer, T1 arrives second/older.
    const items = [
      h('Sanctions package advances in Brussels against major bank', 'RandoBlog', '2026-04-12T12:00:00Z', 4),
      h('Sanctions package advances in Brussels against major bank', 'Reuters', '2026-04-12T09:00:00Z', 1),
    ];
    const out = dedupeHeadlines(items);
    assert.equal(out.length, 1);
    assert.equal(out[0]!.item.source, 'Reuters');
    assert.deepEqual(out[0]!.sources, ['Reuters', 'RandoBlog']);
  });
});

describe('headlines in other scripts', () => {
  // Each names its country in Latin letters, which is what brings it to the panel.
  const stories: [string, string, string, string][] = [
    ['Korean', 'AE', 'UAE 대통령, 다음 달 한국 방문', 'UAE, 석유 증산 결정'],
    ['Japanese', 'AE', 'UAE大統領が来月訪日へ', 'UAE、原油増産を決定'],
    ['Chinese', 'US', 'US Steel收购案获批', '法院驳回US Steel工会诉讼'],
    ['Russian', 'AE', 'Dubai Airports приостановил рейсы', 'Dubai Airports откроет новый терминал'],
    ['Arabic', 'AE', 'شركة Dubai Holding تعلن أرباحها', 'Dubai Holding تشتري فندقا في لندن'],
    ['Hebrew', 'IL', 'דובר IDF: תקיפה בצפון', 'חקירה חדשה ב-IDF'],
    ['Thai', 'AE', 'UAE ประกาศเพิ่มการผลิตน้ำมัน', 'ประธานาธิบดี UAE เยือนไทย'],
  ];

  for (const [language, code, first, second] of stories) {
    it(`keeps two ${language} stories about one country apart`, () => {
      for (const title of [first, second]) assert.ok(isCountryHeadline(title, '', code), title);
      const out = dedupeHeadlines([h(first, 'SourceA'), h(second, 'SourceB')]);
      assert.deepEqual(out.map((row) => row.sources), [['SourceA'], ['SourceB']]);
    });
  }

  it('still collapses copies that differ in punctuation, spacing, case, accents, vowel signs or escaping', () => {
    const copies: [string, string][] = [
      ['UAE, 석유 증산 결정', 'UAE 석유 증산 결정'.normalize('NFD')],
      ['US Steel收购案获批', '「US Steel」 收购案获批！'],
      ['⚡️Dubai Airports приостановил все полёты', 'DUBAI AIRPORTS приостановил все полеты'],
      ['UAE 원전 수출 계약', 'UAE 원전수출 계약'],
      ['UAE原油增产，计划获批', 'UAE原油增产计划获批'],
      ['Dubai Holding تُعلن أرباحَها', 'Dubai Holding تعلن ارباحها'],
      ['דובר IDF: שָׁלוֹם בצפון', 'דובר IDF: שלום בצפון'],
      ['UAE 보안 &amp;lt;script&amp;gt; 취약점 &amp;#39;발견&amp;#39;', 'UAE 보안 &lt;script&gt; 취약점 &#39;발견&#39;'],
    ];
    for (const [a, b] of copies) assert.equal(dedupeHeadlines([h(a, 'SourceA'), h(b, 'SourceB')]).length, 1, a);
  });

  it('never collapses headlines that the a-z words or the full title tell apart', () => {
    const pairs: [string, string][] = [
      [
        'UAE 항공사, 두바이 에어쇼 첫날 대규모 여객기 구매 계약 체결 발표 Boeing 777',
        'UAE 항공사, 두바이 에어쇼 첫날 대규모 여객기 구매 계약 체결 발표 Airbus A350',
      ],
      ['UK: 2 הרוגים בלונדון', 'UK: 5 הרוגים בלונדון'],
      ['UAE 2명 사망', 'UAE 5명 사망'],
      ['UAE, 이란 공격', '이란, UAE 공격'],
      ['UAE、ホール建設', 'UAE、ボール建設'],
    ];
    for (const [a, b] of pairs) assert.equal(dedupeHeadlines([h(a, 'SourceA'), h(b, 'SourceB')]).length, 2, a);
  });

  it('does not take an English headline with a Greek letter for one of them', () => {
    assert.equal(normalizeHeadlineKey('COVID β variant spreads'), 'covid variant spreads');
  });
});

describe('dedupeHeadlines sources feed a publisher-family count (#6428, #6419)', () => {
  it('lists every distinct label, primary first', () => {
    const items = [
      h('Sanctions package advances in Brussels against major bank', 'RandoBlog', '2026-04-12T12:00:00Z', 4),
      h('Sanctions package advances in Brussels against major bank', 'Reuters US', '2026-04-12T11:00:00Z', 1),
      h('Sanctions package advances in Brussels against major bank', 'Reuters World', '2026-04-12T09:00:00Z', 1),
      h('Sanctions package advances in Brussels against major bank', 'RandoBlog', '2026-04-12T08:00:00Z', 4),
    ];
    const [only] = dedupeHeadlines(items);
    assert.equal(only!.item.source, 'Reuters US');
    assert.deepEqual(only!.sources, ['Reuters US', 'RandoBlog', 'Reuters World']);
  });

  it('a lone item carries its own label', () => {
    const [only] = dedupeHeadlines([h('Shipping lanes reopen near Hormuz strait', 'AP News')]);
    assert.deepEqual(only!.sources, ['AP News']);
  });

  it('keeps a fresh copy over a stale higher-tier copy when given a freshness rule', () => {
    const stale = h('Border ceasefire talks resume in Geneva', 'Reuters', '2026-04-07T00:00:00Z', 1);
    const fresh = h('Border ceasefire talks resume in Geneva', 'France 24', '2026-04-12T00:00:00Z', 2);
    const freshTierOne = h('Border ceasefire talks resume in Geneva', 'AP', '2026-04-11T12:00:00Z', 1);
    const isFresh = (item: NewsItem) => item.pubDate.getTime() >= Date.parse('2026-04-11T00:00:00Z');
    assert.equal(dedupeHeadlines([stale, fresh], undefined, isFresh)[0]!.item.source, 'France 24');
    assert.equal(dedupeHeadlines([stale, fresh, freshTierOne], undefined, isFresh)[0]!.item.source, 'AP',
      'among fresh copies the tier still decides');
  });

  it('does not let a copy with no publication date win the date tie-break', () => {
    const dated = h('Border ceasefire talks resume in Geneva', 'Reuters', '2026-04-11T00:00:00Z', 1);
    const undated = { ...h('Border ceasefire talks resume in Geneva', 'AP', '2026-04-12T00:00:00Z', 1), pubDateMissing: true };
    assert.equal(dedupeHeadlines([undated, dated])[0]!.item.source, 'Reuters');
  });
});

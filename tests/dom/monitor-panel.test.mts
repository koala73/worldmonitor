import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { keywordMatcher, MonitorPanel } from '@/components/MonitorPanel';
import type { Monitor, NewsItem } from '@/types';
import { initTestI18n } from './helpers/i18n.mts';

const panels: MonitorPanel[] = [];
const savedMonitors: Monitor[] = [
  { id: 'strait', keywords: ['taiwan', 'strait'], color: '#ff0000' },
  { id: 'shipping', keywords: ['shipping'], color: '#00ff00' },
];

beforeAll(initTestI18n);

afterEach(() => {
  for (const panel of panels.splice(0)) {
    panel.destroy();
    panel.getElement().remove();
  }
});

function createPanel(monitors: Monitor[] = savedMonitors): MonitorPanel {
  const panel = new MonitorPanel(structuredClone(monitors));
  panels.push(panel);
  return panel;
}

function tags(panel: MonitorPanel): string[] {
  return Array.from(panel.getElement().querySelectorAll('.monitor-tag'), tag => tag.textContent ?? '');
}

describe('monitor panel DOM ownership', () => {
  it('renders saved keywords before connection and retains them on mount', () => {
    const panel = createPanel();
    const element = panel.getElement();
    expect(element.isConnected).toBe(false);
    expect(tags(panel)).toEqual(['taiwan, strait×', 'shipping×']);

    document.body.append(element);
    panel.notifyConnected();
    expect(tags(panel)).toEqual(['taiwan, strait×', 'shipping×']);
  });

  it('renders replacement monitors and queued results while detached', () => {
    const panel = createPanel([]);
    panel.setMonitors(structuredClone(savedMonitors));
    const news: NewsItem = {
      source: 'Test Wire', title: 'Shipping through the Taiwan Strait',
      link: 'https://example.com/strait', pubDate: new Date(), isAlert: false,
    };
    panel.renderResults([news]);
    document.body.append(panel.getElement());
    panel.notifyConnected();

    expect(tags(panel)).toEqual(['taiwan, strait×', 'shipping×']);
    expect(panel.getElement().querySelectorAll('#monitorsResults .item-title')).toHaveLength(1);
    expect(panel.getElement().querySelector('.item-title')?.textContent).toBe(news.title);
  });

  it('keeps edits and results within their panel instance', () => {
    const first = createPanel();
    const second = createPanel([]);
    document.body.append(first.getElement(), second.getElement());
    first.notifyConnected();
    second.notifyConnected();

    const input = second.getElement().querySelector<HTMLInputElement>('.monitor-input')!;
    input.value = 'energy';
    second.getElement().querySelector<HTMLButtonElement>('.monitor-add-btn')!.click();
    expect(second.getMonitors().map(monitor => monitor.keywords)).toEqual([['energy']]);
    expect(input.value).toBe('');
    expect(tags(second)).toEqual(['energy×']);
    expect(tags(first)).toEqual(['taiwan, strait×', 'shipping×']);

    second.renderResults([]);
    expect(second.getElement().querySelector('#monitorsResults')?.textContent).toContain('No matches');
    expect(first.getElement().querySelector('#monitorsResults')?.textContent).toBe('');

    second.getElement().querySelector<HTMLElement>('.monitor-tag-remove')!.click();
    expect(tags(second)).toEqual([]);
    expect(first.getMonitors()).toEqual(savedMonitors);
  });
});

describe('monitor input', () => {
  function add(panel: MonitorPanel, text: string): HTMLInputElement {
    const input = panel.getElement().querySelector<HTMLInputElement>('.monitor-input')!;
    input.value = text;
    panel.getElement().querySelector<HTMLButtonElement>('.monitor-add-btn')!.click();
    return input;
  }
  const alert = (panel: MonitorPanel) => panel.getElement().querySelector('[role="alert"]')?.textContent ?? '';

  it('drops the blanks between commas instead of saving a keyword that matches everything', () => {
    const panel = createPanel([]);
    add(panel, ', ,');
    expect(panel.getMonitors()).toEqual([]);
    add(panel, 'oil, , gas,');
    expect(panel.getMonitors().map(monitor => monitor.keywords)).toEqual([['oil', 'gas']]);
  });

  it('matches nothing for a blank keyword saved before blanks were dropped', () => {
    const panel = createPanel([{ id: 'blank', keywords: ['', 'oil'], color: '#ff0000' }]);
    panel.renderResults(['Port strike ends', 'Oil rises'].map((title, index) => ({
      source: 'Test Wire', title, link: `https://example.com/${index}`, pubDate: new Date(), isAlert: false,
    })));
    expect(Array.from(panel.getElement().querySelectorAll('.item-title'), item => item.textContent)).toEqual(['Oil rises']);
    expect(tags(panel)).toEqual(['oil×']);
  });

  it('adds the same keywords once', () => {
    const panel = createPanel([]);
    add(panel, 'oil, Gas, oil');
    const input = add(panel, 'gas,oil');
    expect(panel.getMonitors().map(monitor => monitor.keywords)).toEqual([['oil', 'gas']]);
    expect(input.value).toBe('');
  });

  it('adds a different monitor beside one saved with a repeated keyword', () => {
    const panel = createPanel([{ id: 'old', keywords: ['oil', 'oil'], color: '#ff0000' }]);
    add(panel, 'oil');
    add(panel, 'oil, gas');
    expect(panel.getMonitors().map(monitor => monitor.keywords)).toEqual([['oil', 'oil'], ['oil', 'gas']]);
  });

  it('saves a refused monitor when it is entered again', () => {
    const panel = createPanel([]);
    let saved = false;
    const writes: number[] = [];
    panel.onChanged((monitors) => { writes.push(monitors.length); return saved; });
    add(panel, 'oil');
    saved = true;
    add(panel, 'oil');
    expect(alert(panel)).toBe('');
    add(panel, 'oil');
    expect(writes).toEqual([1, 1]);
  });

  it('limits how much can be pasted', () => {
    const input = createPanel([]).getElement().querySelector<HTMLInputElement>('.monitor-input')!;
    expect(input.maxLength).toBeGreaterThan(0);
    expect(input.maxLength).toBeLessThanOrEqual(500);
  });

  it('says when a change was not saved, until one is', () => {
    const panel = createPanel([]);
    let saved = false;
    panel.onChanged(() => saved);
    expect(panel.hasUnsavedChanges()).toBe(false);
    add(panel, 'oil');
    expect(alert(panel)).toContain("Couldn't save");
    expect(panel.hasUnsavedChanges()).toBe(true);
    saved = true;
    add(panel, 'gas');
    expect(alert(panel)).toBe('');
    expect(panel.hasUnsavedChanges()).toBe(false);
  });
});

describe('monitor keyword matching', () => {
  function matchedTitles(keywords: string[], titles: string[]): string[] {
    const panel = createPanel([{ id: 'watch', keywords, color: '#ff0000' }]);
    document.body.append(panel.getElement());
    panel.notifyConnected();
    panel.renderResults(titles.map((title, index) => ({
      source: 'Test Wire', title, link: `https://example.com/${index}`, pubDate: new Date(), isAlert: false,
    })));
    return Array.from(panel.getElement().querySelectorAll('#monitorsResults .item-title'), item => item.textContent ?? '');
  }

  it('matches whole words in scripts beyond ASCII', () => {
    expect(matchedTitles(['россия'], ['Россия и Украина начали переговоры'])).toEqual(['Россия и Украина начали переговоры']);
    expect(matchedTitles(['ελλάδα'], ['Η Ελλάδα στέλνει φρεγάτα'])).toEqual(['Η Ελλάδα στέλνει φρεγάτα']);
    expect(matchedTitles(['بيروت'], ['غارات على بيروت'])).toEqual(['غارات على بيروت']);
    expect(matchedTitles(['bogotá'], ['Protests spread in Bogotá'])).toEqual(['Protests spread in Bogotá']);
  });

  it('matches keywords inside text written without spaces between words', () => {
    expect(matchedTitles(['台湾'], ['台湾周辺で中国軍が演習'])).toEqual(['台湾周辺で中国軍が演習']);
    expect(matchedTitles(['북한'], ['북한이 탄도미사일 발사'])).toEqual(['북한이 탄도미사일 발사']);
    expect(matchedTitles(['g7'], ['G7サミットが開幕'])).toEqual(['G7サミットが開幕']);
  });

  it('keeps word boundaries at each spaced-script end of mixed-script keywords', () => {
    expect(matchedTitles(['中国 AI'], ['中国 airline expands', '中国 AI summit'])).toEqual(['中国 AI summit']);
    expect(matchedTitles(['AI 中国'], ['Thai 中国 agreement', 'AI 中国 summit'])).toEqual(['AI 中国 summit']);
    expect(matchedTitles(['AI中国AI'], ['Thai中国airline', 'AI中国AI summit'])).toEqual(['AI中国AI summit']);
    expect(matchedTitles(['中国AI'], ['中国airline', '中国AIサミット'])).toEqual(['中国AIサミット']);
    expect(matchedTitles(['AI中国'], ['Thai中国', 'サミットAI中国'])).toEqual(['サミットAI中国']);
  });

  it('matches whole words where RegExp rejects lookbehind, as Safari before 16.4 does', () => {
    const NativeRegExp = globalThis.RegExp;
    globalThis.RegExp = new Proxy(NativeRegExp, {
      construct(target, args) {
        const pattern = args[0] instanceof NativeRegExp ? args[0].source : String(args[0]);
        if (/\(\?<[=!]/.test(pattern)) throw new SyntaxError('Invalid regular expression: invalid group specifier name');
        return Reflect.construct(target, args);
      },
    });
    try {
      expect(matchedTitles(['россия'], ['Россия и Украина', 'Белоруссия молчит'])).toEqual(['Россия и Украина']);
      expect(matchedTitles(['ai'], ['Train strike ends', 'New AI rules', 'Thai AI summit'])).toEqual(['New AI rules', 'Thai AI summit']);
      expect(matchedTitles(['中国 AI'], ['中国 airline expands', '中国 AI summit'])).toEqual(['中国 AI summit']);
      expect(matchedTitles(['g7'], ['G7サミットが開幕'])).toEqual(['G7サミットが開幕']);
    } finally {
      globalThis.RegExp = NativeRegExp;
    }
  });

  it('still rejects a keyword that is only part of a longer word', () => {
    expect(matchedTitles(['ai'], ['Train strike ends'])).toEqual([]);
    expect(matchedTitles(['мир'], ['Мирный договор подписан'])).toEqual([]);
  });

  it('matches keywords that appear only in the article description', () => {
    const panel = createPanel([{ id: 'watch', keywords: ['hormuz'], color: '#ff0000' }]);
    document.body.append(panel.getElement());
    panel.notifyConnected();
    panel.renderResults([
      {
        source: 'Test Wire', title: 'Tanker traffic slows', link: 'https://example.com/0', pubDate: new Date(), isAlert: false,
        snippet: 'Insurers raise war-risk premiums for ships crossing the Strait of Hormuz.',
      },
      {
        source: 'Test Wire', title: 'Port strike ends', link: 'https://example.com/1', pubDate: new Date(), isAlert: false,
        snippet: 'Dock workers return after a two-day walkout.',
      },
    ]);
    const titles = Array.from(panel.getElement().querySelectorAll('#monitorsResults .item-title'), item => item.textContent ?? '');
    expect(titles).toEqual(['Tanker traffic slows']);
  });
});

describe('monitor keyword matching cost', () => {
  // The matcher before text search was added: one compiled pattern per keyword.
  const unspaced = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\p{Script=Thai}\\p{Script=Lao}\\p{Script=Khmer}\\p{Script=Myanmar}';
  const unspacedScript = new RegExp(`[${unspaced}]`, 'u');
  function referencePattern(keyword: string): RegExp {
    const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const characters = Array.from(keyword);
    const start = unspacedScript.test(characters[0] ?? '') ? '' : `(?:^|(?:[${unspaced}]|[^\\p{L}\\p{M}\\p{N}_]))`;
    const end = unspacedScript.test(characters[characters.length - 1] ?? '') ? '' : `(?!(?![${unspaced}])[\\p{L}\\p{M}\\p{N}_])`;
    return new RegExp(`${start}${escaped}${end}`, 'iu');
  }

  async function withRegExpHook(onBuild: (source: string, flags: string) => void, run: () => unknown): Promise<void> {
    const NativeRegExp = globalThis.RegExp;
    globalThis.RegExp = new Proxy(NativeRegExp, {
      construct(target, args) {
        onBuild(args[0] instanceof NativeRegExp ? args[0].source : String(args[0]), String(args[1] ?? ''));
        return Reflect.construct(target, args);
      },
    });
    try {
      await run();
    } finally {
      globalThis.RegExp = NativeRegExp;
    }
  }

  async function keywordPatternsBuilt(run: () => unknown): Promise<number> {
    let built = 0;
    await withRegExpHook((_source, flags) => { if (flags === 'iu') built += 1; }, run);
    return built;
  }

  // Recorded headlines.
  const headlines = [
    "Reuters: Sheikh Hasina, Bangladesh's ousted PM, plans to return home despite death sentence",
    'U.S. military says no major long-range attacks reported during Ukraine ceasefire',
    "بعد مواجهات ليلية... مناصرو 'حزب الله' يصعّدون تحرّكاتهم ويغلقون مداخل مطار بيروت (فيديو)",
    'قطع طريق مطار بيروت يربك المسافرين... فهل تأثرت مواعيد الرحلات؟',
    'Größter Ebola-Ausbruch in der Demokratischen Republik Kongo',
    'DHB-Frauen im EM-Halbfinale - Streit um weiße Hosen bei Menstruation',
    'ふたのある側溝で発見の3歳児が死亡　新潟で雪遊び中に行方不明',
    'Kyiv hit by missile attack after Christmas ceasefire ends - NHKニュース',
    '【金十数据】波兰国防部长：一架俄罗斯伊尔-20（Il-20）侦察机在莱巴（Łeba）以北140公里处被拦截。',
    '【美国-伊朗对抗向伊拉克延伸，“真主旅”威胁总理关联企业】金十数据12月26日讯',
    "South Korea's Gas Stations Hit 27-Year Low as Closures Accelerate - 조선일보",
    'Ο σφαγέας των Καλαβρύτων Καρλ φον Λε Σουίρ δεν είναι πια «ήρωας»',
    '🏍 Реактивний БпЛА курсом на Київ зі сходу.',
  ];

  it('builds no pattern per keyword for plain text', async () => {
    const monitors = ['ukraine', 'oil', 'kongo', 'بيروت', '波兰', 'київ', 'ceasefire', 'καλαβρύτων', 'ήρωας']
      .map((keyword, index) => ({ id: String(index), keywords: [keyword, `${keyword} missing`], color: '#ff0000' }));
    const panel = createPanel(monitors);
    // A long s, a final sigma and a snippet cut inside an emoji are still plain text.
    const titles = [...headlines, 'Congreſs votes on Ukraine', 'Oil rises \ud83d'];
    const news = titles.map((title, index) => ({
      source: 'Test Wire', title, link: `https://example.com/${index}`, pubDate: new Date(), isAlert: false,
    }));
    expect(await keywordPatternsBuilt(() => panel.renderResults(news))).toBe(0);
    expect(panel.getElement().querySelectorAll('#monitorsResults .item-title').length).toBeGreaterThan(4);
  });

  it('gives the same answer as one pattern per keyword', () => {
    const cores = [
      'oil', 'café', 'cafe\u0301', 'straße', 'οδός', 'οδοσ', 'i̇stanbul', 'istanbul', 'ſtrike', 'strike', '🚀', '🇺🇸', '𝒜',
      'بيروت', 'القُدس', '北京', 'ニュース', 'ひらがな', '북한', 'ไทย', 'g7', 'g7サミット', '中国ai', '3', 'a_b', '_',
      'c++', '.net', 'u.s.', 'at&t', 's&p 500', '(oil)', '\\d', 'red  sea', '-', 'aa', 'long '.repeat(400).trim(),
    ];
    const neighbours = ['', ' ', 'a', 'é', '\u0301', '7', '_', '.', '🚀', '𝒜', '中', 'ン', '한', 'ไ', 'ب', 'ß', 'ſ', 'ς', '\ud83d', '\ude80'];
    const texts = [
      '', ' ', ...headlines.map(title => `${title} `),
      ...cores.flatMap(core => neighbours.flatMap(near => [`${near}${core}`, `${core}${near}`, `x${core} ${near}${core}${near}`])),
      'oiloil oil', 'aaa aa', 'K\u212a ΟΔΟΣ ΑΣ. İSTANBUL STRASSE ẞ',
    ].map(text => text.toLowerCase());
    const headlineWords = new Set(headlines.flatMap(title => title.toLowerCase().split(/\s+/)));
    const keywords = [
      '', ' ', '  oil ', 'Oil', 'İstanbul', 'ẞ', 'ΟΔΟΣ', '\ud83d', '\ude80', ...cores,
      ...Array.from(headlineWords, word => word.replace(/^\p{P}+|\p{P}+$/gu, '')),
    ];
    const matchers = texts.map(keywordMatcher);
    const different: string[] = [];
    let matches = 0;
    for (const keyword of keywords) {
      const reference = referencePattern(keyword);
      texts.forEach((text, index) => {
        const expected = reference.test(text);
        if (expected) matches += 1;
        if (matchers[index]!(keyword) !== expected) different.push(`${JSON.stringify(keyword)} in ${JSON.stringify(text)}`);
      });
    }
    expect(different).toEqual([]);
    expect(matches).toBeGreaterThan(5_000);
  });

  it('uses the pattern for keywords and text a plain search cannot decide', async () => {
    for (const [text, keyword] of [['oil', ''], ['oil', 'Oil'], ['a\ud83d', '\ud83d'], ['\ufb05', '\ufb06'], ['\ufb06', '\ufb05'], ['\u0390', '\u1fd3']]) {
      expect(await keywordPatternsBuilt(() => keywordMatcher(text!)(keyword!)), `${keyword} in ${text}`).toBe(1);
    }
  });

  it('agrees with the pattern on every pair of lowercase letters that the engine treats as equal', () => {
    // Letters that change under some case mapping; no other character has a case variant.
    const cased: string[] = [];
    for (let code = 0; code <= 0x10ffff; code += 1) {
      if (code >= 0xd800 && code <= 0xdfff) continue;
      const character = String.fromCodePoint(code);
      if (character.toLowerCase() === character && (character.toUpperCase() !== character || /\p{CWCF}/u.test(character))) cased.push(character);
    }
    const all = cased.join('');
    let pairs = 0;
    const different: string[] = [];
    for (const character of cased) {
      for (const variant of all.match(new RegExp(character, 'giu')) ?? []) {
        if (variant === character) continue;
        pairs += 1;
        // The pair as a match, and as the neighbour of a match.
        for (const [text, keyword] of [[variant, character], [`${variant}x`, 'x'], [`${variant} oil${variant}`, `${character} oil${character}`]]) {
          if (keywordMatcher(text!)(keyword!) !== referencePattern(keyword!).test(text!)) different.push(`${keyword} in ${text}`);
        }
      }
    }
    expect(different).toEqual([]);
    expect(pairs).toBeGreaterThan(40);
  });

  it('builds its shared patterns without lookbehind', async () => {
    const sources: string[] = [];
    vi.resetModules();
    await withRegExpHook(source => sources.push(source), async () => {
      const fresh = await import('@/components/MonitorPanel');
      expect(fresh.keywordMatcher('train ai')('ai')).toBe(true);
    });
    expect(sources.some(source => source.includes('Script=Han') && source.endsWith('$'))).toBe(true);
    expect(sources.filter(source => /\(\?<[=!]/.test(source))).toEqual([]);
  });
});

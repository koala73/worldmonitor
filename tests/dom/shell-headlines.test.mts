/**
 * World News is the first dashboard panel (#11588), so its rows are the LCP
 * element on phones. The entry script asks the digest for that one category
 * and paints the rows into the boot skeleton, then into the deferred panel
 * shell, before the App chunk and the whole digest arrive.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { variant, desktop } = vi.hoisted(() => ({
  variant: { value: 'full' },
  desktop: { value: false },
}));

vi.mock('@/config/variant', () => ({
  get SITE_VARIANT() { return variant.value; },
}));
vi.mock('@/services/runtime', () => ({
  isDesktopRuntime: () => desktop.value,
  toApiUrl: (path: string) => `https://api.worldmonitor.app${path}`,
}));

import {
  DISABLED_FEEDS_STORAGE_KEY,
  firstVisitWorldNewsSources,
  fillDeferredHeadlines,
  paintShellHeadlines,
  resetShellHeadlinesForTests,
  setShellHeadlinesExpected,
  shellHeadlinesFromDigest,
} from '@/bootstrap/shell-headlines';
import { paintShellWorldBrief } from '@/bootstrap/shell-world-brief';
import {
  DIGEST_UI_LANGUAGES,
  EXPLICIT_LANGUAGE_STORAGE_KEY,
  FIRST_HEADLINES_CATEGORY,
  firstHeadlinesUrl,
  initialDigestLanguage,
  primedFirstHeadlines,
  primeFirstHeadlines,
  resetFirstHeadlinesForTests,
} from '@/services/first-headlines-prefetch';
import { isPublicSharedRpcRequest } from '@/shared/public-rpc-cache';
import { STORAGE_KEYS } from '@/config/variants/base';
import { FREE_MAX_SOURCES } from '@/config/panels';
import {
  computeDefaultDisabledSources,
  FEEDS_META,
  FREE_CAP_PROTECTED_SOURCES,
  getLocaleBoostedSources,
  getStrategicDefaultSources,
  INTEL_SOURCES_META,
} from '@/config/feeds-meta';
import { selectSourcesUnderCap } from '@/services/source-cap';
import { EXPLICIT_LOCALE_KEY } from '@/utils/i18n-url';

const ROOT = resolve(__dirname, '../..');
const INDEX_HTML = readFileSync(resolve(ROOT, 'index.html'), 'utf8');

function mountShippedSkeleton(): void {
  const app = INDEX_HTML.match(/<div id="app">[\s\S]*?<\/div>\s*<aside id="country-deep-dive-panel"/);
  if (!app) throw new Error('index.html skeleton not found');
  document.body.innerHTML = app[0].replace(/<aside id="country-deep-dive-panel"$/, '');
}

function mountDeferredShell(): HTMLElement {
  document.body.innerHTML = '<div id="app"><div class="panel" data-panel="politics" data-deferred-panel="true">'
    + '<div class="panel-content panel-deferred-content"><div class="skeleton-line"></div></div></div></div>';
  return document.querySelector<HTMLElement>('.panel')!;
}

const skeletonPanels = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('.skeleton-grid .skeleton-panel')];
const titles = (root: ParentNode = document): string[] =>
  [...root.querySelectorAll('.item-title')].map((el) => el.textContent ?? '');

const item = (source: string, title: string, importanceScore: number, publishedAt = 1_000, snippet = '') =>
  ({ source, title, importanceScore, publishedAt, snippet, link: 'https://example.com/a' });

const digest = (items: unknown[]) => ({ categories: { politics: { items } }, feedStatuses: {}, generatedAt: 'now' });

const SAMPLE = digest([
  item('Guardian World', 'Second by importance', 60),
  item('AP News', 'Top story', 90, 1_000, 'Details of the top story.'),
  item('BBC World', 'Older tie', 40, 1_000),
  item('BBC World', 'Newer tie', 40, 2_000),
]);

beforeEach(() => {
  variant.value = 'full';
  desktop.value = false;
  localStorage.clear();
  resetFirstHeadlinesForTests();
  resetShellHeadlinesForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('shellHeadlinesFromDigest', () => {
  it('orders rows as NewsPanel does: importance, then recency', () => {
    expect(shellHeadlinesFromDigest(SAMPLE, 'politics').map((row) => row.title))
      .toEqual(['Top story', 'Second by importance', 'Newer tie', 'Older tie']);
  });

  it('orders rows by recency alone for a visitor who chose "newest"', () => {
    expect(shellHeadlinesFromDigest(SAMPLE, 'politics', true).map((row) => row.title)[0]).toBe('Newer tie');
  });

  it('drops rows without a title or a source and tolerates a malformed payload', () => {
    const rows = shellHeadlinesFromDigest(digest([null, { title: 'No source' }, { source: 'BBC World', title: '  ' }, item('BBC World', 'Kept', 1)]), 'politics');
    expect(rows.map((row) => row.title)).toEqual(['Kept']);
    for (const payload of [null, 'text', {}, { categories: null }, { categories: { politics: { items: 'x' } } }]) {
      expect(shellHeadlinesFromDigest(payload, 'politics')).toEqual([]);
    }
    expect(shellHeadlinesFromDigest(SAMPLE, 'tech')).toEqual([]);
  });
});

const browserLanguage = (language: string) =>
  vi.stubGlobal('navigator', { languages: [language], language, onLine: true });

describe('paintShellHeadlines in the boot skeleton', () => {
  beforeEach(() => {
    mountShippedSkeleton();
    // A first visit narrows the rows to its default sources (covered below).
    localStorage.setItem(DISABLED_FEEDS_STORAGE_KEY, '[]');
  });

  it('fills the first skeleton panel with World News rows in the NewsPanel row markup', () => {
    expect(paintShellHeadlines(document, shellHeadlinesFromDigest(SAMPLE, 'politics'), 'politics')).toBe(true);
    const panel = skeletonPanels()[0]!;
    expect(panel.hasAttribute('data-shell-headlines')).toBe(true);
    expect(panel.querySelector('.skeleton-panel-title')?.textContent).toBe('World News');
    expect(panel.querySelectorAll('.skeleton-line')).toHaveLength(0);
    expect(titles(panel)).toEqual(['Top story', 'Second by importance', 'Newer tie', 'Older tie']);
    const first = panel.querySelector('.item')!;
    expect(first.querySelector('.item-source')?.textContent).toBe('AP News');
    expect(first.querySelector('.item-snippet')?.textContent).toBe('Details of the top story.');
    expect(panel.querySelectorAll('a, button')).toHaveLength(0);
  });

  it('shows at most six rows and cuts a long snippet at a word', () => {
    const many = Array.from({ length: 12 }, (_, i) => item('BBC World', `Story ${i}`, 100 - i, 1_000, 'word '.repeat(80)));
    paintShellHeadlines(document, shellHeadlinesFromDigest(digest(many), 'politics'), 'politics');
    expect(titles()).toHaveLength(6);
    const snippet = document.querySelector('.item-snippet')!.textContent!;
    expect(snippet.length).toBeLessThanOrEqual(201);
    expect(snippet.endsWith('word…')).toBe(true);
  });

  it('renders feed text as text, never markup', () => {
    const hostile = digest([item('<b>src</b>', '<img src=x onerror=alert(1)>', 1, 1_000, '<script>alert(1)</script>')]);
    paintShellHeadlines(document, shellHeadlinesFromDigest(hostile, 'politics'), 'politics');
    const panel = skeletonPanels()[0]!;
    expect(panel.querySelector('img, script, b')).toBeNull();
    expect(titles(panel)).toEqual(['<img src=x onerror=alert(1)>']);
  });

  it('applies the source choice a returning visitor has in storage', () => {
    localStorage.setItem(DISABLED_FEEDS_STORAGE_KEY, JSON.stringify(['AP News', 'Guardian World']));
    paintShellHeadlines(document, shellHeadlinesFromDigest(SAMPLE, 'politics'), 'politics');
    expect(titles()).toEqual(['Newer tie', 'Older tie']);
  });

  it('shows a new visitor the sources the app will leave on', () => {
    localStorage.clear();
    browserLanguage('en-GB');
    paintShellHeadlines(document, shellHeadlinesFromDigest(SAMPLE, 'politics'), 'politics');
    expect(titles()).toEqual(['Second by importance', 'Newer tie', 'Older tie']);
  });

  it('knows the sources a new free visitor is left with, in every language', () => {
    // What the App leaves a new profile with: the default disabled set, the
    // visitor's language boost taken out of it (App constructor), then the
    // free-tier cap with those sources protected (reconcileSourceLimitForTier).
    for (const language of [...DIGEST_UI_LANGUAGES, 'da']) {
      const boosted = language === 'en' ? new Set<string>() : getLocaleBoostedSources(language);
      const disabled = new Set(computeDefaultDisabledSources().filter((name) => !boosted.has(name)));
      const { autoDisabled } = selectSourcesUnderCap(
        FEEDS_META,
        INTEL_SOURCES_META,
        disabled,
        FREE_MAX_SOURCES,
        new Set([...FREE_CAP_PROTECTED_SOURCES, ...getStrategicDefaultSources(), ...boosted]),
      );
      const left = (FEEDS_META.politics ?? [])
        .map((feed) => feed.name)
        .filter((name) => !disabled.has(name) && !autoDisabled.has(name));
      expect(
        [...firstVisitWorldNewsSources(language)].sort(),
        `firstVisitWorldNewsSources('${language}') in src/bootstrap/shell-headlines.ts must list these sources`,
      ).toEqual([...left].sort());
    }
  });

  it('uses the language the source cap uses: the explicit choice, then the browser', () => {
    localStorage.clear();
    browserLanguage('fr-FR');
    paintShellHeadlines(document, shellHeadlinesFromDigest(SAMPLE, 'politics'), 'politics');
    expect(titles()).toEqual(['Newer tie', 'Older tie']);

    mountShippedSkeleton();
    resetShellHeadlinesForTests();
    localStorage.setItem(EXPLICIT_LOCALE_KEY, 'en');
    paintShellHeadlines(document, shellHeadlinesFromDigest(SAMPLE, 'politics'), 'politics');
    expect(titles()).toHaveLength(3);
  });

  it('paints nothing when none of the first-visit sources has a row, as the panel will show none of the others', () => {
    localStorage.clear();
    browserLanguage('en-US');
    const others = digest([item('AP News', 'Only AP', 5), item('Reuters World', 'Only Reuters', 9)]);
    expect(paintShellHeadlines(document, shellHeadlinesFromDigest(others, 'politics'), 'politics')).toBe(false);
    expect(titles()).toEqual([]);
    expect(skeletonPanels()[0]!.hasAttribute('data-shell-headlines')).toBe(false);
  });

  it('reads the same storage key the app writes', () => {
    expect(DISABLED_FEEDS_STORAGE_KEY).toBe(STORAGE_KEYS.disabledFeeds);
  });

  it('leaves the skeleton alone when every row is from a source the visitor turned off', () => {
    localStorage.setItem(DISABLED_FEEDS_STORAGE_KEY, JSON.stringify(['AP News', 'Guardian World', 'BBC World']));
    expect(paintShellHeadlines(document, shellHeadlinesFromDigest(SAMPLE, 'politics'), 'politics')).toBe(false);
    expect(skeletonPanels()[0]!.hasAttribute('data-shell-headlines')).toBe(false);
    expect(skeletonPanels()[0]!.querySelectorAll('.skeleton-line').length).toBeGreaterThan(0);
  });

  it('paints once and never over a brief already in the first panel', () => {
    const rows = shellHeadlinesFromDigest(SAMPLE, 'politics');
    expect(paintShellHeadlines(document, rows, 'politics')).toBe(true);
    expect(paintShellHeadlines(document, rows, 'politics')).toBe(false);

    mountShippedSkeleton();
    resetShellHeadlinesForTests();
    expect(paintShellWorldBrief(document, 'Markets fell.')).toBe(true);
    expect(paintShellHeadlines(document, rows, 'politics')).toBe(false);
    expect(skeletonPanels()[0]!.querySelector('.skeleton-panel-copy')?.textContent).toBe('Markets fell.');
  });

  it('ships a style for the painted rows in the inline critical CSS', () => {
    expect(INDEX_HTML).toContain('.skeleton-panel[data-shell-headlines] .skeleton-panel-body{');
    expect(INDEX_HTML).toContain('.skeleton-panel .item-title{');
    expect(INDEX_HTML).toContain('.skeleton-panel .item-snippet{');
    expect(INDEX_HTML).not.toContain('.skeleton-panel .item-snippet{font-size:14px}');
    const mainCss = readFileSync(new URL('../../src/styles/main.css', import.meta.url), 'utf8');
    expect(mainCss).toMatch(/\.item-snippet\s*\{[^}]*font-size:\s*calc\(var\(--fs-sm\)\s*\*\s*var\(--wm-panel-effective-scale,\s*1\)\)/);
    expect(mainCss).toMatch(/\.item-snippet\s*\{[^}]*color:\s*var\(--text-dim\)/);
  });
});

describe('World Brief placement beside the headlines', () => {
  beforeEach(mountShippedSkeleton);

  it('takes the second skeleton panel while headlines are expected', () => {
    setShellHeadlinesExpected(true);
    expect(paintShellWorldBrief(document, 'Markets fell.')).toBe(true);
    const [first, second] = skeletonPanels();
    expect(first!.hasAttribute('data-shell-brief')).toBe(false);
    expect(second!.querySelector('.skeleton-panel-copy')?.textContent).toBe('Markets fell.');
    expect(second!.querySelector('.skeleton-panel-title')?.textContent).toBe('AI Insights');
  });

  it('takes the second skeleton panel when the headlines are already painted', () => {
    paintShellHeadlines(document, shellHeadlinesFromDigest(SAMPLE, 'politics'), 'politics');
    expect(paintShellWorldBrief(document, 'Markets fell.')).toBe(true);
    const [first, second] = skeletonPanels();
    expect(first!.hasAttribute('data-shell-headlines')).toBe(true);
    expect(second!.hasAttribute('data-shell-brief')).toBe(true);
  });

  it('moves an already-painted brief up to the first panel when the headlines then fail', () => {
    setShellHeadlinesExpected(true);
    expect(paintShellWorldBrief(document, 'Markets fell.')).toBe(true);
    expect(skeletonPanels()[1]!.hasAttribute('data-shell-brief')).toBe(true);
    setShellHeadlinesExpected(false);
    const panels = skeletonPanels();
    expect(panels[0]!.querySelector('.skeleton-panel-copy')?.textContent).toBe('Markets fell.');
    expect(panels[0]!.parentElement!.firstElementChild).toBe(panels[0]);
    expect(panels.filter((panel) => panel.hasAttribute('data-shell-brief'))).toHaveLength(1);
  });

  it('leaves the brief below the headlines when they are painted', () => {
    setShellHeadlinesExpected(true);
    paintShellWorldBrief(document, 'Markets fell.');
    paintShellHeadlines(document, shellHeadlinesFromDigest(SAMPLE, 'politics'), 'politics');
    setShellHeadlinesExpected(false);
    const [first, second] = skeletonPanels();
    expect(first!.hasAttribute('data-shell-headlines')).toBe(true);
    expect(second!.hasAttribute('data-shell-brief')).toBe(true);
  });

  it('keeps the first panel when no headlines are coming', () => {
    expect(paintShellWorldBrief(document, 'Markets fell.')).toBe(true);
    expect(skeletonPanels()[0]!.hasAttribute('data-shell-brief')).toBe(true);
  });
});

describe('fillDeferredHeadlines', () => {
  it('fills the deferred World News shell when the rows arrive after the grid was built', () => {
    const shell = mountDeferredShell();
    expect(fillDeferredHeadlines(shell, (source) => source !== 'AP News')).toBe(false);
    expect(paintShellHeadlines(document, shellHeadlinesFromDigest(SAMPLE, 'politics'), 'politics')).toBe(true);
    const content = shell.querySelector<HTMLElement>('.panel-content')!;
    expect(content.hasAttribute('data-shell-headlines')).toBe(true);
    expect(titles(content)).toEqual(['Second by importance', 'Newer tie', 'Older tie']);
    expect(content.querySelector('.skeleton-line')).toBeNull();
  });

  it('fills the shell at creation when the rows are already held', () => {
    mountShippedSkeleton();
    paintShellHeadlines(document, shellHeadlinesFromDigest(SAMPLE, 'politics'), 'politics');
    const shell = mountDeferredShell();
    expect(fillDeferredHeadlines(shell, (source) => source === 'BBC World')).toBe(true);
    expect(titles(shell)).toEqual(['Newer tie', 'Older tie']);
    expect(fillDeferredHeadlines(shell)).toBe(false);
  });

  it('leaves a mounted panel and an all-filtered shell untouched', () => {
    mountShippedSkeleton();
    paintShellHeadlines(document, shellHeadlinesFromDigest(SAMPLE, 'politics'), 'politics');
    const shell = mountDeferredShell();
    expect(fillDeferredHeadlines(shell, () => false)).toBe(false);
    expect(shell.querySelector('.skeleton-line')).not.toBeNull();
    shell.removeAttribute('data-deferred-panel');
    expect(fillDeferredHeadlines(shell, () => true)).toBe(false);
  });
});

describe('first headlines request', () => {
  it('lists the same base languages as the i18n engine', () => {
    const source = readFileSync(resolve(ROOT, 'src/services/i18n.ts'), 'utf8');
    const list = source.match(/const SUPPORTED_LANGUAGES = \[([^\]]+)\] as const;/);
    if (!list) throw new Error('SUPPORTED_LANGUAGES not found in i18n.ts');
    const bases = new Set([...list[1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!.split('-')[0]!));
    expect([...DIGEST_UI_LANGUAGES].sort()).toEqual([...bases].sort());
  });

  it('asks for a shape the shared public cache accepts, for every UI language', () => {
    for (const language of DIGEST_UI_LANGUAGES) {
      expect(isPublicSharedRpcRequest(firstHeadlinesUrl('full', language)), language).toBe(true);
    }
    expect(firstHeadlinesUrl('full', 'en'))
      .toBe('https://api.worldmonitor.app/api/news/v1/list-feed-digest?variant=full&lang=en&category=politics&public=1');
  });

  it('keeps every other category and a repeated category out of the public cache', () => {
    const base = 'https://api.worldmonitor.app/api/news/v1/list-feed-digest?variant=full&lang=en&public=1';
    expect(isPublicSharedRpcRequest(base)).toBe(true);
    expect(isPublicSharedRpcRequest(`${base}&category=tech`)).toBe(false);
    expect(isPublicSharedRpcRequest(`${base}&category=`)).toBe(false);
    expect(isPublicSharedRpcRequest(`${base}&category=politics&category=politics`)).toBe(false);
    expect(isPublicSharedRpcRequest(`${base}&category=politics&limit=3`)).toBe(false);
  });

  it('picks the language the app will use: query, explicit choice, then browser', () => {
    expect(EXPLICIT_LANGUAGE_STORAGE_KEY).toBe(EXPLICIT_LOCALE_KEY);
    vi.stubGlobal('navigator', { languages: ['xx-YY', 'pt-BR', 'fr'], language: 'fr', onLine: true });
    expect(initialDigestLanguage()).toBe('pt');
    localStorage.setItem(EXPLICIT_LOCALE_KEY, 'de');
    expect(initialDigestLanguage()).toBe('de');
    vi.stubGlobal('location', { search: '?lang=ja', href: 'https://www.worldmonitor.app/dashboard?lang=ja' });
    expect(initialDigestLanguage()).toBe('ja');
    vi.stubGlobal('location', { search: '?lang=xx', href: 'https://www.worldmonitor.app/dashboard?lang=xx' });
    expect(initialDigestLanguage()).toBe('de');
    vi.unstubAllGlobals();
    localStorage.clear();
    vi.stubGlobal('navigator', { languages: ['zh_TW'], language: 'zh-TW', onLine: true });
    expect(initialDigestLanguage()).toBe('zh');
    vi.stubGlobal('navigator', { languages: ['xx'], language: 'xx', onLine: true });
    expect(initialDigestLanguage()).toBe('en');
  });
});

describe('primeFirstHeadlines', () => {
  const respondWith = (body: unknown, status = 200) => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify(body), { status });
    }));
    return calls;
  };
  const settle = () => new Promise((r) => setTimeout(r, 0));

  beforeEach(() => {
    mountShippedSkeleton();
    vi.stubGlobal('navigator', { languages: ['en-US'], language: 'en-US', onLine: true });
  });

  it('fetches the one category without credentials, paints it, and hands it to the app', async () => {
    const calls = respondWith(SAMPLE);
    primeFirstHeadlines();
    primeFirstHeadlines();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(firstHeadlinesUrl('full', 'en'));
    expect(calls[0]!.init?.credentials).toBe('omit');
    expect(primedFirstHeadlines('full', 'en')).toBeNull();
    await settle();
    expect(titles(skeletonPanels()[0]!)[0]).toBe('Second by importance');
    expect(primedFirstHeadlines('full', 'en')).toEqual(SAMPLE);
    expect(primedFirstHeadlines('full', 'fr')).toBeNull();
    expect(primedFirstHeadlines('tech', 'en')).toBeNull();
  });

  it('gives the first panel back to the World Brief when the request fails', async () => {
    // An older API deployment answers the new parameter with 401.
    respondWith({ error: 'unauthorized' }, 401);
    primeFirstHeadlines();
    await settle();
    expect(primedFirstHeadlines('full', 'en')).toBeNull();
    expect(skeletonPanels()[0]!.hasAttribute('data-shell-headlines')).toBe(false);
    expect(paintShellWorldBrief(document, 'Markets fell.')).toBe(true);
    expect(skeletonPanels()[0]!.hasAttribute('data-shell-brief')).toBe(true);
  });

  it('moves a brief that arrived first up to the first panel when the request then fails', async () => {
    respondWith({ error: 'unauthorized' }, 401);
    primeFirstHeadlines();
    expect(paintShellWorldBrief(document, 'Markets fell.')).toBe(true);
    expect(skeletonPanels()[0]!.hasAttribute('data-shell-brief')).toBe(false);
    await settle();
    expect(skeletonPanels()[0]!.hasAttribute('data-shell-brief')).toBe(true);
  });

  it('gives the first panel to the World Brief when no row is from a source the visitor has on', async () => {
    localStorage.setItem(DISABLED_FEEDS_STORAGE_KEY, JSON.stringify(['AP News', 'Guardian World', 'BBC World']));
    respondWith(SAMPLE);
    primeFirstHeadlines();
    expect(paintShellWorldBrief(document, 'Markets fell.')).toBe(true);
    expect(skeletonPanels()[1]!.hasAttribute('data-shell-brief')).toBe(true);
    await settle();
    expect(skeletonPanels()[0]!.hasAttribute('data-shell-brief')).toBe(true);
    // The response is still kept for the app.
    expect(primedFirstHeadlines('full', 'en')).toEqual(SAMPLE);
  });

  it('gives the first panel to the World Brief when World News was turned off during the request', async () => {
    respondWith(SAMPLE);
    primeFirstHeadlines();
    localStorage.setItem('worldmonitor-panels', JSON.stringify({ [FIRST_HEADLINES_CATEGORY]: { enabled: false } }));
    await settle();
    expect(paintShellWorldBrief(document, 'Markets fell.')).toBe(true);
    expect(skeletonPanels()[0]!.hasAttribute('data-shell-brief')).toBe(true);
  });

  it('treats an empty category as a failure', async () => {
    respondWith(digest([]));
    primeFirstHeadlines();
    await settle();
    expect(primedFirstHeadlines('full', 'en')).toBeNull();
    expect(paintShellWorldBrief(document, 'Markets fell.')).toBe(true);
    expect(skeletonPanels()[0]!.hasAttribute('data-shell-brief')).toBe(true);
  });

  it('does not ask on other variants, on desktop, offline, or with World News turned off', () => {
    const calls = respondWith(SAMPLE);
    variant.value = 'tech';
    primeFirstHeadlines();
    variant.value = 'full';
    desktop.value = true;
    primeFirstHeadlines();
    desktop.value = false;
    vi.stubGlobal('navigator', { languages: ['en'], language: 'en', onLine: false });
    primeFirstHeadlines();
    vi.stubGlobal('navigator', { languages: ['en'], language: 'en', onLine: true });
    localStorage.setItem('worldmonitor-panels', JSON.stringify({ [FIRST_HEADLINES_CATEGORY]: { enabled: false } }));
    primeFirstHeadlines();
    expect(calls).toHaveLength(0);
  });

  it('paints newest first when the visitor chose that order for the panel', async () => {
    // The keys are NewsPanel's and the tab store's own; these files cannot be imported into the entry chunk.
    expect(readFileSync(resolve(ROOT, 'src/components/NewsPanel.ts'), 'utf8')).toContain('`wm_sort_${SITE_VARIANT}_${this.panelId}`');
    localStorage.setItem(DISABLED_FEEDS_STORAGE_KEY, '[]');
    localStorage.setItem('wm_sort_full_politics', 'newest');
    respondWith(SAMPLE);
    primeFirstHeadlines();
    await settle();
    expect(titles(skeletonPanels()[0]!)[0]).toBe('Newer tie');
  });

  it('does not ask when the active tab has a country focus or the link narrows the time range', () => {
    expect(readFileSync(resolve(ROOT, 'src/services/tab-store.ts'), 'utf8')).toContain('`worldmonitor-tabs-v1:${SITE_VARIANT}`');
    const calls = respondWith(SAMPLE);
    const tabs = (scope?: unknown) => JSON.stringify({ activeTabId: 'b', tabs: [{ id: 'a', scope: scope && null }, { id: 'b', ...(scope ? { scope } : {}) }] });
    localStorage.setItem('worldmonitor-tabs-v1:full', tabs({ countries: ['FR'], includeNeighbours: true }));
    primeFirstHeadlines();
    expect(calls).toHaveLength(0);

    localStorage.setItem('worldmonitor-tabs-v1:full', tabs());
    history.replaceState(null, '', '/dashboard?timeRange=24h');
    try {
      primeFirstHeadlines();
      expect(calls).toHaveLength(0);
      history.replaceState(null, '', '/dashboard?timeRange=7d');
      primeFirstHeadlines();
      expect(calls).toHaveLength(1);
    } finally {
      history.replaceState(null, '', '/');
    }
  });

  it('does not paint when World News was turned off while the request was in flight', async () => {
    respondWith(SAMPLE);
    primeFirstHeadlines();
    localStorage.setItem('worldmonitor-panels', JSON.stringify({ [FIRST_HEADLINES_CATEGORY]: { enabled: false } }));
    await settle();
    expect(skeletonPanels()[0]!.hasAttribute('data-shell-headlines')).toBe(false);
  });
});

// Cmd+K finds a headline the dashboard no longer holds: the real SearchModal
// and the real HeadlineHistorySearch provider, with the server answer faked.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18nEngine } from '@/services/i18n';

import en from '@/locales/en.json';

vi.mock('@/config/commands', () => ({ getAllCommands: () => [] }));
const rpc = vi.hoisted(() => ({ archive: vi.fn(), free: vi.fn() }));
vi.mock('@/services/generated-rpc-clients', () => ({
  NewsServiceClient: class { searchHeadlineArchive = rpc.archive; searchHeadlines = rpc.free; },
}));
vi.mock('@/services/rpc-client', () => ({ getRpcBaseUrl: () => '' }));
vi.mock('@/services/premium-fetch', () => ({ premiumFetch: vi.fn() }));
vi.mock('@/services/analytics', () => ({ trackSearchUsed: vi.fn() }));
vi.mock('@/utils/focus-trap', () => ({
  createFocusTrap: () => ({ activate: vi.fn(), deactivate: vi.fn() }),
}));
vi.mock('@/utils/overlay-history', () => ({
  overlayHistory: { open: vi.fn(), replace: vi.fn(), close: vi.fn() },
}));

import { SearchModal, type SearchResult } from '@/components/SearchModal';
import { trackSearchUsed } from '@/services/analytics';
import {
  HEADLINE_HISTORY_DEBOUNCE_MS,
  HeadlineHistorySearch,
  type HeadlineHistoryResultData,
} from '@/app/headline-history-search';
import { searchHeadlineHistory, resetHeadlineHistoryAccess, type HistoryHeadline } from '@/services/headline-history';
import { headlineTitleKey } from '@/shared/headline-title-key';

const SEARCH_DEBOUNCE_MS = 180;
const NOW = Date.UTC(2026, 10, 17, 15, 0, 0);
const HOUR = 3600_000;

const headline = (title: string, link: string, source = 'Reuters World', hoursAgo = 5): HistoryHeadline => ({
  title, link, source, publishedAt: NOW - hoursAgo * HOUR, lastServedAt: NOW - hoursAgo * HOUR,
});

let modal: SearchModal | null = null;
let provider: HeadlineHistorySearch;
let serverAnswers: Map<string, HistoryHeadline[]>;
let requests: string[];
let failNextRequest: boolean;
let selected: SearchResult[];
let loadedNews: string[];
let loadedText: Map<string, string>;

beforeAll(() => {
  if (!i18nEngine.isInitialized) {
    i18nEngine.init({
      lng: 'en',
      fallbackLng: 'en',
      resources: { en: en as Record<string, unknown> },
    });
  } else {
    i18nEngine.addResourceBundle('en', en as Record<string, unknown>, true, true);
    i18nEngine.changeLanguage('en');
  }
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.mocked(trackSearchUsed).mockClear();
  localStorage.clear();
  document.body.replaceChildren();
  serverAnswers = new Map();
  requests = [];
  failNextRequest = false;
  selected = [];
  loadedNews = [];
});

afterEach(async () => {
  modal?.close('replacement');
  await vi.runAllTimersAsync();
  modal = null;
  document.body.replaceChildren();
  vi.useRealTimers();
});

/** Wires the modal to the provider the way SearchManager does. */
function openModal(viewport: 'desktop' | 'mobile' = 'desktop', premiumLang?: string): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: viewport === 'mobile' ? 600 : 1200 });
  modal = new SearchModal(document.body, { placeholder: 'Search' });
  const current = modal;
  registerLoadedNews();
  provider = new HeadlineHistorySearch({
    fetchHeadlines: async (query, signal, onLimited) => {
      if (premiumLang) return searchHeadlineHistory(query, { signal, onLimited, lang: premiumLang, premium: true, variant: 'full' });
      requests.push(query);
      if (failNextRequest) {
        failNextRequest = false;
        throw new Error('fixture: search did not run');
      }
      return serverAnswers.get(query) ?? [];
    },
    publish: (items, refresh) => {
      current.registerSource('headline', items, { updateVisibleMetrics: false });
      if (refresh) current.refreshResultsInBackground();
    },
    isLoadedMatch: (titleKey, query) => loadedText.get(titleKey)?.includes(query) ?? false,
    // The article-opening policy (isOpenableExternalUrl): https only.
    isOpenable: (link) => link.startsWith('https://'),
    formatAge: (date) => `${Math.round((NOW - date.getTime()) / HOUR)}h ago`,
    setPending: (pending) => current.setResultsPending(pending),
    setCoverage: coverage => current.setHistoryCoverage(coverage),
    setTimeout: (callback, delay) => setTimeout(callback, delay),
    clearTimeout: (timer) => clearTimeout(timer),
    now: () => Date.now(),
  });
  current.setOnQueryChange((rawInput) => provider.onQueryChange(rawInput));
  current.setOnSelect((result) => { selected.push(result); });
  current.open();
}

function registerLoadedNews(): void {
  modal!.registerSource('news', loadedNews.map((title, index) => ({
    id: `https://loaded.example/${index}`,
    title,
    subtitle: 'Loaded Source',
    publishedAt: NOW - HOUR,
    data: { link: `https://loaded.example/${index}` },
  })));
  loadedText = new Map(loadedNews.map((title) => [headlineTitleKey(title), `${title}\nLoaded Source`.toLowerCase()]));
}

/** A dashboard refresh replaced the loaded news, as SearchManager.updateSearchIndex does. */
function replaceLoadedNews(titles: string[]): void {
  loadedNews = titles;
  registerLoadedNews();
  provider.onLoadedNewsChange();
}

function type(query: string): void {
  const input = document.querySelector<HTMLInputElement>('.search-input')!;
  input.value = query;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS + HEADLINE_HISTORY_DEBOUNCE_MS + 5);
}

async function search(query: string): Promise<void> {
  type(query);
  await settle();
}

function rows(): Array<{ title: string; subtitle: string; type: string }> {
  return [...document.querySelectorAll<HTMLElement>('.search-result-item')].map((row) => ({
    title: row.querySelector('.search-result-title')?.textContent ?? '',
    subtitle: row.querySelector('.search-result-subtitle')?.textContent ?? '',
    type: row.querySelector('.search-result-type')?.textContent ?? '',
  }));
}

const press = (key: string) =>
  document.querySelector<HTMLInputElement>('.search-input')!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));

describe('Cmd+K headline history', () => {
  it('joins a history copy to the loaded row of the same story and counts publishers', async () => {
    loadedNews = ["Earthquake of 2.4-magnitude recorded in Abu Dhabi's Ghuwaifat"];
    serverAnswers.set('abu dhabi', [
      {
        ...headline("UAE records 2.4-magnitude earthquake in Abu Dhabi's Ghuwaifat", 'https://gulfnews.com/q', 'Gulf News', 6),
        otherSources: ['Khaleej Times'],
        otherHeadlines: [{
          source: 'Khaleej Times',
          title: "2.4-magnitude earthquake recorded in Abu Dhabi's Ghuwaifat",
          link: 'https://www.khaleejtimes.com/q',
          publishedAt: NOW - 7 * HOUR,
        }],
      },
      {
        ...headline('Abu Dhabi reports one person hurt by falling debris on building', 'https://www.reuters.com/d', 'Reuters World', 1),
        otherSources: ['Reuters US'],
        otherHeadlines: [{
          source: 'Reuters US',
          title: 'Abu Dhabi reports one person hurt by falling debris on building',
          link: 'https://www.reuters.com/d-us',
          publishedAt: NOW - HOUR,
        }],
      },
    ]);
    openModal();
    modal!.registerSource('news', [{
      id: 'https://loaded.example/0', title: loadedNews[0]!, subtitle: 'The National · 5h ago', matchSubtitle: 'The National',
      publishedAt: NOW - 5 * HOUR, data: { link: 'https://loaded.example/0' },
    }]);
    type('abu dhabi');
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS + HEADLINE_HISTORY_DEBOUNCE_MS + 10);
    const rows = [...document.querySelectorAll('.search-result-item')].map((el) => [
      el.querySelector('.search-result-title')?.textContent, el.querySelector('.search-result-subtitle')?.textContent,
    ]);
    expect(rows).toEqual([
      ['Abu Dhabi reports one person hurt by falling debris on building', 'Reuters World · 1h ago'],
      [loadedNews[0], 'The National · 5h ago · 3 sources'],
    ]);
  });

  it.each(['desktop', 'mobile'] as const)('ranks fresher unserved breaking news above older loaded news (%s)', async (viewport) => {
    loadedNews = ['Abu Dhabi tourism numbers rose last quarter'];
    serverAnswers.set('abu dhabi', [
      headline("1 injured as debris falls in Abu Dhabi's Sweihan", 'https://www.khaleejtimes.com/sweihan', 'Khaleej Times', 0.25),
    ]);
    openModal(viewport);
    modal!.registerSource('news', [{
      id: 'https://loaded.example/old',
      title: loadedNews[0]!,
      subtitle: 'The National · 48h ago',
      matchSubtitle: 'The National',
      publishedAt: NOW - 48 * HOUR,
      data: { link: 'https://loaded.example/old' },
    }]);
    await search('abu dhabi');
    expect(rows().map((row) => row.title)).toEqual([
      "1 injured as debris falls in Abu Dhabi's Sweihan",
      'Abu Dhabi tourism numbers rose last quarter',
    ]);
  });

  it('preserves the loaded dashboard row at the newer rank when a newer history copy joins its story', async () => {
    loadedNews = ["Earthquake of 2.4-magnitude recorded in Abu Dhabi's Ghuwaifat"];
    serverAnswers.set('abu dhabi', [
      {
        ...headline("UAE records 2.4-magnitude earthquake in Abu Dhabi's Ghuwaifat", 'https://gulfnews.com/q', 'Gulf News', 3),
        otherSources: ['Khaleej Times'],
        otherHeadlines: [{
          source: 'Khaleej Times',
          title: "2.4-magnitude earthquake recorded in Abu Dhabi's Ghuwaifat",
          link: 'https://www.khaleejtimes.com/q',
          publishedAt: NOW - 4 * HOUR,
        }],
      },
      headline('Abu Dhabi port operations resume', 'https://www.reuters.com/port', 'Reuters World', 4),
    ]);
    openModal();
    modal!.registerSource('news', [{
      id: 'https://loaded.example/quake',
      title: loadedNews[0]!,
      subtitle: 'The National · 5h ago',
      matchSubtitle: 'The National',
      publishedAt: NOW - 5 * HOUR,
      data: { link: 'https://loaded.example/quake' },
    }]);
    await search('abu dhabi');
    expect(rows().map((row) => [row.title, row.subtitle])).toEqual([
      [loadedNews[0], 'The National · 5h ago · 3 sources'],
      ['Abu Dhabi port operations resume', 'Reuters World · 4h ago'],
    ]);
    press('Enter');
    expect(selected[0]?.type).toBe('news');
    expect(selected[0]?.id).toBe('https://loaded.example/quake');
  });

  it('splits out retained outlets outside the 24h window when replacing a history lead with a loaded row', async () => {
    const loadedTitle = "UAE reports earthquake of 2.4-magnitude recorded in Abu Dhabi's Ghuwaifat";
    const ktTitle = "Earthquake recorded with magnitude 2.4 in Abu Dhabi's Ghuwaifat";
    loadedNews = [loadedTitle];
    serverAnswers.set('magnitude recorded', [
      {
        ...headline("Earthquake of 2.4-magnitude recorded in Abu Dhabi's Ghuwaifat", 'https://www.thenationalnews.com/q', 'The National', 23),
        otherSources: ['Khaleej Times'],
        otherHeadlines: [{
          source: 'Khaleej Times',
          title: ktTitle,
          link: 'https://www.khaleejtimes.com/q-now',
          publishedAt: NOW,
        }],
      },
    ]);
    openModal();
    modal!.registerSource('news', [{
      id: 'https://gulfnews.com/q-46h',
      title: loadedTitle,
      subtitle: 'Gulf News · 46h ago',
      matchSubtitle: 'Gulf News',
      publishedAt: NOW - 46 * HOUR,
      data: { link: 'https://gulfnews.com/q-46h' },
    }]);
    await search('magnitude recorded');
    expect(rows().map((row) => [row.title, row.subtitle])).toEqual([
      [loadedTitle, 'Gulf News · 46h ago · 2 sources'],
      [ktTitle, 'Khaleej Times · 0h ago'],
    ]);
    press('Enter');
    expect(selected[0]?.type).toBe('news');
    expect(selected[0]?.id).toBe('https://gulfnews.com/q-46h');
  });

  it('splits out an out-of-window server outlet when a history row joins a newer loaded lead', async () => {
    const loadedTitle = "UAE reports earthquake of 2.4-magnitude recorded in Abu Dhabi's Ghuwaifat";
    const ktTitle = "2.4-magnitude earthquake recorded in Abu Dhabi's Ghuwaifat";
    loadedNews = [loadedTitle];
    serverAnswers.set('magnitude recorded', [
      {
        ...headline("Earthquake of 2.4-magnitude recorded in Abu Dhabi's Ghuwaifat", 'https://www.thenationalnews.com/q', 'The National', 23),
        otherSources: ['Khaleej Times'],
        otherHeadlines: [{
          source: 'Khaleej Times',
          title: ktTitle,
          link: 'https://www.khaleejtimes.com/q-46h',
          publishedAt: NOW - 46 * HOUR,
        }],
      },
    ]);
    openModal();
    modal!.registerSource('news', [{
      id: 'https://gulfnews.com/q-now',
      title: loadedTitle,
      subtitle: 'Gulf News · 0h ago',
      matchSubtitle: 'Gulf News',
      publishedAt: NOW,
      data: { link: 'https://gulfnews.com/q-now' },
    }]);
    await search('magnitude recorded');
    expect(rows().map((row) => [row.title, row.subtitle])).toEqual([
      [loadedTitle, 'Gulf News · 0h ago · 2 sources'],
      [ktTitle, 'Khaleej Times · 46h ago'],
    ]);
  });

  it('deduplicates when a loaded dashboard article is already folded into a newer history row', async () => {
    const loadedTitle = "Earthquake of 2.4-magnitude recorded in Abu Dhabi's Ghuwaifat";
    loadedNews = [loadedTitle];
    serverAnswers.set('abu dhabi', [
      {
        ...headline("UAE records 2.4-magnitude earthquake in Abu Dhabi's Ghuwaifat", 'https://gulfnews.com/q', 'Gulf News', 3),
        otherSources: ['The National', 'Khaleej Times'],
        otherHeadlines: [
          {
            source: 'The National',
            title: loadedTitle,
            link: 'https://loaded.example/quake',
            publishedAt: NOW - 5 * HOUR,
          },
          {
            source: 'Khaleej Times',
            title: "2.4-magnitude earthquake recorded in Abu Dhabi's Ghuwaifat",
            link: 'https://www.khaleejtimes.com/q',
            publishedAt: NOW - 4 * HOUR,
          },
        ],
      },
    ]);
    openModal();
    modal!.registerSource('news', [{
      id: 'https://loaded.example/quake',
      title: loadedTitle,
      subtitle: 'The National · 5h ago',
      matchSubtitle: 'The National',
      publishedAt: NOW - 5 * HOUR,
      data: { link: 'https://loaded.example/quake' },
    }]);
    await search('abu dhabi');
    expect(rows().map((row) => [row.title, row.subtitle])).toEqual([
      [loadedTitle, 'The National · 5h ago · 3 sources'],
    ]);
    press('Enter');
    expect(selected[0]?.type).toBe('news');
    expect(selected[0]?.id).toBe('https://loaded.example/quake');
  });

  it('drops unvalidated opaque otherSources and non-openable http outlets on lead swap', async () => {
    const loadedTitle = "UAE reports earthquake of 2.4-magnitude recorded in Abu Dhabi's Ghuwaifat";
    loadedNews = [loadedTitle];
    serverAnswers.set('magnitude recorded', [
      {
        ...headline("Earthquake of 2.4-magnitude recorded in Abu Dhabi's Ghuwaifat", 'https://www.thenationalnews.com/q', 'The National', 23),
        otherSources: ['Khaleej Times'],
        otherHeadlines: [{
          source: 'Khaleej Times',
          title: "Earthquake recorded with magnitude 2.4 in Abu Dhabi's Ghuwaifat",
          link: 'http://insecure.example/q',
          publishedAt: NOW,
        }],
      },
    ]);
    openModal();
    modal!.registerSource('news', [{
      id: 'https://gulfnews.com/q-46h',
      title: loadedTitle,
      subtitle: 'Gulf News · 46h ago',
      matchSubtitle: 'Gulf News',
      publishedAt: NOW - 46 * HOUR,
      data: { link: 'https://gulfnews.com/q-46h' },
    }]);
    await search('magnitude recorded');
    // The insecure http:// outlet is neither attached to the 46h lead nor emitted as a dead row.
    expect(rows().map((row) => [row.title, row.subtitle])).toEqual([
      [loadedTitle, 'Gulf News · 46h ago · 2 sources'],
    ]);

    // And opaque otherSources without otherHeadlines are never carried across a lead swap.
    serverAnswers.set('magnitude recorded', [
      {
        ...headline("Earthquake of 2.4-magnitude recorded in Abu Dhabi's Ghuwaifat", 'https://www.thenationalnews.com/q2', 'The National', 23),
        otherSources: ['Khaleej Times'],
      },
    ]);
    await search('');
    await search('magnitude recorded');
    expect(rows().map((row) => [row.title, row.subtitle])).toEqual([
      [loadedTitle, 'Gulf News · 46h ago · 2 sources'],
    ]);
  });

  it('refuses to merge a loaded row whose number conflicts with a hidden server outlet', async () => {
    const loadedTitle = "UAE reports earthquake of 2.2-magnitude recorded in Abu Dhabi's Ghuwaifat";
    loadedNews = [loadedTitle];
    serverAnswers.set('abu dhabi', [
      {
        ...headline("Earthquake recorded in Abu Dhabi's Ghuwaifat", 'https://www.thenationalnews.com/q', 'The National', 3),
        otherSources: ['Khaleej Times'],
        otherHeadlines: [{
          source: 'Khaleej Times',
          title: "Earthquake of 2.4-magnitude recorded in Abu Dhabi's Ghuwaifat",
          link: 'https://www.khaleejtimes.com/q',
          publishedAt: NOW - 4 * HOUR,
        }],
      },
    ]);
    openModal();
    modal!.registerSource('news', [{
      id: 'https://gulfnews.com/q-22',
      title: loadedTitle,
      subtitle: 'Gulf News · 5h ago',
      matchSubtitle: 'Gulf News',
      publishedAt: NOW - 5 * HOUR,
      data: { link: 'https://gulfnews.com/q-22' },
    }]);
    await search('abu dhabi');
    expect(rows().map((row) => [row.title, row.subtitle])).toEqual([
      ["Earthquake recorded in Abu Dhabi's Ghuwaifat", 'The National · 3h ago · 2 sources'],
      [loadedTitle, 'Gulf News · 5h ago'],
    ]);
  });

  it('ranks an exact pasted unserved title above a loaded item containing it as a substring', async () => {
    const pasted = 'Abu Dhabi: Nepali national injured by falling debris';
    loadedNews = [`Updates: ${pasted} and airport delays`];
    serverAnswers.set(pasted.toLowerCase(), [
      headline(pasted, 'https://gulfnews.com/debris', 'Gulf News', 2),
    ]);
    openModal();
    modal!.registerSource('news', [{
      id: 'https://loaded.example/sub',
      title: loadedNews[0]!,
      subtitle: 'BBC World · 1h ago',
      matchSubtitle: 'BBC World',
      publishedAt: NOW - HOUR,
      data: { link: 'https://loaded.example/sub' },
    }]);
    await search(pasted);
    expect(rows().map((row) => [row.title, row.subtitle])).toEqual([
      [pasted, 'Gulf News · 2h ago · 2 sources'],
    ]);
  });

  it.each(['desktop', 'mobile'] as const)('keeps the outlets of a server row whose headline is already loaded (%s)', async (viewport) => {
    loadedNews = ["Earthquake of 2.4-magnitude recorded in Abu Dhabi's Ghuwaifat", ...Array.from({ length: 6 }, (_, i) => `Notice ${i + 10} in Abu Dhabi`)];
    serverAnswers.set('abu dhabi', [
      { ...headline(loadedNews[0]!, 'https://www.thenationalnews.com/q', 'The National', 5), otherSources: ['Gulf News', 'Khaleej Times'] },
    ]);
    openModal(viewport);
    modal!.registerSource('news', loadedNews.map((title, i) => ({
      id: `https://loaded.example/${i}`, title, subtitle: 'The National', matchSubtitle: 'The National',
      publishedAt: NOW - (5 + i) * HOUR, data: { link: `https://loaded.example/${i}` },
    })));
    await search('abu dhabi');
    const quakes = rows().filter((row) => row.title === loadedNews[0]);
    expect(quakes.map((row) => row.subtitle)).toEqual(['The National · 3 sources']);

    // The server row is listed itself once the loaded one leaves the dashboard.
    replaceLoadedNews([]);
    expect(rows().map((row) => row.subtitle)).toEqual(['The National · 5h ago · 3 sources']);
  });

  it('does not give a loaded headline the outlets of the same title on another day', async () => {
    const title = 'Gold rate today in Dubai';
    loadedNews = [title];
    serverAnswers.set('gold', [{ ...headline(title, 'https://gulfnews.com/gold-today', 'Gulf News', 1), otherSources: ['Khaleej Times'] }]);
    openModal();
    for (const [hoursAgo, subtitle] of [[72, 'The National'], [2, 'The National · 3 sources']] as const) {
      modal!.registerSource('news', [{
        id: 'https://loaded.example/0', title, subtitle: 'The National', matchSubtitle: 'The National',
        publishedAt: NOW - hoursAgo * HOUR, data: { link: 'https://loaded.example/0' },
      }]);
      await search('');
      await search('gold');
      expect(rows().map((row) => row.subtitle)).toEqual([subtitle]);
    }
  });

  it('never lists a server row kept only for its outlets', async () => {
    loadedNews = ['Rates held at 4.5%'];
    serverAnswers.set('rates', [{ ...headline(loadedNews[0]!, 'https://www.reuters.com/rates'), otherSources: ['AP News'] }]);
    openModal();
    await search('rates');
    expect(rows().map((row) => row.title)).toEqual([loadedNews[0]]);
    modal!.registerSource('news', []);
    modal!.refreshResultsInBackground();
    expect(rows()).toEqual([]);
  });

  it('finds a headline that is not loaded, with its publisher and age', async () => {
    loadedNews = ['Rates held at 4.5%'];
    serverAnswers.set('hormuz', [headline('Strait of Hormuz tanker seized by patrol boats', 'https://www.reuters.com/hormuz')]);
    openModal();

    type('hormuz');
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    expect(rows()).toEqual([]);
    // Nothing loaded matches, but the server has not answered yet: the list
    // says it is still loading, not that there are no results.
    expect(document.querySelector('.search-empty[data-search-pending]')?.textContent).toContain('Loading...');
    expect(document.querySelector('.search-empty')?.textContent).not.toContain('No results');

    await settle();
    expect(document.querySelector('[data-search-pending]')).toBeNull();
    expect(rows()).toEqual([{
      title: 'Strait of Hormuz tanker seized by patrol boats',
      subtitle: 'Reuters World · 5h ago',
      type: 'News',
    }]);
    expect(document.querySelector('.search-results-status')?.textContent).toBe('1 result for hormuz');
  });

  it('leaves out a headline whose link the dashboard would refuse to open', async () => {
    serverAnswers.set('hormuz', [
      headline('Hormuz tanker seized, state media says', 'http://www.irna.ir/news/1'),
      headline('Strait of Hormuz tanker seized by patrol boats', 'https://www.reuters.com/hormuz'),
    ]);
    openModal();
    await search('hormuz');
    expect(rows().map((row) => row.title)).toEqual(['Strait of Hormuz tanker seized by patrol boats']);
  });

  it('lists a headline from the history once a refresh takes it off the dashboard', async () => {
    loadedNews = ['Iran talks resume in Vienna'];
    serverAnswers.set('iran', [headline('Iran talks resume in Vienna', 'https://www.reuters.com/vienna')]);
    openModal();
    await search('iran');
    expect(rows().map((row) => `${row.title} | ${row.subtitle}`)).toEqual(['Iran talks resume in Vienna | Loaded Source']);

    // The dashboard refreshes while the query is still on screen, and the
    // headline is no longer among the loaded items. The list on screen
    // changes without another keystroke.
    const rerender = vi.spyOn(modal!, 'refreshResultsInBackground');
    replaceLoadedNews(['Rates held at 4.5%']);
    expect(rows().map((row) => `${row.title} | ${row.subtitle}`)).toEqual(['Iran talks resume in Vienna | Reuters World · 5h ago']);
    expect(requests).toEqual(['iran']);
    expect(rerender).toHaveBeenCalledTimes(1);

    // A refresh that changes nothing the history lists leaves the list alone.
    replaceLoadedNews(['Rates held at 4.5%', 'Port strike ends']);
    expect(rerender).toHaveBeenCalledTimes(1);

    // And back: loaded again, the loaded row is the one listed.
    replaceLoadedNews(['Iran talks resume in Vienna']);
    expect(rows().map((row) => `${row.title} | ${row.subtitle}`)).toEqual(['Iran talks resume in Vienna | Loaded Source']);
    expect(rerender).toHaveBeenCalledTimes(2);
    // No second request.
    expect(requests).toEqual(['iran']);
  });

  it('lists loaded news first and never repeats a title the loaded items already cover', async () => {
    loadedNews = ['Iran talks resume in Vienna'];
    serverAnswers.set('iran', [
      headline('Iran talks resume in Vienna!', 'https://www.reuters.com/vienna'),
      headline('Iran sanctions: EU ministers split', 'https://www.reuters.com/eu', 'BBC World', 30),
    ]);
    openModal();
    await search('iran');
    expect(rows().map((row) => `${row.title} | ${row.subtitle}`)).toEqual([
      'Iran talks resume in Vienna | Loaded Source',
      'Iran sanctions: EU ministers split | BBC World · 30h ago',
    ]);
  });

  it('lists a loaded headline from the server when the loaded row does not match the typed words', async () => {
    // The browser matches the typed text as one phrase; the server matches the
    // words in any order. Dropping the server copy because the title is loaded
    // would leave this headline unfindable from both sides.
    loadedNews = ['Sanctions on Iran widen after talks'];
    serverAnswers.set('iran sanctions', [headline('Sanctions on Iran widen after talks', 'https://www.reuters.com/widen')]);
    openModal();
    await search('iran sanctions');
    expect(rows().map((row) => `${row.title} | ${row.subtitle}`)).toEqual([
      'Sanctions on Iran widen after talks | Reuters World \u00B7 5h ago',
    ]);
  });

  it('asks once per settled query, not per keystroke, and not again when its own results arrive', async () => {
    serverAnswers.set('hormuz', [headline('Strait of Hormuz tanker seized', 'https://www.reuters.com/hormuz')]);
    openModal();
    for (const partial of ['h', 'ho', 'hor', 'horm', 'hormu', 'hormuz']) {
      type(partial);
      await vi.advanceTimersByTimeAsync(60);
    }
    await settle();
    await settle();
    expect(requests).toEqual(['hormuz']);
    // The arriving results re-render the list; that is not a second search.
    expect(vi.mocked(trackSearchUsed)).toHaveBeenCalledTimes(1);
  });

  it('does not restart a pending request when the same query is searched again', async () => {
    serverAnswers.set('hormuz', [headline('Strait of Hormuz tanker seized', 'https://www.reuters.com/hormuz')]);
    openModal();
    type('hormuz');
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS + 100);
    // Another source finishing (a live flight lookup) re-runs the same query.
    modal!.refreshSearch();
    await vi.advanceTimersByTimeAsync(HEADLINE_HISTORY_DEBOUNCE_MS - 100 + 5);
    expect(requests).toEqual(['hormuz']);
  });

  it('distinguishes a complete empty answer from failed history and clears the warning', async () => {
    openModal();
    type('zzzqqq');
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    expect(document.querySelector('[data-search-pending]')).not.toBeNull();
    await settle();
    expect(document.querySelector('[data-search-pending]')).toBeNull();
    expect(document.querySelector('.search-empty')?.textContent).toContain('No results');

    failNextRequest = true;
    await search('yyywww');
    expect(document.querySelector('[data-search-pending]')).toBeNull();
    expect(document.querySelector('[data-search-coverage]')?.textContent).toContain('Headline history is unavailable');
    expect(document.querySelector('.search-empty')?.textContent).not.toContain('No results');
    await search('');
    expect(document.querySelector('[data-search-coverage]')).toBeNull();
    await search('zzzqqq');
    expect(document.querySelector('[data-search-coverage]')).toBeNull();
  });

  it('labels a refused archive on subsequent queries, including with loaded matches', async () => {
    resetHeadlineHistoryAccess();
    rpc.archive.mockRejectedValueOnce({ statusCode: 403 });
    rpc.free.mockResolvedValue({ state: 'complete', headlines: [], windowHours: 24 });
    loadedNews = ['Hormuz shipping insurance rises'];
    rpc.free.mockResolvedValueOnce({
      state: 'complete', windowHours: 24,
      headlines: [headline(loadedNews[0]!, 'https://www.reuters.com/hormuz')],
    });
    openModal('desktop', 'en');
    await search('hormuz');
    expect(rows()).toHaveLength(1);
    expect(document.querySelector('[data-search-coverage]')?.textContent).toContain('24 hours');
    expect(document.querySelector('.search-result-headline')).toBeNull();
    replaceLoadedNews([]);
    expect(rows().map(row => row.title)).toEqual(['Hormuz shipping insurance rises']);
    expect(document.querySelector('.search-result-headline')).not.toBeNull();
    await search('yyywww');
    expect(document.querySelector('[data-search-coverage]')?.textContent).toContain('24 hours');
    expect(rpc.archive).toHaveBeenCalledTimes(1);
    resetHeadlineHistoryAccess();
  });

  it('does not warn for a complete one-day language', async () => {
    rpc.archive.mockResolvedValueOnce({ state: 'complete', headlines: [], windowHours: 24 });
    openModal('desktop', 'uk');
    await search('hormuz');
    expect(document.querySelector('[data-search-coverage]')).toBeNull();
  });

  it('leaves a live flight lookup alone', async () => {
    openModal();
    modal!.setOnFlightSearch(() => {});
    await search('flight ab123');
    expect(requests).toEqual([]);
    expect(document.querySelector('[data-search-pending]')).toBeNull();
    expect(document.querySelector('[data-flight-trigger="AB123"]')).not.toBeNull();
  });

  it('does not ask for a query too short to be worth a week of headlines', async () => {
    openModal();
    await search('ho');
    expect(requests).toEqual([]);
  });

  it('drops results for a query the user has left, and reuses an answer when they return', async () => {
    serverAnswers.set('hormuz', [headline('Strait of Hormuz tanker seized', 'https://www.reuters.com/hormuz')]);
    serverAnswers.set('quake', [headline('Quake shakes northern Chile', 'https://www.reuters.com/quake')]);
    openModal();
    await search('hormuz');
    await search('quake');
    expect(rows().map((row) => row.title)).toEqual(['Quake shakes northern Chile']);
    await search('hormuz');
    expect(rows().map((row) => row.title)).toEqual(['Strait of Hormuz tanker seized']);
    expect(requests).toEqual(['hormuz', 'quake']);
  });

  it('ignores an answer that arrives after the query changed', async () => {
    let release: (value: HistoryHeadline[]) => void = () => {};
    serverAnswers.set('quake', [headline('Quake shakes northern Chile', 'https://www.reuters.com/quake')]);
    openModal();
    provider = new HeadlineHistorySearch({
      fetchHeadlines: (query) => {
        requests.push(query);
        if (query === 'hormuz') return new Promise((resolve) => { release = resolve; });
        return Promise.resolve(serverAnswers.get(query) ?? []);
      },
      publish: (items, refresh) => {
        modal!.registerSource('headline', items, { updateVisibleMetrics: false });
        if (refresh) modal!.refreshResultsInBackground();
      },
      isLoadedMatch: () => false,
      isOpenable: () => true,
      formatAge: () => '5h ago',
      setPending: (pending) => modal!.setResultsPending(pending),
      setTimeout: (callback, delay) => setTimeout(callback, delay),
      clearTimeout: (timer) => clearTimeout(timer),
      now: () => Date.now(),
    });
    await search('hormuz');
    await search('quake');
    release([headline('Strait of Hormuz tanker seized', 'https://www.reuters.com/hormuz')]);
    await settle();
    expect(rows().map((row) => row.title)).toEqual(['Quake shakes northern Chile']);
  });

  it('keeps the loaded results when the server search fails, and retries on the next keystroke', async () => {
    loadedNews = ['Hormuz shipping insurance rises'];
    serverAnswers.set('hormuz', [headline('Strait of Hormuz tanker seized', 'https://www.reuters.com/hormuz')]);
    failNextRequest = true;
    openModal();
    await search('hormuz');
    expect(rows().map((row) => row.title)).toEqual(['Hormuz shipping insurance rises']);
    await search('hormuz ');
    await search('hormuz');
    expect(requests).toEqual(['hormuz', 'hormuz']);
    expect(rows().map((row) => row.title)).toEqual(['Hormuz shipping insurance rises', 'Strait of Hormuz tanker seized']);
  });

  it('keeps the highlighted row highlighted when history results arrive under it', async () => {
    loadedNews = ['Hormuz shipping insurance rises'];
    serverAnswers.set('hormuz', [headline('Strait of Hormuz tanker seized', 'https://www.reuters.com/hormuz')]);
    openModal();
    modal!.registerSource('prediction', [{ id: 'p1', title: 'Hormuz closed by June?', subtitle: '12% probability', data: null }]);
    type('hormuz');
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    press('ArrowDown');
    expect(document.querySelector('.search-result-item.selected .search-result-title')?.textContent).toBe('Hormuz closed by June?');
    await settle();
    expect(rows().map((row) => row.title)).toEqual([
      'Hormuz shipping insurance rises',
      'Strait of Hormuz tanker seized',
      'Hormuz closed by June?',
    ]);
    expect(document.querySelector('.search-result-item.selected .search-result-title')?.textContent).toBe('Hormuz closed by June?');
  });

  it('hands the article link to the selection handler', async () => {
    serverAnswers.set('hormuz', [headline('Strait of Hormuz tanker seized', 'https://www.reuters.com/hormuz')]);
    openModal();
    await search('hormuz');
    press('Enter');
    expect(selected).toHaveLength(1);
    expect(selected[0]!.type).toBe('headline');
    expect((selected[0]!.data as HeadlineHistoryResultData).link).toBe('https://www.reuters.com/hormuz');
  });

  it('empties its source when the modal closes, so nothing fetched for one query outlives it', async () => {
    serverAnswers.set('hormuz', [headline('Strait of Hormuz tanker seized', 'https://www.reuters.com/hormuz')]);
    openModal();
    await search('hormuz');
    expect(modal!.search('hormuz').entityMatches).toHaveLength(1);
    modal!.close();
    await vi.runAllTimersAsync();
    expect(modal!.search('hormuz').entityMatches).toHaveLength(0);
  });

  it('shows history headlines inside the five results a phone gets', async () => {
    loadedNews = ['Hormuz shipping insurance rises'];
    serverAnswers.set('hormuz', [
      headline('Strait of Hormuz tanker seized', 'https://www.reuters.com/1'),
      headline('Hormuz patrols doubled', 'https://www.reuters.com/2'),
      headline('Hormuz transit fees proposed', 'https://www.reuters.com/3'),
    ]);
    openModal('mobile');
    modal!.registerSource('country', Array.from({ length: 4 }, (_, index) => ({ id: `c${index}`, title: `Hormuz state ${index}`, data: null })));
    await search('hormuz');
    expect(rows().map((row) => row.title).slice(0, 3)).toEqual([
      'Hormuz shipping insurance rises',
      'Hormuz patrols doubled',
      'Hormuz transit fees proposed',
    ]);
    expect(rows()).toHaveLength(5);
    // The phone sheet hides subtitles; history headlines carry the class that keeps theirs.
    const marked = [...document.querySelectorAll('.search-result-item.search-result-headline .search-result-title')]
      .map((title) => title.textContent);
    expect(marked).toEqual(['Hormuz patrols doubled', 'Hormuz transit fees proposed']);
  });
});

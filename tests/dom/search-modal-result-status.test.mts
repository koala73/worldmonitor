import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18nEngine } from '@/services/i18n';

import ar from '@/locales/ar.json';
import en from '@/locales/en.json';
import fr from '@/locales/fr.json';

vi.mock('@/config/commands', () => ({ getAllCommands: () => [] }));
vi.mock('@/services/analytics', () => ({ trackSearchUsed: vi.fn() }));
vi.mock('@/utils/focus-trap', () => ({
  createFocusTrap: () => ({ activate: vi.fn(), deactivate: vi.fn() }),
}));
vi.mock('@/utils/overlay-history', () => ({
  overlayHistory: { open: vi.fn(), replace: vi.fn(), close: vi.fn() },
}));

import { SearchModal } from '@/components/SearchModal';

const SEARCH_DEBOUNCE_MS = 180;

let modal: SearchModal | null = null;

beforeAll(() => {
  const resources = {
    ar: ar as Record<string, unknown>,
    en: en as Record<string, unknown>,
    fr: fr as Record<string, unknown>,
  };

  if (!i18nEngine.isInitialized) {
    i18nEngine.init({
      lng: 'en',
      fallbackLng: 'en',
      resources,
    });
  } else {
    for (const [language, bundle] of Object.entries(resources)) {
      i18nEngine.addResourceBundle(language, bundle, true, true);
    }
    i18nEngine.changeLanguage('en');
  }
});

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  document.body.replaceChildren();
});

afterEach(async () => {
  modal?.close('replacement');
  await vi.runAllTimersAsync();
  modal = null;
  document.body.replaceChildren();
  i18nEngine.changeLanguage('en');
  vi.useRealTimers();
});

function openModal(viewport: 'desktop' | 'mobile', titles: string[]): void {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    value: viewport === 'mobile' ? 600 : 1200,
  });

  modal = new SearchModal(document.body, { placeholder: 'Search' });
  modal.setOnFlightSearch(vi.fn());
  modal.registerSource('country', titles.map((title, index) => ({
    id: `result-${index}`,
    title,
    data: null,
  })));
  modal.open();
}

async function search(query: string): Promise<string> {
  const input = document.querySelector<HTMLInputElement>('.search-input');
  expect(input).not.toBeNull();
  input!.value = query;
  input!.dispatchEvent(new Event('input', { bubbles: true }));
  await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);

  const status = document.querySelector<HTMLElement>('.search-results-status');
  expect(status).not.toBeNull();
  expect(status?.getAttribute('role')).toBe('status');
  expect(status?.getAttribute('aria-live')).toBe('polite');
  return status?.textContent ?? '';
}

describe('SearchModal long input', () => {
  it.each(['desktop', 'mobile'] as const)('limits a pasted query on %s', (viewport) => {
    openModal(viewport, ['Suez Canal']);
    const { maxLength } = document.querySelector<HTMLInputElement>('.search-input')!;
    expect(maxLength).toBeGreaterThan(0);
    expect(maxLength).toBeLessThanOrEqual(200);
  });

  it('limits a query set by a link or an agent, which maxlength does not cover', () => {
    openModal('desktop', ['Suez Canal']);
    modal!.applyQuery('word '.repeat(100_000));
    expect(document.querySelector<HTMLInputElement>('.search-input')!.value.length).toBeLessThanOrEqual(200);
  });
});

describe('SearchModal recent searches', () => {
  it('keeps a search saved by another window', () => {
    openModal('desktop', []);
    const save = (term: string) => Reflect.get(modal!, 'saveRecentSearch').call(modal, term);
    save('ukraine');
    localStorage.setItem('worldmonitor_recent_searches', JSON.stringify(['taiwan', 'ukraine']));
    save('suez');
    expect(JSON.parse(localStorage.getItem('worldmonitor_recent_searches')!)).toEqual(['suez', 'taiwan', 'ukraine']);
  });

  it.each(['{}', 'null', '7', '[null, 3, {}]'])('opens and saves when the stored history is %s', (stored) => {
    localStorage.setItem('worldmonitor_recent_searches', stored);
    openModal('desktop', []);
    Reflect.get(modal!, 'saveRecentSearch').call(modal, 'suez');
    expect(JSON.parse(localStorage.getItem('worldmonitor_recent_searches')!)).toEqual(['suez']);
  });

  it('keeps searches the browser refused to save until one is saved', () => {
    const key = 'worldmonitor_recent_searches';
    localStorage.setItem(key, JSON.stringify(['saved']));
    openModal('desktop', []);
    const save = (term: string) => Reflect.get(modal!, 'saveRecentSearch').call(modal, term);
    const spy = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    save('alpha');
    save('bravo');
    modal!.close();
    modal!.open();
    expect(Reflect.get(modal!, 'recentSearches')).toEqual(['bravo', 'alpha', 'saved']);
    spy.mockRestore();
    save('charlie');
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual(['charlie', 'bravo', 'alpha', 'saved']);
  });
});

describe('SearchModal result-status announcements', () => {
  it('applies a SearchAction query to an open modal without a keystroke', () => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 1200,
    });

    modal = new SearchModal(document.body, { placeholder: 'Search' });
    modal.registerSource('country', [{
      id: 'suez-canal',
      title: 'Suez Canal',
      data: null,
    }]);
    modal.open();
    modal.applyQuery('Suez Canal');

    expect(document.querySelector<HTMLInputElement>('.search-input')?.value).toBe('Suez Canal');
    expect(document.querySelector<HTMLElement>('.search-results-status')?.textContent)
      .toBe('1 result for suez canal');
  });

  it.each(['desktop', 'mobile'] as const)(
    'replaces a stale ordinary count with the %s live-flight action after debounce',
    async (viewport) => {
      openModal(viewport, ['Alpha target']);

      expect(await search('alpha')).toBe('1 result for alpha');
      expect(await search('flight AB123')).toBe('1 result for flight ab123');
      expect(document.querySelector('[data-flight-trigger="AB123"]')).not.toBeNull();
    },
  );

  it('uses French singular and plural result sentences in the live region', async () => {
    i18nEngine.changeLanguage('fr');
    openModal('desktop', [
      'Unique beacon',
      'Locale beacon north',
      'Locale beacon south',
    ]);

    expect(await search('unique beacon')).toBe('1 résultat pour unique beacon');
    expect(await search('locale beacon')).toBe('2 résultats pour locale beacon');
  });

  it('uses the Arabic few form for a non-one result count', async () => {
    i18nEngine.changeLanguage('ar');
    openModal('desktop', [
      'Arabic beacon north',
      'Arabic beacon south',
      'Arabic beacon east',
    ]);

    expect(await search('arabic beacon')).toBe('3 نتائج لـ arabic beacon');
  });
});

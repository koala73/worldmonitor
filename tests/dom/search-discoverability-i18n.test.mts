/**
 * The #11544 starter chips and static market rows must render in the selected
 * language. Queries stay English because command keywords are English.
 */
import i18next from 'i18next';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SearchManager } from '@/app/search-manager';
import { SearchModal } from '@/components/SearchModal';
import { querySearchIndex } from '@/components/search-engine';
import de from '@/locales/de.json';
import en from '@/locales/en.json';

const GERMAN_CHIPS = ['Länderübersicht', 'Märkte', 'Naher Osten', 'Öl und Energie', 'Live-Nachrichten'];
const CHIP_QUERIES = ['brief', 'markets', 'middle east', 'oil', 'live news'];

type MarketItem = { id: string; title: string; subtitle: string; searchText?: string; data: unknown };

function staticMarketItems(): MarketItem[] {
  const build = (SearchManager.prototype as unknown as {
    buildMarketSearchItems(this: unknown): MarketItem[];
  }).buildMarketSearchItems;
  return build.call({ ctx: { latestMarkets: [], panelSettings: { markets: { enabled: true } } } });
}

describe('search discoverability strings in German (#11544)', () => {
  let container: HTMLDivElement;
  let modal: SearchModal;

  beforeAll(async () => {
    if (!i18next.isInitialized) {
      await i18next.init({ lng: 'de', fallbackLng: 'en', resources: {}, interpolation: { escapeValue: false } });
    }
    i18next.addResourceBundle('en', 'translation', en, true, true);
    i18next.addResourceBundle('de', 'translation', de, true, true);
    await i18next.changeLanguage('de');
  });

  beforeEach(() => {
    localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    modal = new SearchModal(container);
    modal.setActivePanels(['live-news', 'markets', 'energy', 'middleeast', 'commodities']);
    modal.setAvailablePanels(['live-news', 'markets', 'energy', 'middleeast', 'commodities']);
  });

  afterEach(() => {
    modal.close();
    container.remove();
  });

  it('translates starter chip labels and their group name but keeps the English query', () => {
    modal.open();

    const chips = [...container.querySelectorAll<HTMLButtonElement>('.search-starter-chip')];
    expect(chips.map((el) => el.textContent?.trim())).toEqual(GERMAN_CHIPS);
    expect(chips.map((el) => el.dataset.starterQuery)).toEqual(CHIP_QUERIES);
    expect(container.querySelector('.search-starter-chips')?.getAttribute('aria-label'))
      .toBe('Beliebte Suchanfragen');
  });

  it('translates the zero-result fallback suggestions but keeps the English query', () => {
    modal.open();
    modal.applyQuery('zxqvbnm12345');

    const suggestions = [...container.querySelectorAll<HTMLButtonElement>('[data-suggest-query]')];
    expect(suggestions.map((el) => el.textContent?.trim())).toEqual(GERMAN_CHIPS);
    expect(suggestions.map((el) => el.dataset.suggestQuery)).toEqual(CHIP_QUERIES);
  });

  it('translates static market row subtitles', () => {
    const subtitles = new Set(staticMarketItems().map((item) => item.subtitle));
    expect(subtitles).toEqual(new Set(['Märkte', 'Rohstoffe', 'Krypto']));
  });

  it.each([
    ['crypto', 'Krypto'],
    ['commodities', 'Rohstoffe'],
    ['markets', 'Märkte'],
    ['krypto', 'Krypto'],
    ['rohstoffe', 'Rohstoffe'],
  ])('finds static rows when a German reader types "%s"', (query, subtitle) => {
    const { entityMatches } = querySearchIndex({
      rawInput: query,
      scope: 'all',
      sources: [{ type: 'market', items: staticMarketItems() }],
      commands: [],
      isMobile: false,
      flightPrefixEnabled: false,
      isPanelCommandVisible: () => false,
      isLayerCommandExecutable: () => false,
      isCommandVisible: () => false,
      isResultVisible: () => true,
      resolveCommandLabel: (command) => command.label,
      resolveCommandCategoryLabel: (command) => command.category,
    });
    expect(entityMatches.some((match) => match.result.subtitle === subtitle)).toBe(true);
  });
});

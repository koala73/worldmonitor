import i18next from 'i18next';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as analytics from '@/services/analytics';
import { SearchModal } from '@/components/SearchModal';
import en from '@/locales/en.json';

describe('SearchModal starter chips and zero-result fallback (#11544)', () => {
  let container: HTMLDivElement;
  let modal: SearchModal;

  beforeAll(async () => {
    await i18next.init({
      lng: 'en',
      resources: { en: { translation: en as Record<string, unknown> } },
      interpolation: { escapeValue: false },
    });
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

  it('renders starter quick-jump chips in the empty state and runs the query on click', () => {
    modal.open();

    const chips = [...container.querySelectorAll<HTMLButtonElement>('.search-starter-chip')];
    const labels = chips.map((el) => el.textContent?.trim());
    expect(labels).toEqual([
      'Country Brief',
      'Markets',
      'Middle East',
      'Oil & Energy',
      'Live News',
    ]);

    const marketsChip = chips.find((el) => el.textContent?.trim() === 'Markets')!;
    marketsChip.click();

    const input = container.querySelector<HTMLInputElement>('.search-input')!;
    expect(input.value).toBe('markets');
    expect(container.querySelectorAll('.search-result-item').length).toBeGreaterThan(0);
  });

  it('renders fuzzy suggestions on zero-result typos and keeps polite status announcement', () => {
    const onCommand = vi.fn();
    modal.setOnCommand(onCommand);
    modal.open();

    modal.applyQuery('ukriane');

    const status = container.querySelector('.search-results-status');
    expect(status?.textContent).toContain('ukriane');

    const suggestions = [...container.querySelectorAll<HTMLButtonElement>('.search-empty-suggestion')];
    expect(suggestions.length).toBeGreaterThan(0);
    expect(suggestions.some((btn) => /ukraine/i.test(btn.textContent ?? ''))).toBe(true);

    // ArrowDown highlights the first suggestion, updates ARIA active-descendant,
    // ignores IME composing Enter, and activates on non-composing Enter.
    const input = container.querySelector<HTMLInputElement>('.search-input')!;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true }));
    expect(suggestions[0]?.classList.contains('selected')).toBe(true);
    expect(suggestions[0]?.getAttribute('role')).toBe('option');
    expect(suggestions[0]?.getAttribute('aria-selected')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe(suggestions[0]?.id);

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, cancelable: true }));
    expect(onCommand).not.toHaveBeenCalled();

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    expect(onCommand).toHaveBeenCalledTimes(1);
  });

  it('renders starter fallback suggestions for completely unknown queries (including 3-4 char gibberish) and offers scope reset when scoped', () => {
    modal.open();
    for (const unknown of ['zxqvbnm12345', 'xyz', 'zzzz']) {
      modal.applyQuery(unknown);
      const suggestions = [...container.querySelectorAll<HTMLButtonElement>('.search-empty-suggestion')];
      expect(suggestions.map((b) => b.textContent?.trim()), `starter fallback for "${unknown}"`).toEqual([
        'Country Brief',
        'Markets',
        'Middle East',
        'Oil & Energy',
        'Live News',
      ]);
    }

    // Switch to a narrow scope where a valid country query returns zero results
    const panelsScopeBtn = container.querySelector<HTMLButtonElement>('[data-search-scope="panels"]')!;
    panelsScopeBtn.click();
    modal.applyQuery('ukraine');

    const resetBtn = container.querySelector<HTMLButtonElement>('.search-empty-suggestion--scope');
    expect(resetBtn).not.toBeNull();
    resetBtn!.click();

    // After resetting to 'all', 'ukraine' now finds results
    expect(container.querySelectorAll('.search-result-item').length).toBeGreaterThan(0);

    // Clicking a starter suggestion from a narrow scope switches back to 'all'
    // and emits only a single search-used event for the starter query.
    const actionsScopeBtn = container.querySelector<HTMLButtonElement>('[data-search-scope="actions"]')!;
    actionsScopeBtn.click();
    modal.applyQuery('zxqvbnm12345');
    const searchUsedSpy = vi.spyOn(analytics, 'trackSearchUsed');
    const marketsSuggestion = [...container.querySelectorAll<HTMLButtonElement>('[data-suggest-query]')]
      .find((b) => b.dataset.suggestQuery === 'markets')!;
    marketsSuggestion.click();
    expect(container.querySelectorAll('.search-result-item').length).toBeGreaterThan(0);
    expect(searchUsedSpy).toHaveBeenCalledTimes(1);
    expect(searchUsedSpy).toHaveBeenCalledWith('markets'.length, expect.any(Number));
    searchUsedSpy.mockRestore();
  });
});

/**
 * Flight search lives in Cmd+K: a Flights tab, flight rows read from the query
 * with no command word, answers drawn inside the palette, and Cmd+J as a
 * shortcut to the tab. The old Cmd+J overlay did nothing when a text field had
 * focus and only existed once the Airline Intelligence panel had loaded.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { initTestI18n } from './helpers/i18n.mts';

const trackMock = vi.fn();
const mountFlightAnswer = vi.fn((_container: HTMLElement, _lookup: unknown) => ({ cancel: vi.fn() }));

vi.mock('@/services/analytics', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/analytics')>(),
  track: (...args: unknown[]) => trackMock(...args),
  trackSearchUsed: vi.fn(),
}));
vi.mock('@/utils/focus-trap', () => ({
  createFocusTrap: () => ({ activate: vi.fn(), deactivate: vi.fn() }),
}));
vi.mock('@/utils/overlay-history', () => ({
  overlayHistory: { open: vi.fn(), replace: vi.fn(), close: vi.fn(), top: () => null, reset: vi.fn() },
}));
vi.mock('@/components/flight-answer', () => ({
  mountFlightAnswer: (container: HTMLElement, lookup: unknown) => mountFlightAnswer(container, lookup),
}));

import { EventHandlerManager } from '@/app/event-handlers';
import { SearchModal } from '@/components/SearchModal';
import { getAllCommands } from '@/config/commands';
import { CURATED_COUNTRIES } from '@/config/countries';
import en from '@/locales/en.json';
import { parseFlightLookups } from '@/services/aviation/flight-intent';

let modal: SearchModal | null = null;

function open(): SearchModal {
  modal = new SearchModal(document.body);
  modal.open();
  return modal;
}

const input = (): HTMLInputElement => document.querySelector<HTMLInputElement>('.search-input')!;
const rows = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('.search-results .search-result-item')];
const rowTitles = (): string[] => rows().map((row) => row.querySelector('.search-result-title')?.textContent ?? '');
const answer = (): HTMLElement | null => document.querySelector<HTMLElement>('.search-flight-answer:not([hidden])');

function type(value: string): void {
  input().value = value;
  input().dispatchEvent(new Event('input', { bubbles: true }));
  // The arrows flush the keystroke debounce; down then up leaves the first row selected.
  input().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  input().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
}

function press(key: string, target: HTMLElement = input()): void {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

function clickScope(scope: string): void {
  document.querySelector<HTMLButtonElement>(`.search-scope[data-search-scope="${scope}"]`)!.click();
}

beforeAll(() => initTestI18n());
beforeEach(() => {
  trackMock.mockReset();
  mountFlightAnswer.mockClear();
  localStorage.clear();
  Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
});
afterEach(() => {
  modal?.close();
  modal = null;
  document.body.replaceChildren();
});

describe('flight lookups in Cmd+K', () => {
  it('reads no flight lookup from any command, country or example the palette itself offers', () => {
    const offered = new Set<string>();
    for (const command of getAllCommands()) {
      offered.add(command.label);
      for (const keyword of command.keywords) offered.add(keyword);
    }
    for (const country of Object.values(CURATED_COUNTRIES)) offered.add(country.name);
    for (const [key, value] of Object.entries(en.commands.tips)) {
      if (key.endsWith('Example')) offered.add(value);
    }
    for (const query of ['brief', 'markets', 'middle east', 'oil', 'live news']) offered.add(query);
    expect(offered.size).toBeGreaterThan(300);

    expect([...offered].filter((query) => parseFlightLookups(query, 'all').length > 0)).toEqual([]);
  });

  it('has a Flights tab after the existing ones', () => {
    open();
    const scopes = [...document.querySelectorAll<HTMLElement>('.search-scope[data-search-scope]')].map((el) => el.dataset.searchScope);
    expect(scopes).toEqual(['all', 'signals', 'map', 'panels', 'actions', 'flights']);
    expect(document.querySelector('.search-scope[data-search-scope="flights"]')?.textContent).toContain('Flights');
  });

  it('puts a flight number first in the All tab, ahead of commands', () => {
    open();
    type('EK 3');
    expect(rowTitles()[0]).toBe('Flight status · EK3');
    expect(rows()[0]!.classList.contains('selected')).toBe(true);
  });

  it('puts a route first in the All tab, ahead of the commands its words match', () => {
    open();
    type('London to Dubai');
    expect(rowTitles()[0]).toBe('Search flights · LHR → DXB');
    // The All tab offers the route only; the airports alone are a Flights-tab answer.
    expect(rowTitles().filter((title) => title.startsWith('Airport status'))).toEqual([]);
  });

  it('adds no flight row to an ordinary All-tab search', () => {
    open();
    for (const query of ['Dubai', 'iran', 'ww3', 'brief china', 'oil gas', 'london bombing dubai response', 'tehran tel aviv']) {
      type(query);
      expect(rowTitles().filter((title) => /^(Flight status|Search flights|Airport status)/.test(title)), query).toEqual([]);
    }
  });

  it('reads an airport alone in the Flights tab, and lists no commands there', () => {
    open();
    clickScope('flights');
    type('Dubai');
    expect(rowTitles()).toEqual(['Airport status · DXB']);
    type('London to Dubai');
    expect(rowTitles()).toEqual(['Search flights · LHR → DXB', 'Airport status · LHR, DXB']);
  });

  it('lists live aircraft in the Flights tab without the "flight" prefix', () => {
    const search = open();
    search.registerSource('flight', [{ id: 'abc123', title: 'UAE528', subtitle: 'FL350 · 480 kts', data: { layer: 'flights' } }]);
    clickScope('flights');
    type('uae5');
    expect(rowTitles()).toEqual(['UAE528']);
  });

  it('keeps the "flight" prefix for the live position search, in All and in Flights', () => {
    for (const scope of ['all', 'flights']) {
      const onFlightSearch = vi.fn();
      const search = open();
      search.setOnFlightSearch(onFlightSearch);
      if (scope !== 'all') clickScope(scope);
      type('flight UAE528');
      expect(rowTitles().filter((title) => title.startsWith('Flight status')), scope).toEqual([]);
      press('Enter');
      expect(onFlightSearch, scope).toHaveBeenCalledWith('UAE528');
      expect(mountFlightAnswer).not.toHaveBeenCalled();
      search.close();
      document.body.replaceChildren();
    }
  });

  it('reads "flight London to Dubai" as a route even where the live search is offered', () => {
    const search = open();
    search.setOnFlightSearch(vi.fn());
    for (const query of ['flight London to Dubai', 'flight LHR DXB']) {
      type(query);
      expect(rowTitles()[0], query).toBe('Search flights · LHR → DXB');
    }
  });

  it('reads "flight EK3" as a status lookup even where the live search is offered', () => {
    const onFlightSearch = vi.fn();
    const search = open();
    search.setOnFlightSearch(onFlightSearch);
    type('flight EK3');
    expect(rowTitles()[0]).toBe('Flight status · EK3');
    expect(rowTitles().filter((title) => title.startsWith('Search flights') || title.startsWith('Airport status'))).toEqual([]);
  });

  it('still reads "flight EK3" as a status lookup when the live search is not offered', () => {
    open();
    type('flight EK3');
    expect(rowTitles()[0]).toBe('Flight status · EK3');
  });

  it('asks no source for headlines about a Flights-tab query, and asks once the tab is left', () => {
    const onQueryChange = vi.fn();
    const search = open();
    search.setOnQueryChange(onQueryChange);
    clickScope('flights');
    type('EY63');
    expect(onQueryChange.mock.calls.map(([query]) => query).filter(Boolean)).toEqual([]);
    expect(onQueryChange).toHaveBeenLastCalledWith('');

    clickScope('all');
    expect(onQueryChange).toHaveBeenLastCalledWith('ey63');
  });

  it('teaches the Flights tab by example: three chips that each run a lookup', () => {
    open();
    clickScope('flights');
    const chips = [...document.querySelectorAll<HTMLButtonElement>('.search-results [data-flight-example]')];
    expect(chips.map((chip) => chip.textContent)).toEqual(['EY63', 'London to Dubai', 'DXB']);
    chips[1]!.click();
    expect(input().value).toBe('London to Dubai');
    expect(rowTitles()[0]).toBe('Search flights · LHR → DXB');
  });

  it('reads an uppercase airport code as typed, not lowercased', () => {
    open();
    clickScope('flights');
    type('LAX FOR');
    expect(rowTitles()[0]).toBe('Search flights · LAX → FOR');
  });

  it('treats a change of case as a new query when Enter beats the debounce', async () => {
    open();
    clickScope('flights');
    type('LAX for');
    input().value = 'LAX FOR';
    input().dispatchEvent(new Event('input', { bubbles: true }));
    press('Enter');
    await vi.waitFor(() => expect(mountFlightAnswer).toHaveBeenCalledTimes(1));
    expect(mountFlightAnswer.mock.calls[0]![1]).toEqual({ kind: 'route', origin: 'LAX', destination: 'FOR' });
  });

  it('shows the list for the current text when Back follows an edit', async () => {
    vi.useFakeTimers();
    try {
      open();
      type('EY63');
      input().value = 'EY6';
      input().dispatchEvent(new Event('input', { bubbles: true }));
      rows()[0]!.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(answer()).not.toBeNull();
      press('Escape');
      await vi.advanceTimersByTimeAsync(500);
      expect(answer()).toBeNull();
      expect(rowTitles()[0]).toBe('Flight status · EY6');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the answer open when a keystroke search was still pending', async () => {
    vi.useFakeTimers();
    try {
      open();
      type('EY63');
      input().value = 'EY63 ';
      input().dispatchEvent(new Event('input', { bubbles: true }));
      rows()[0]!.click();
      await vi.advanceTimersByTimeAsync(500);
      expect(answer()).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens the answer inside the palette, and Esc steps back before it closes', async () => {
    const search = open();
    const onSelect = vi.fn();
    search.setOnSelect(onSelect);
    type('London to Dubai');
    press('Enter');

    await vi.waitFor(() => expect(mountFlightAnswer).toHaveBeenCalledTimes(1));
    expect(mountFlightAnswer.mock.calls[0]![1]).toEqual({ kind: 'route', origin: 'LHR', destination: 'DXB' });
    expect(search.isOpen()).toBe(true);
    expect(onSelect).not.toHaveBeenCalled();
    expect(answer()?.textContent).toContain('Search flights · LHR → DXB');
    expect(document.querySelector<HTMLElement>('.search-results')!.hidden).toBe(true);

    press('Escape');
    expect(search.isOpen()).toBe(true);
    expect(answer()).toBeNull();
    expect(rowTitles()[0]).toBe('Search flights · LHR → DXB');
    expect(mountFlightAnswer.mock.results[0]!.value.cancel).toHaveBeenCalledTimes(1);

    press('Escape');
    expect(search.isOpen()).toBe(false);
  });

  it('steps back from the answer with its Back button, a click on a row reopens it', async () => {
    open();
    type('EY63');
    rows()[0]!.click();
    await vi.waitFor(() => expect(mountFlightAnswer).toHaveBeenCalledTimes(1));
    expect(mountFlightAnswer.mock.calls[0]![1]).toEqual({ kind: 'status', flightNumber: 'EY63' });

    answer()!.querySelector<HTMLButtonElement>('[data-flight-answer-back]')!.click();
    expect(answer()).toBeNull();
    expect(rowTitles()[0]).toBe('Flight status · EY63');
  });

  it('returns to the list when the query is edited or Backspace meets an empty box', async () => {
    open();
    type('EY63');
    press('Enter');
    await vi.waitFor(() => expect(answer()).not.toBeNull());
    type('EY6');
    expect(answer()).toBeNull();
    expect(rowTitles()[0]).toBe('Flight status · EY6');

    press('Enter');
    await vi.waitFor(() => expect(answer()).not.toBeNull());
    input().value = '';
    press('Backspace');
    expect(answer()).toBeNull();
  });

  it('keeps the answer on screen when a source refreshes behind it', async () => {
    const search = open();
    type('EY63');
    press('Enter');
    await vi.waitFor(() => expect(answer()).not.toBeNull());
    search.registerSource('news', [{ id: 'n1', title: 'EY63 diverted', data: {} }]);
    search.refreshResultsInBackground();
    search.setResultsPending(true);
    search.setResultsPending(false);
    expect(answer()).not.toBeNull();
    expect(document.querySelector<HTMLElement>('.search-results')!.hidden).toBe(true);
  });

  it('never hands a flight lookup to the agent search path', () => {
    const search = open();
    type('EY63');
    expect(rowTitles()[0]).toBe('Flight status · EY63');
    // WebMcpSearchController ranks with search(): a lookup that spends a
    // metered request must not be in what it can issue or reopen.
    for (const query of ['EY63', 'London to Dubai', 'flight EK3']) {
      const issued = search.search(query, 'all').orderedMatches
        .map((match) => (match.kind === 'command' ? match.title : match.result.title));
      expect(issued.filter((title) => /^(Flight status|Search flights|Airport status)/.test(title)), query).toEqual([]);
    }
    expect(search.search('EY63', 'all').orderedMatches).toEqual([]);
    expect(search.resolveMatchByIdentity(JSON.stringify(['result', 'flight', 'status:EY63:', 'Flight status · EY63', '']))).toBeUndefined();
  });
});

describe('Cmd+J', () => {
  let manager: EventHandlerManager | null = null;
  afterEach(() => {
    manager?.destroy();
    manager = null;
  });

  function setup(searchModal: unknown) {
    const openSearch = vi.fn();
    const ctx = {
      searchModal,
      panels: {},
      panelSettings: {},
      mapLayers: {},
      newsPanels: {},
      isDesktopApp: false,
      container: document.body,
    } as never;
    manager = new EventHandlerManager(ctx, { openSearch } as never);
    manager.setupSearchControls();
    return openSearch;
  }

  it('opens search on the Flights tab, with focus in a text field', () => {
    const openSearch = setup(null);
    const field = document.createElement('input');
    document.body.append(field);
    field.focus();

    const event = new KeyboardEvent('keydown', { key: 'j', metaKey: true, bubbles: true, cancelable: true });
    field.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(openSearch).toHaveBeenCalledTimes(1);
    expect(openSearch.mock.calls[0]![0]).toMatchObject({ scope: 'flights' });
    expect(trackMock).toHaveBeenCalledWith('search-open', { source: 'keyboard-flights' });
  });

  it('switches an open palette to the Flights tab, and closes one already there', () => {
    const search = open();
    const openSearch = setup(search);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'J', ctrlKey: true, cancelable: true }));
    expect(search.isOpen()).toBe(true);
    expect(search.getScope()).toBe('flights');
    expect(document.querySelector('.search-scope[data-search-scope="flights"]')?.getAttribute('aria-pressed')).toBe('true');

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, cancelable: true }));
    expect(search.isOpen()).toBe(false);
    expect(openSearch).not.toHaveBeenCalled();
  });

  it('leaves Cmd+Shift+J to the browser', () => {
    const openSearch = setup(null);
    const event = new KeyboardEvent('keydown', { key: 'j', metaKey: true, shiftKey: true, cancelable: true });
    document.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(openSearch).not.toHaveBeenCalled();
  });

  it('opens on the Flights tab through setScope, which open() alone resets', () => {
    const search = open();
    search.setScope('flights');
    expect(search.getScope()).toBe('flights');
    search.close();
    search.open();
    expect(search.getScope()).toBe('all');
  });

  it('scrolls the Flights tab into view, since the phone rail shows only the first tabs', () => {
    const scrollIntoView = vi.fn();
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    try {
      open().setScope('flights');
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect((scrollIntoView.mock.instances[0] as HTMLElement).dataset.searchScope).toBe('flights');
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });
});

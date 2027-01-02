import { escapeHtml } from '@/utils/sanitize';
import { debounce } from '@/utils';
import { t } from '@/services/i18n';
import { getPanelDisplayName } from '@/services/panel-display-name';
import { trackSearchUsed } from '@/services/analytics';
import { getAllCommands, type Command } from '@/config/commands';
import { isMobileDevice } from '@/utils';
import { setTrustedHtml, trustedHtml } from '@/utils/dom-utils';
import { renderCrosshairIconSvg, renderExpandIconSvg } from '@/utils/ui-icons';
import { createFocusTrap, type FocusTrap } from '@/utils/focus-trap';
import {
  ALL_CHANNEL_TIP_KEYS,
  SEARCH_SCOPES,
  commandMatchesSearchScope,
  idleChipCommandIds,
  panelCommandTargetId,
  resolveIdleSelectionTerm,
  type SearchScope,
} from '@/components/search-scope';
import {
  overlayHistory,
  type OverlayCloseOrigin,
  type OverlayId,
} from '@/utils/overlay-history';
import {
  querySearchIndex,
  searchSourceItemsEqual,
  suggestZeroResultCommands,
  type SearchIndexQueryResult,
} from '@/components/search-engine';
import { decorateSearchResultOptions } from '@/components/search-result-options';
import {
  searchMatchIdentity,
  type SearchCommandMatch,
  type SearchMatch,
  type SearchResult,
  type SearchResultType,
  type SearchableSource,
} from '@/components/search-types';

export type {
  SearchMatch,
  SearchResult,
  SearchResultType,
} from '@/components/search-types';
import { declareOverlay } from '@/utils/open-modal';
import {
  FLIGHT_LOOKUP_EXAMPLES,
  flightLookupId,
  flightLookupSubtitle,
  flightLookupTitle,
  parseFlightLookups,
  type FlightLookup,
} from '@/services/aviation/flight-intent';
import type { FlightAnswerHandle } from '@/components/flight-answer';

const CATEGORY_KEYS: Record<string, string> = {
  navigate: 'commands.categories.navigate',
  layers: 'commands.categories.layers',
  panels: 'commands.categories.panels',
  view: 'commands.categories.view',
  actions: 'commands.categories.actions',
  country: 'commands.categories.country',
};

function resolveCommandLabel(cmd: Command): string {
  const colonIdx = cmd.id.indexOf(':');
  if (colonIdx === -1) return cmd.label;
  const prefix = cmd.id.slice(0, colonIdx);
  const action = cmd.id.slice(colonIdx + 1);

  switch (prefix) {
    case 'nav':
      return `${t('commands.prefixes.map')}: ${t('commands.regions.' + action, { defaultValue: cmd.label })}`;
    case 'country-map':
      return `${t('commands.prefixes.map')}: ${cmd.label}`;
    case 'panel': {
      const fallback = cmd.label.startsWith('Panel: ') ? cmd.label.slice(7) : cmd.label;
      const panelId = panelCommandTargetId(cmd.id) ?? action;
      const panelName = action.includes('@')
        ? fallback
        : getPanelDisplayName(panelId, fallback);
      return `${t('commands.prefixes.panel')}: ${panelName}`;
    }
    case 'country':
      return `${t('commands.prefixes.brief')}: ${cmd.label}`;
    default: {
      const i18nKey = `commands.labels.${cmd.id.replace(':', '.')}`;
      const resolved = t(i18nKey, { defaultValue: '' });
      return resolved || cmd.label;
    }
  }
}

function resolveCategoryLabel(cmd: Command): string {
  const key = CATEGORY_KEYS[cmd.category];
  return key ? t(key, { defaultValue: cmd.category }) : cmd.category;
}

/** Publisher and age, then how many outlets carry the story when more than one does. */
function subtitleWithSources(result: SearchResult): string {
  const count = result.storySources?.length ?? 0;
  return count > 1 ? `${result.subtitle} · ${t('components.insights.sources', { count })}` : result.subtitle ?? '';
}

// A headline from the server history reads as news to the user: same label,
// no second word for the same thing. Its subtitle carries publisher and age.
const RESULT_TYPE_LABEL_KEYS: Partial<Record<SearchResultType, string>> = {
  headline: 'news',
};

/** Every keystroke searches all of the text on the main thread; a pasted article froze the page. */
const SEARCH_QUERY_MAX_LENGTH = 200;
const RECENT_SEARCHES_KEY = 'worldmonitor_recent_searches';
const MAX_RECENT = 8;

/** Sources left out of one query before ranking, so they take none of the capped result slots. */
interface SearchQueryOptions {
  excludeTypes?: readonly SearchResultType[];
}

interface SearchModalOptions {
  placeholder?: string;
  scopes?: readonly [SearchScope, ...SearchScope[]];
}

// Trailing-debounce window for per-keystroke search (#4537). Long enough to
// coalesce fast typing, short enough to feel responsive on settle.
const SEARCH_DEBOUNCE_MS = 180;

const SCOPE_ICONS: Record<SearchScope, string> = {
  all: '\u2318',
  signals: '\u25C9',
  map: renderCrosshairIconSvg('1em'),
  panels: '\u25A6',
  actions: '\u26A1',
  flights: '\u2708\uFE0E',
};

function renderCommandIcon(command: Command): string {
  if (command.id === 'view:fullscreen') return renderExpandIconSvg('1em');
  return escapeHtml(command.icon);
}

const SCOPE_LABELS: Record<SearchScope, string> = {
  all: 'All intel',
  signals: 'Signals',
  map: 'Map',
  panels: 'Panels',
  actions: 'Actions',
  flights: 'Flights',
};

// `query` stays English in every language: command keywords are English.
const STARTER_QUICK_JUMPS: readonly { labelKey: string; defaultLabel: string; query: string }[] = [
  { labelKey: 'modals.search.countryBrief', defaultLabel: 'Country Brief', query: 'brief' },
  { labelKey: 'panels.markets', defaultLabel: 'Markets', query: 'markets' },
  { labelKey: 'header.sourceRegionMiddleEast', defaultLabel: 'Middle East', query: 'middle east' },
  { labelKey: 'modals.search.oilEnergy', defaultLabel: 'Oil & Energy', query: 'oil' },
  { labelKey: 'panels.liveNews', defaultLabel: 'Live News', query: 'live news' },
];

function starterLabel(chip: (typeof STARTER_QUICK_JUMPS)[number]): string {
  return t(chip.labelKey, { defaultValue: chip.defaultLabel });
}

export class SearchModal {
  private container: HTMLElement;
  private overlay: HTMLElement | null = null;
  private focusTrap: FocusTrap | null = null;
  private input: HTMLInputElement | null = null;
  private resultsList: HTMLElement | null = null;
  private resultsStatus: HTMLElement | null = null;
  private resultsObserver: MutationObserver | null = null;
  private chipsContainer: HTMLElement | null = null;
  private scopeContainer: HTMLElement | null = null;
  private closeTimeoutId: ReturnType<typeof setTimeout> | null = null;
  // Invalidates deferred mobile list population when the sheet closes before
  // its first paint (or is immediately reopened).
  private mobileInitialPopulationGeneration = 0;
  // Debounce the per-keystroke search so fast typing runs the command match +
  // sort once after settle, not on every input event — cuts INP processing
  // time (#4537). Programmatic handleSearch() calls (filters, category select)
  // stay immediate; only the input listener routes through this.
  private debouncedSearch = debounce((): void => this.handleSearch(), SEARCH_DEBOUNCE_MS);
  // The query last passed through handleSearch — lets keyboard nav detect when a
  // debounced keystroke search is still pending (results stale vs. current input).
  private lastSearchedQuery = '';
  /** The last searched text as typed: flight codes are case-sensitive (FOR vs for). */
  private lastSearchedInput = '';
  private viewportHandler: (() => void) | null = null;
  private sources: SearchableSource[] = [];
  private searchIndexRevision = 0;
  private results: SearchResult[] = [];
  private commandResults: SearchCommandMatch[] = [];
  /**
   * Flight lookups read from the visible query, listed ahead of commands and
   * results. Built here, not in the search index: search() is what an in-page
   * agent ranks and reopens, and a lookup can spend a metered request.
   */
  private flightLookups: FlightLookup[] = [];
  private flightAnswerEl: HTMLElement | null = null;
  private flightAnswer: FlightAnswerHandle | null = null;
  /** Invalidates an answer whose module is still loading when the user steps back. */
  private flightAnswerGeneration = 0;
  private selectedIndex = 0;
  private emptySuggestionIndex = -1;
  private recentSearches: string[] = [];
  /** Newest first; searches the browser refused to store. */
  private unsavedSearches: string[] = [];
  private onSelect?: (result: SearchResult) => void;
  private onCommand?: (command: Command) => void;
  private onHumanInteraction?: () => void;
  private onQueryChange?: (rawInput: string) => void;
  private onFlightSearch?: (callsign: string) => void;
  /** A source is still fetching results for the visible query. */
  private resultsPending = false;
  private onOpen?: () => void;
  private currentFlightCallsign: string | null = null;
  private flightSearchFired = false;
  private placeholder: string;
  private activePanelIds: Set<string> = new Set();
  /**
   * Panels the user *could* enable on this variant (entitled superset),
   * vs `activePanelIds` which is the currently-enabled subset. A panel in
   * `available` but not `active` is rendered with an "Add" affordance and
   * gets enabled on selection. When unset (size 0) we fall back to
   * active-only gating for back-compat.
   */
  private availablePanelIds: Set<string> = new Set();
  /**
   * Caller-supplied predicate that returns true iff a `layer:<key>` command
   * can actually execute right now (current renderer supports the layer +
   * DeckGL gate for DeckGL-only layers). Hooked from SearchManager so
   * renderer knowledge lives in one place. Defaults to "always true" when
   * not set (back-compat for any instantiator that doesn't wire it).
   */
  private layerExecutableFn: (layerKey: string) => boolean = () => true;
  private commandVisibleFn: (command: Command) => boolean = () => true;
  private resultVisibleFn: (result: SearchResult) => boolean = () => true;
  private isMobile: boolean;
  /** When true, results area shows the full command list (opt-in). Sourced from getAllCommands(); no separate list to maintain. */
  private showingAllCommands = false;
  private activeScope: SearchScope = 'all';
  private readonly scopes: readonly [SearchScope, ...SearchScope[]];
  private quickLaunchExamples: string[] = [];

  constructor(container: HTMLElement, options?: SearchModalOptions) {
    this.container = container;
    this.placeholder = options?.placeholder || t('modals.search.placeholder');
    this.scopes = options?.scopes ?? SEARCH_SCOPES;
    this.isMobile = isMobileDevice();
    this.loadRecentSearches();
  }

  public registerSource(
    type: SearchResultType,
    items: SearchableSource['items'],
    options?: { updateVisibleMetrics?: boolean },
  ): void {
    const existingIndex = this.sources.findIndex(s => s.type === type);
    let indexChanged = true;
    if (existingIndex >= 0) {
      const existing = this.sources[existingIndex];
      indexChanged = !existing || !this.searchItemsEqual(existing.items, items);
      // Always replace the payload so selection revalidation dispatches the
      // freshest live object even when its indexed text did not change.
      this.sources[existingIndex] = { type, items };
    } else {
      this.sources.push({ type, items });
    }
    if (indexChanged) this.searchIndexRevision += 1;
    if (options?.updateVisibleMetrics !== false) this.updateIndexMetrics();
  }

  /** Search the current index without opening or mutating the modal. */
  public search(rawInput: string, scope: SearchScope = this.activeScope, options?: SearchQueryOptions): SearchIndexQueryResult {
    // Viewport width can change while the lazy manager stays alive. Re-read
    // the responsive mode so programmatic and visible searches use identical
    // caps/order at the current viewport. Do not mutate the current open
    // session's mode: close/history semantics must match how it was opened.
    const currentViewportIsMobile = isMobileDevice();
    return querySearchIndex({
      rawInput,
      scope,
      sources: options?.excludeTypes?.length
        ? this.sources.filter((source) => !options.excludeTypes?.includes(source.type))
        : this.sources,
      commands: getAllCommands(),
      isMobile: currentViewportIsMobile,
      flightPrefixEnabled: !!this.onFlightSearch,
      isPanelCommandVisible: (panelId) => this.isPanelCommandVisible(panelId),
      isLayerCommandExecutable: (layerKey) => this.layerExecutableFn(layerKey),
      isCommandVisible: (command) => this.commandVisibleFn(command),
      isResultVisible: (result) => this.resultVisibleFn(result),
      resolveCommandLabel,
      resolveCommandCategoryLabel: resolveCategoryLabel,
    });
  }

  public getSearchIndexRevision(): number {
    return this.searchIndexRevision;
  }

  /** Resolve a previously issued identity from registered sources, not the ranked window. */
  public resolveMatchByIdentity(identity: string): SearchMatch | undefined {
    for (const source of this.sources) {
      for (const item of source.items) {
        const match: SearchMatch = {
          kind: 'result',
          score: 0,
          result: {
            type: source.type,
            id: item.id,
            title: item.title,
            subtitle: item.subtitle,
            data: item.data,
          },
        };
        if (searchMatchIdentity(match) === identity) return match;
      }
    }
    for (const command of getAllCommands()) {
      const match: SearchMatch = {
        kind: 'command',
        score: 0,
        title: resolveCommandLabel(command),
        subtitle: resolveCategoryLabel(command),
        command,
      };
      if (searchMatchIdentity(match) === identity) return match;
    }
    return undefined;
  }

  /** Drop debounce, close, and mobile-population work during manager teardown. */
  public cancelPendingWork(): void {
    this.debouncedSearch.cancel();
    this.mobileInitialPopulationGeneration += 1;
    if (this.closeTimeoutId) {
      clearTimeout(this.closeTimeoutId);
      this.closeTimeoutId = null;
    }
  }

  public setOnSelect(callback: (result: SearchResult) => void): void {
    this.onSelect = callback;
  }

  public setOnCommand(callback: (command: Command) => void): void {
    this.onCommand = callback;
  }

  public setOnHumanInteraction(callback: () => void): void {
    this.onHumanInteraction = callback;
  }

  public setOnFlightSearch(callback: (callsign: string) => void): void {
    this.onFlightSearch = callback;
  }

  /**
   * Called with the lowercased input each time the visible query is searched,
   * and with '' when the query is cleared or the modal closes. A source that
   * fetches results for the query (headline history) listens here.
   */
  public setOnQueryChange(callback: (rawInput: string) => void): void {
    this.onQueryChange = callback;
  }

  /**
   * A source is fetching results for the visible query (true) or has finished
   * (false). While it is fetching, an empty list reads "Loading..." instead of
   * "No results": the answer is not known yet.
   */
  public setResultsPending(pending: boolean): void {
    if (this.resultsPending === pending) return;
    this.resultsPending = pending;
    // Turning it on happens inside the search that is about to render. Turning
    // it off must repaint an empty list, or it would say "Loading..." forever.
    if (pending || !this.overlay || this.totalResultCount > 0 || this.flightAnswerEl) return;
    const query = (this.input?.value.toLowerCase() ?? '').trim();
    if (!query || query !== this.lastSearchedQuery || this.currentFlightCallsign) return;
    this.renderResults();
  }

  public setHistoryCoverage(coverage: 'unavailable' | number | null): void {
    this.overlay?.querySelector('[data-search-coverage]')?.remove();
    if (coverage === null || !this.resultsList) return;
    const notice = document.createElement('div');
    notice.dataset.searchCoverage = '';
    notice.setAttribute('role', 'status');
    notice.textContent = coverage === 'unavailable'
      ? t('modals.search.historyUnavailable')
      : t('modals.search.historyLimited', { hours: coverage });
    this.resultsList.before(notice);
  }

  /** Runs each time the palette opens, so a source can refresh without a per-keystroke fetch. */
  public setOnOpen(callback: () => void): void {
    this.onOpen = callback;
  }

  public refreshSearch(): void {
    // An open flight answer owns the palette until the user steps back.
    if (this.overlay && !this.flightAnswerEl) this.handleSearch();
  }

  /**
   * Re-render the current query after a source filled in on its own (a fetch
   * finishing while the list is on screen). Unlike refreshSearch, the row the
   * user has highlighted stays highlighted, the search is not counted again,
   * and the query-change listener is not called again.
   */
  public refreshResultsInBackground(): void {
    if (!this.overlay || this.flightAnswerEl) return;
    const rawInput = this.input?.value.toLowerCase() || '';
    const query = rawInput.trim();
    // A newer keystroke is still pending: its own search will read the source.
    // A "flight <callsign>" lookup owns the list while it runs.
    if (!query || query !== this.lastSearchedQuery || this.currentFlightCallsign) return;
    const selectedIdentity = this.selectedRowIdentity();
    const matches = this.search(rawInput, this.activeScope);
    this.commandResults = matches.commandMatches;
    this.results = matches.entityMatches.map((match) => match.result);
    this.flightLookups = this.readFlightLookups(this.input?.value ?? '');
    this.selectedIndex = selectedIdentity ? this.rowIndexOf(selectedIdentity) : 0;
    this.renderResults();
  }

  public setActivePanels(panelIds: string[], options?: { updateVisibleMetrics?: boolean }): void {
    const next = new Set(panelIds);
    if (this.stringSetsEqual(this.activePanelIds, next)) return;
    this.activePanelIds = next;
    this.searchIndexRevision += 1;
    if (options?.updateVisibleMetrics !== false) this.updateIndexMetrics();
  }

  public setAvailablePanels(panelIds: string[], options?: { updateVisibleMetrics?: boolean }): void {
    const next = new Set(panelIds);
    if (this.stringSetsEqual(this.availablePanelIds, next)) return;
    this.availablePanelIds = next;
    this.searchIndexRevision += 1;
    if (options?.updateVisibleMetrics !== false) this.updateIndexMetrics();
  }

  /** A panel command is shown iff enabled OR available-to-add (back-compat: active-only when no available set). */
  private isPanelCommandVisible(panelId: string): boolean {
    if (this.availablePanelIds.size === 0) return this.activePanelIds.has(panelId);
    return this.activePanelIds.has(panelId) || this.availablePanelIds.has(panelId);
  }

  /** True when a panel command would add a currently-disabled panel (drives the "Add" affordance). */
  private isAddablePanel(cmd: Command): boolean {
    const id = panelCommandTargetId(cmd.id);
    return !!id && !this.activePanelIds.has(id) && this.availablePanelIds.has(id);
  }

  public setLayerExecutableFn(fn: (layerKey: string) => boolean): void {
    this.layerExecutableFn = fn;
    this.searchIndexRevision += 1;
    this.updateIndexMetrics();
  }

  public setCommandVisibleFn(fn: (command: Command) => boolean): void {
    this.commandVisibleFn = fn;
    this.searchIndexRevision += 1;
    this.updateIndexMetrics();
  }

  public setResultVisibleFn(fn: (result: SearchResult) => boolean): void {
    this.resultVisibleFn = fn;
    this.searchIndexRevision += 1;
    this.updateIndexMetrics();
  }

  private searchItemsEqual(
    left: SearchableSource['items'],
    right: SearchableSource['items'],
  ): boolean {
    return searchSourceItemsEqual(left, right);
  }

  private stringSetsEqual(left: Set<string>, right: Set<string>): boolean {
    return left.size === right.size && [...left].every((value) => right.has(value));
  }

  public open(replaceOverlayId?: OverlayId): void {
    if (this.closeTimeoutId) {
      clearTimeout(this.closeTimeoutId);
      this.closeTimeoutId = null;
      this.overlay?.remove();
      this.overlay = null;
      // remove() deferred state reset never ran — clear selection/results now
      // so a mid-close reopen does not inherit the prior session index.
      this.input = null;
      this.resultsList = null;
      this.chipsContainer = null;
      this.scopeContainer = null;
      this.results = [];
      this.commandResults = [];
      this.flightLookups = [];
      this.dropFlightAnswer();
      this.selectedIndex = 0;
      this.lastSearchedQuery = '';
      this.lastSearchedInput = '';
    }
    if (this.overlay) return;
    this.isMobile = isMobileDevice();
    this.currentFlightCallsign = null;
    this.flightSearchFired = false;
    this.selectedIndex = 0;
    this.lastSearchedQuery = '';
    this.lastSearchedInput = '';
    this.activeScope = this.scopes[0];
    this.quickLaunchExamples = [];
    this.createModal();
    if (this.overlay) {
      this.focusTrap = createFocusTrap(this.overlay, { initialFocus: () => this.input });
      this.focusTrap.activate();
    }
    this.showingAllCommands = false;
    if (this.isMobile) {
      const close = (origin: OverlayCloseOrigin) => this.close(origin);
      if (replaceOverlayId) overlayHistory.replace(replaceOverlayId, 'search', close);
      else overlayHistory.open('search', close);
      this.scheduleMobileInitialPopulation();
    } else {
      this.showRecentOrEmpty();
    }
    this.onOpen?.();
  }

  public close(origin: OverlayCloseOrigin = 'control'): void {
    this.onHumanInteraction?.();
    this.closeInternal(origin);
  }

  private closeInternal(origin: OverlayCloseOrigin): void {
    // Drop any pending debounced search so it can't fire against a torn-down modal.
    this.debouncedSearch.cancel();
    // The query is over: a source fetching for it stops and drops its results.
    this.onQueryChange?.('');
    this.focusTrap?.deactivate();
    this.focusTrap = null;
    this.dropFlightAnswer();
    this.mobileInitialPopulationGeneration += 1;
    if (this.isMobile && origin === 'control') overlayHistory.close('search');
    if (this.viewportHandler && window.visualViewport) {
      window.visualViewport.removeEventListener('resize', this.viewportHandler);
      this.viewportHandler = null;
    }
    if (this.overlay) {
      this.overlay.classList.remove('open');
      const remove = () => {
        this.resultsObserver?.disconnect();
        this.resultsObserver = null;
        this.overlay?.remove();
        this.overlay = null;
        this.input = null;
        this.resultsList = null;
        this.chipsContainer = null;
        this.scopeContainer = null;
        this.results = [];
        this.commandResults = [];
        this.flightLookups = [];
        this.selectedIndex = 0;
        this.currentFlightCallsign = null;
        this.flightSearchFired = false;
      };
      if (this.isMobile) {
        this.closeTimeoutId = setTimeout(() => {
          this.closeTimeoutId = null;
          remove();
        }, 300);
      } else {
        remove();
      }
    }
  }

  public isOpen(): boolean {
    return this.overlay !== null;
  }

  /** Close the palette before an agent reveals a selected dashboard target. */
  public closeForProgrammaticSelection(): void {
    if (this.overlay) this.closeInternal('control');
  }

  /**
   * Keep the tap frame limited to the sheet shell. The results list and command
   * chips can create several nodes plus event listeners, which otherwise makes
   * the first sheet presentation compete with the FAB interaction (#5158).
   */
  private scheduleMobileReveal(overlay: HTMLElement): void {
    requestAnimationFrame(() => {
      // The sheet can close or be replaced before its queued reveal runs. Do
      // not let stale work reopen an outgoing or removed overlay.
      if (this.overlay !== overlay || this.closeTimeoutId !== null) return;
      overlay.classList.add('open');
    });
  }

  private scheduleMobileInitialPopulation(): void {
    const generation = ++this.mobileInitialPopulationGeneration;
    // The first frame reveals the sheet; the second runs after that paint. Do
    // not use the startup after-paint scheduler here: it can wait for load and
    // idle time even though this is an already-interactive control.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        // A close/reopen or an immediate keystroke owns the content now; never
        // overwrite its current results with the initial empty/recent state.
        if (generation !== this.mobileInitialPopulationGeneration || !this.overlay || this.input?.value) return;
        this.showRecentOrEmpty();
        this.renderChips();
      });
    });
  }

  private createModal(): void {
    const hasCommands = this.getVisibleCommandCount() > 0;
    this.overlay = document.createElement('div');
    this.overlay.setAttribute('role', 'dialog');
    this.overlay.setAttribute('aria-modal', 'true');
    declareOverlay(this.overlay, { reload: 'blocking' });
    this.overlay.setAttribute('aria-label', hasCommands ? 'World Monitor intelligence command deck' : this.placeholder);
    this.overlay.dataset.searchScope = this.activeScope;
    // Claim human authority in capture phase, before a click can close the
    // palette or start a new selection. Keyboard-generated clicks have no
    // pointerdown, while pointer gestures may not produce a click, so retain
    // both event types; cancellation is intentionally idempotent.
    const notifyHumanInteraction = (): void => this.onHumanInteraction?.();
    this.overlay.addEventListener('pointerdown', notifyHumanInteraction, { capture: true });
    this.overlay.addEventListener('click', notifyHumanInteraction, { capture: true });

    if (this.isMobile) {
      this.overlay.className = 'search-overlay search-mobile';
      setTrustedHtml(this.overlay, trustedHtml(`
        <div class="search-sheet">
          <div class="search-sheet-handle"></div>
          <div class="search-mobile-ident">
            <span>WM // ${hasCommands ? 'COMMAND DECK' : escapeHtml(this.placeholder)}</span>
          </div>
          <div class="search-sheet-header">
            <span class="search-sheet-icon" aria-hidden="true"></span>
            <input type="text" class="search-input" maxlength="${SEARCH_QUERY_MAX_LENGTH}" placeholder="${this.placeholder}" aria-label="${this.placeholder}" autofocus />
            <button class="search-sheet-cancel" aria-label="Close">\u00D7</button>
          </div>
          ${this.renderScopeMarkup()}
          <div class="search-sheet-chips"></div>
          <div class="search-results"></div>
          <div class="search-flight-answer" hidden></div>
          <div class="search-results-status wm-visually-hidden"></div>
        </div>
      `, "legacy direct innerHTML migration"));

      this.overlay.addEventListener('click', (e) => {
        if (e.target === this.overlay) this.close();
      });

      this.overlay.querySelector('.search-sheet-cancel')?.addEventListener('click', () => this.close());

      this.chipsContainer = this.overlay.querySelector('.search-sheet-chips');

      this.container.appendChild(this.overlay);
      this.scheduleMobileReveal(this.overlay);

      const sheet = this.overlay.querySelector('.search-sheet') as HTMLElement | null;
      if (sheet && window.visualViewport) {
        const vv = window.visualViewport;
        this.viewportHandler = () => {
          if (!sheet.isConnected) return;
          sheet.style.maxHeight = `${vv.height * 0.85}px`;
        };
        vv.addEventListener('resize', this.viewportHandler);
      }
    } else {
      this.overlay.className = 'search-overlay';
      setTrustedHtml(this.overlay, trustedHtml(`
        <div class="search-modal">
          <div class="search-command-topline">
            <div class="search-command-ident">
              <span class="search-command-mark" aria-hidden="true"><i></i></span>
              <span>WM // ${hasCommands ? 'INTELLIGENCE COMMAND DECK' : escapeHtml(this.placeholder)}</span>
            </div>
            <div class="search-command-metrics" aria-label="Search index status">
              <span><strong data-search-entity-count>${this.getIndexedEntityCount()}</strong> SIGNALS</span>
              <span><strong data-search-command-count>${this.getVisibleCommandCount()}</strong> OPS</span>
            </div>
          </div>
          <div class="search-header">
            <span class="search-icon" aria-hidden="true"></span>
            <input type="text" class="search-input" maxlength="${SEARCH_QUERY_MAX_LENGTH}" placeholder="${this.placeholder}" aria-label="${this.placeholder}" autofocus />
            <kbd class="search-kbd">ESC</kbd>
          </div>
          ${this.renderScopeMarkup()}
          <div class="search-results"></div>
          <div class="search-flight-answer" hidden></div>
          <div class="search-results-status wm-visually-hidden"></div>
          <div class="search-footer">
            <span><kbd>\u2191\u2193</kbd> ${t('modals.search.navigate')}</span>
            <span><kbd>\u21B5</kbd> ${t('modals.search.select')}</span>
            <span><kbd>esc</kbd> ${t('modals.search.close')}</span>
          </div>
        </div>
      `, "legacy direct innerHTML migration"));

      this.overlay.addEventListener('click', (e) => {
        if (e.target === this.overlay) this.close();
      });

      this.container.appendChild(this.overlay);
    }

    this.input = this.overlay.querySelector('.search-input');
    this.resultsList = this.overlay.querySelector('.search-results');
    this.resultsStatus = this.overlay.querySelector('.search-results-status');
    this.scopeContainer = this.overlay.querySelector('.search-scope-rail');

    // Combobox/listbox contract: results are options, arrow-key selection is
    // reported through aria-activedescendant (see decorateResultOptions).
    if (this.input && this.resultsList) {
      this.resultsList.id = 'searchResultsListbox';
      this.resultsList.setAttribute('role', 'listbox');
      this.input.setAttribute('role', 'combobox');
      this.input.setAttribute('aria-expanded', 'true');
      this.input.setAttribute('aria-controls', 'searchResultsListbox');
      this.input.setAttribute('aria-autocomplete', 'list');
      // Every render path replaces the listbox's children wholesale; the
      // observer re-applies option semantics without each path having to know.
      this.resultsObserver?.disconnect();
      this.resultsObserver = new MutationObserver(() => this.decorateResultOptions());
      this.resultsObserver.observe(this.resultsList, { childList: true, subtree: true });
    }
    // Combobox search results are async to the typing ear: without a polite
    // status region, a screen-reader user never hears how many results (or
    // "no results") the last keystroke produced (#7023).
    if (this.resultsStatus) {
      this.resultsStatus.setAttribute('role', 'status');
      this.resultsStatus.setAttribute('aria-live', 'polite');
    }

    this.input?.addEventListener('input', () => {
      this.onHumanInteraction?.();
      // An edit leaves the answer at once: it would otherwise stay on screen,
      // answering the old query, until the debounce fires.
      if (this.flightAnswerEl) {
        this.debouncedSearch.cancel();
        this.handleSearch();
        return;
      }
      this.debouncedSearch();
    });
    this.input?.addEventListener('keydown', (e) => this.handleKeydown(e));
    this.overlay.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && e.target !== this.input) this.handleKeydown(e);
    });
    this.overlay.querySelector<HTMLElement>('.search-flight-answer')?.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('[data-flight-answer-back]')) this.closeFlightAnswer();
    });
    this.scopeContainer?.querySelectorAll<HTMLButtonElement>('[data-search-scope]').forEach((button) => {
      button.addEventListener('click', () => {
        const scope = button.dataset.searchScope as SearchScope | undefined;
        if (scope && this.scopes.includes(scope)) this.setActiveScope(scope);
      });
    });
  }

  private renderScopeMarkup(): string {
    const buttons = this.scopes.map((scope) => `
      <button
        type="button"
        class="search-scope${scope === this.activeScope ? ' active' : ''}"
        data-search-scope="${scope}"
        aria-pressed="${scope === this.activeScope}"
      ><span aria-hidden="true">${SCOPE_ICONS[scope]}</span>${escapeHtml(SCOPE_LABELS[scope])}</button>
    `).join('');

    return `<div class="search-scope-rail" role="toolbar" aria-label="Filter intelligence search">${buttons}</div>`;
  }

  public getScope(): SearchScope {
    return this.activeScope;
  }

  /** Switch the open palette to a tab, as a click on it does. open() always starts on the first tab. */
  public setScope(scope: SearchScope): void {
    if (this.overlay && this.scopes.includes(scope)) this.setActiveScope(scope);
  }

  private setActiveScope(scope: SearchScope, options?: { skipSearch?: boolean }): void {
    if (this.activeScope === scope) return;
    this.closeFlightAnswer(false);
    this.activeScope = scope;
    this.showingAllCommands = false;
    this.selectedIndex = 0;
    this.emptySuggestionIndex = -1;
    this.quickLaunchExamples = [];
    this.debouncedSearch.cancel();
    // Invalidate deferred mobile initial population so it cannot repaint the
    // previous channel after the operator already switched scopes.
    if (this.isMobile) this.mobileInitialPopulationGeneration += 1;
    if (this.overlay) this.overlay.dataset.searchScope = scope;
    this.scopeContainer?.querySelectorAll<HTMLButtonElement>('[data-search-scope]').forEach((button) => {
      const active = button.dataset.searchScope === scope;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
      // The phone rail scrolls sideways and shows only the first tabs.
      if (active) button.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    });

    if (options?.skipSearch) return;
    if (this.input?.value.trim()) this.handleSearch();
    else this.showRecentOrEmpty();
    if (this.isMobile) this.renderChips(this.input?.value.trim());
  }

  private getIndexedEntityCount(): number {
    return this.sources.reduce((count, source) => count + source.items.length, 0);
  }

  private getVisibleCommandCount(): number {
    return getAllCommands().filter((command) => {
      if (!this.commandVisibleFn(command)) return false;
      const panelId = panelCommandTargetId(command.id);
      if (panelId && !this.isPanelCommandVisible(panelId)) return false;
      if (command.id.startsWith('layer:') && !this.layerExecutableFn(command.id.slice(6))) return false;
      return true;
    }).length;
  }

  private updateIndexMetrics(): void {
    const entityCount = this.overlay?.querySelector<HTMLElement>('[data-search-entity-count]');
    const commandCount = this.overlay?.querySelector<HTMLElement>('[data-search-command-count]');
    if (entityCount) entityCount.textContent = String(this.getIndexedEntityCount());
    if (commandCount) commandCount.textContent = String(this.getVisibleCommandCount());
  }

  private handleSearch(): void {
    // A programmatic refresh can render while the mobile sheet's initial
    // population is still deferred. Its results now own the list.
    if (this.isMobile) this.mobileInitialPopulationGeneration += 1;
    // The query changed or was re-run: the list it produces replaces any answer.
    this.closeFlightAnswer(false);
    const rawInput = this.input?.value.toLowerCase() || '';
    const query = rawInput.trim();
    // Record what we actually searched so flushPendingSearch can detect stale results.
    this.lastSearchedQuery = query;
    this.lastSearchedInput = (this.input?.value ?? '').trim();

    if (!query) {
      this.onQueryChange?.('');
      this.showingAllCommands = false;
      this.commandResults = [];
      this.flightLookups = [];
      // Drop flight trigger state so Enter on the idle deck cannot re-fire a
      // prior "flight …" search after the operator cleared the input.
      this.currentFlightCallsign = null;
      this.flightSearchFired = false;
      this.selectedIndex = 0;
      this.emptySuggestionIndex = -1;
      this.showRecentOrEmpty();
      if (this.isMobile) this.renderChips();
      return;
    }

    // The listener fetches headlines for the query. The Flights tab lists none,
    // so there it hears the query as cleared: no request, no "Loading...".
    this.onQueryChange?.(this.activeScope === 'flights' ? '' : rawInput);

    const matches = this.search(rawInput, this.activeScope);
    this.currentFlightCallsign = matches.flightCallsign;
    this.flightSearchFired = false;
    this.commandResults = matches.commandMatches;
    this.results = matches.entityMatches.map((match) => match.result);
    // "flight <callsign>" asks for a live position. A flight number ("flight
    // EK3") or a route ("flight London to Dubai") is also a lookup; an ADS-B
    // callsign ("flight UAE528") is not, and keeps the live search to itself.
    const lookups = this.readFlightLookups(this.input?.value ?? '');
    this.flightLookups = matches.flightCallsign
      ? lookups.filter((lookup) => lookup.kind !== 'airport')
      : lookups;

    trackSearchUsed(query.length, this.totalResultCount);
    this.selectedIndex = 0;
    this.emptySuggestionIndex = -1;
    this.quickLaunchExamples = [];
    this.renderResults();
    if (this.isMobile) this.renderChips(query);
  }

  /** The Flights tab reads every flying-shaped query; elsewhere only the All tab offers a lookup. */
  /** Takes the input as typed: case tells "FOR" (Fortaleza) from "for". */
  private readFlightLookups(rawInput: string): FlightLookup[] {
    if (!this.scopes.includes('flights')) return [];
    if (this.activeScope === 'flights') return parseFlightLookups(rawInput, 'flights');
    return this.activeScope === 'all' ? parseFlightLookups(rawInput, 'all') : [];
  }

  /** What the highlighted row points at, so a background refresh can keep it highlighted. */
  private selectedRowIdentity(): string | null {
    const lookup = this.flightLookups[this.selectedIndex];
    if (lookup) return `lookup:${flightLookupId(lookup)}`;
    const command = this.commandResults[this.selectedIndex - this.flightLookups.length]?.command;
    if (command) return `command:${command.id}`;
    const result = this.results[this.selectedIndex - this.flightLookups.length - this.commandResults.length];
    return result ? `${result.type}:${result.id}` : null;
  }

  private rowIndexOf(identity: string): number {
    const lookupIndex = this.flightLookups.findIndex((lookup) => `lookup:${flightLookupId(lookup)}` === identity);
    if (lookupIndex >= 0) return lookupIndex;
    const commandIndex = this.commandResults.findIndex(({ command }) => `command:${command.id}` === identity);
    if (commandIndex >= 0) return this.flightLookups.length + commandIndex;
    const resultIndex = this.results.findIndex((result) => `${result.type}:${result.id}` === identity);
    return resultIndex >= 0 ? this.flightLookups.length + this.commandResults.length + resultIndex : 0;
  }

  private showRecentOrEmpty(): void {
    this.results = [];
    this.commandResults = [];
    this.flightLookups = [];
    this.quickLaunchExamples = [];
    // Keep keyboard highlight aligned with the freshly painted idle list.
    this.selectedIndex = 0;

    if (this.showingAllCommands) {
      this.renderAllCommandsList();
      return;
    }

    if (this.activeScope === 'all' && this.recentSearches.length > 0) {
      this.renderRecent();
    } else {
      this.renderEmpty();
    }
  }

  private renderRecent(): void {
    if (!this.resultsList) return;

    setTrustedHtml(this.resultsList, trustedHtml(`<div class="search-section-header">${t('modals.search.recent')}</div>`, "legacy direct innerHTML migration"));

    this.recentSearches.forEach((term, i) => {
      const item = document.createElement('div');
      item.className = `search-result-item recent${i === this.selectedIndex ? ' selected' : ''}`;
      item.dataset.recent = term;

      const icon = document.createElement('span');
      icon.className = 'search-result-icon';
      icon.textContent = '\u{1F553}';

      const title = document.createElement('span');
      title.className = 'search-result-title';
      title.textContent = term;

      item.appendChild(icon);
      item.appendChild(title);

      item.addEventListener('click', () => {
        this.applyProgrammaticQuery(term);
      });

      this.resultsList?.appendChild(item);
    });

    this.appendSeeAllCommandsLink();
  }

  private renderEmpty(): void {
    if (!this.resultsList) return;

    // All-channel tips are driven by ALL_CHANNEL_TIP_KEYS (pre-deck inventory).
    // Channel scopes keep a narrower, task-focused set.
    const hasFlight = this.sources.some((source) => source.type === 'flight');
    const tipMeta: Record<string, { icon: string }> = {
      'commands.tips.map': { icon: renderCrosshairIconSvg('1em') },
      'commands.tips.panel': { icon: '\u25A6' },
      'commands.tips.brief': { icon: '\u25C9' },
      'commands.tips.layers': { icon: '\u26A1' },
      'commands.tips.time': { icon: '\u23F1\uFE0F' },
      'commands.tips.settings': { icon: '\u2699\uFE0F' },
      'commands.tips.flight': { icon: '\u2708\uFE0F' },
    };
    const toTip = (key: string) => ({
      icon: tipMeta[key]?.icon ?? '\u2022',
      key,
      exampleKey: `${key}Example`,
    });
    const flightTip = hasFlight ? [toTip('commands.tips.flight')] : [];
    const allChannelTips = ALL_CHANNEL_TIP_KEYS
      .filter((key) => key !== 'commands.tips.flight' || hasFlight)
      .map((key) => toTip(key));
    const allTips: Record<SearchScope, { icon: string; key: string; exampleKey: string }[]> = {
      all: allChannelTips,
      signals: [
        toTip('commands.tips.brief'),
        ...flightTip,
      ],
      map: [
        toTip('commands.tips.map'),
        { icon: '\u25C8', key: 'commands.tips.layers', exampleKey: 'commands.tips.layersExample' },
      ],
      panels: [
        toTip('commands.tips.panel'),
      ],
      actions: [
        toTip('commands.tips.time'),
        toTip('commands.tips.settings'),
      ],
      // Taught by the example chips below, which run as typed.
      flights: [],
    };
    // All shows the full pre-deck pool (up to 7 with flight). Scoped channels stay compact.
    const tipLimit = this.activeScope === 'all'
      ? (this.isMobile ? 3 : 7)
      : (this.isMobile ? 2 : 4);
    const tips = this.getVisibleCommandCount() > 0 ? allTips[this.activeScope].slice(0, tipLimit) : [];
    this.quickLaunchExamples = tips.map((tip) => t(tip.exampleKey));

    const showStarterChips = this.activeScope === 'all' && this.getVisibleCommandCount() > 0;
    const starterChipsHtml = this.activeScope === 'flights'
      ? this.renderFlightExampleChips('search-starter-chip')
      : showStarterChips
      ? `<div class="search-starter-chips" aria-label="${escapeHtml(t('modals.search.popularSearches', { defaultValue: 'Popular searches' }))}">${STARTER_QUICK_JUMPS.map((chip) => (
          `<button type="button" class="search-starter-chip" data-starter-query="${escapeHtml(chip.query)}">${escapeHtml(starterLabel(chip))}</button>`
        )).join('')}</div>`
      : '';
    const headerLabel = this.activeScope === 'flights'
      ? 'Type a flight number, a route or an airport'
      : this.getVisibleCommandCount() > 0 ? t('modals.search.empty') : escapeHtml(this.placeholder);

    let html = `
      <div class="search-section-header search-launch-header">
        <span>${headerLabel}</span>
      </div>
      ${starterChipsHtml}
      <div class="search-launch-grid">`;
    tips.forEach((tip, i) => {
      const example = t(tip.exampleKey);
      html += `
        <div class="search-result-item tip-item${i === this.selectedIndex ? ' selected' : ''}" data-tip-example="${escapeHtml(example)}">
          <span class="search-result-icon" aria-hidden="true">${tip.icon}</span>
          <div class="search-result-content">
            <div class="search-result-title">${escapeHtml(t(tip.key))}</div>
            <div class="search-result-subtitle">${escapeHtml(example)}</div>
          </div>
          <span class="search-launch-arrow" aria-hidden="true">\u2192</span>
        </div>`;
    });
    html += '</div>';

    setTrustedHtml(this.resultsList, trustedHtml(html, "legacy direct innerHTML migration"));

    this.resultsList.querySelectorAll<HTMLButtonElement>('.search-starter-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        const query = btn.dataset.starterQuery || '';
        if (query) this.applyProgrammaticQuery(query);
      });
    });

    this.resultsList.querySelectorAll('.tip-item').forEach((el) => {
      el.addEventListener('click', () => {
        const example = (el as HTMLElement).dataset.tipExample || '';
        this.applyProgrammaticQuery(example);
      });
    });
    this.wireFlightExampleChips();

    // No command belongs to the Flights tab, so there is no list to offer.
    if (this.activeScope !== 'flights') this.appendSeeAllCommandsLink();
  }

  private renderFlightExampleChips(chipClass: string): string {
    return `<div class="search-starter-chips" aria-label="Example flight searches">${FLIGHT_LOOKUP_EXAMPLES.map((example) => (
      `<button type="button" class="${chipClass}" data-flight-example="${escapeHtml(example)}">${escapeHtml(example)}</button>`
    )).join('')}</div>`;
  }

  /** An example runs in the Flights tab as typed, so the answer teaches the wording. */
  private wireFlightExampleChips(): void {
    this.resultsList?.querySelectorAll<HTMLButtonElement>('[data-flight-example]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.applyProgrammaticQuery(btn.dataset.flightExample || '');
        this.input?.focus();
      });
    });
  }

  /** Apply a tip/chip/recent term without letting a pending keystroke debounce race it. */
  private applyProgrammaticQuery(term: string): void {
    if (!this.input) return;
    this.debouncedSearch.cancel();
    this.input.value = term.slice(0, SEARCH_QUERY_MAX_LENGTH);
    this.handleSearch();
  }

  /** Seed an open session from SearchAction / `?q=` without going through keystrokes. */
  public applyQuery(term: string): void {
    this.applyProgrammaticQuery(term);
  }

  private appendSeeAllCommandsLink(): void {
    if (!this.resultsList || this.getVisibleCommandCount() === 0) return;
    const link = document.createElement('a');
    link.href = '#';
    link.className = 'search-all-commands-link';
    link.textContent = t('modals.search.seeAllCommands');
    link.addEventListener('click', (e) => {
      e.preventDefault();
      this.showingAllCommands = true;
      this.renderAllCommandsList();
    });
    const wrap = document.createElement('div');
    wrap.className = 'search-all-commands-wrap';
    wrap.appendChild(link);
    this.resultsList.appendChild(wrap);
  }

  /**
   * Renders the full command list by category. Commands are sourced from
   * getAllCommands(); no separate list to maintain. This view intentionally
   * includes available-but-disabled panels (each tagged with an "Add" pill via
   * isAddablePanel) so it doubles as a browse-and-add surface — the list is
   * kept navigable by the collapsible per-category <details> grouping below.
   */
  private renderAllCommandsList(): void {
    if (!this.resultsList) return;
    this.quickLaunchExamples = [];

    const allCommands = getAllCommands();
    const commands = allCommands.filter(cmd => {
      if (!commandMatchesSearchScope(this.activeScope, cmd.category)) return false;
      if (!this.commandVisibleFn(cmd)) return false;
      const panelId = panelCommandTargetId(cmd.id);
      if (panelId) {
        if (!this.isPanelCommandVisible(panelId)) return false;
      }
      if (cmd.id.startsWith('layer:')) {
        if (!this.layerExecutableFn(cmd.id.slice(6))) return false;
      }
      return true;
    });

    const categoryOrder: Command['category'][] = ['navigate', 'layers', 'panels', 'view', 'actions', 'country'];
    const byCategory = new Map<Command['category'], Command[]>();
    for (const cat of categoryOrder) byCategory.set(cat, []);
    for (const cmd of commands) {
      const list = byCategory.get(cmd.category);
      if (list) list.push(cmd);
    }

    let html = `
      <div class="search-section-header search-command-list-back">
        <a href="#" class="search-all-commands-back">${escapeHtml(t('modals.search.hideCommandList'))}</a>
      </div>`;

    for (const category of categoryOrder) {
      const list = byCategory.get(category) || [];
      if (list.length === 0) continue;
      const first = list[0];
      if (!first) continue;
      const label = resolveCategoryLabel(first);
      html += `<details class="search-command-category" open>`;
      html += `<summary class="search-command-category-summary">${escapeHtml(label)}</summary>`;
      html += `<div class="search-command-category-list">`;
      for (const cmd of list) {
        const addable = this.isAddablePanel(cmd);
        const addLabel = t('modals.search.addPanel', { defaultValue: 'Add' });
        const ariaLabel = addable ? ` aria-label="${escapeHtml(`${addLabel}: ${resolveCommandLabel(cmd)}`)}"` : '';
        html += `
          <div class="search-result-item command-item ${addable ? 'command-addable' : ''}" data-command="${escapeHtml(cmd.id)}"${ariaLabel}>
            <span class="search-result-icon">${renderCommandIcon(cmd)}</span>
            <div class="search-result-content">
              <div class="search-result-title">${escapeHtml(resolveCommandLabel(cmd))}</div>
            </div>
            ${addable ? `<span class="search-result-type search-result-type-add">${escapeHtml(addLabel)}</span>` : ''}
          </div>`;
      }
      html += `</div></details>`;
    }

    setTrustedHtml(this.resultsList, trustedHtml(html, "legacy direct innerHTML migration"));

    const backLink = this.resultsList.querySelector('.search-all-commands-back');
    backLink?.addEventListener('click', (e) => {
      e.preventDefault();
      this.showingAllCommands = false;
      this.showRecentOrEmpty();
    });

    this.resultsList.querySelectorAll('.search-command-category .command-item').forEach((el) => {
      el.addEventListener('click', () => {
        const id = (el as HTMLElement).dataset.command;
        const command = getAllCommands().find(c => c.id === id);
        if (command) {
          this.close();
          this.onCommand?.(command);
        }
      });
    });
  }

  private get totalResultCount(): number {
    return this.flightLookups.length + this.commandResults.length + this.results.length;
  }

  private renderResults(): void {
    if (!this.resultsList) return;
    this.quickLaunchExamples = [];

    if (this.totalResultCount === 0) {
      if (this.currentFlightCallsign && this.onFlightSearch) {
        if (this.flightSearchFired) {
          setTrustedHtml(this.resultsList, trustedHtml(`
            <div class="search-empty">
              <div class="search-empty-icon">\u2708\uFE0F</div>
              <div>${escapeHtml(t('modals.search.flightNotFound', { callsign: this.currentFlightCallsign }))}</div>
            </div>`, "legacy direct innerHTML migration"));
        } else {
          this.renderFlightSearchTrigger(this.currentFlightCallsign);
          this.announceResultCount(1);
        }
        return;
      }
      if (this.resultsPending) {
        // Not announced: there is no count to announce until the answer lands.
        setTrustedHtml(this.resultsList, trustedHtml(`
          <div class="search-empty" data-search-pending>
            <div class="search-empty-icon">\u2026</div>
            <div>${escapeHtml(t('common.loading'))}</div>
          </div>
        `, "legacy direct innerHTML migration"));
        return;
      }
      this.renderZeroResultsFallback();
      this.announceResultCount(0);
      return;
    }

    const icons: Record<SearchResultType, string> = {
      country: '\u{1F3F3}\uFE0F',
      news: '\u{1F4F0}',
      headline: '\u{1F4F0}',
      hotspot: '\u{1F4CD}',
      market: '\u{1F4C8}',
      prediction: '\u{1F3AF}',
      conflict: '\u2694\uFE0F',
      base: '\u{1F3DB}\uFE0F',
      pipeline: '\u{1F6E2}',
      cable: '\u{1F310}',
      datacenter: '\u{1F5A5}\uFE0F',
      earthquake: '\u{1F30D}',
      outage: '\u{1F4E1}',
      nuclear: '\u2622\uFE0F',
      irradiator: '\u269B\uFE0F',
      techcompany: '\u{1F3E2}',
      ailab: '\u{1F9E0}',
      startup: '\u{1F680}',
      techevent: '\u{1F4C5}',
      techhq: '\u{1F984}',
      accelerator: '\u{1F680}',
      exchange: '\u{1F3DB}\uFE0F',
      financialcenter: '\u{1F4B0}',
      centralbank: '\u{1F3E6}',
      commodityhub: '\u{1F4E6}',
      flight: '✈',
      alert: '\u{1F514}',
    };

    let html = '';
    let globalIndex = 0;

    for (const lookup of this.flightLookups) {
      html += `
        <div class="search-result-item search-result-flight-lookup ${globalIndex === this.selectedIndex ? 'selected' : ''}" data-index="${globalIndex}" data-flight-lookup="${escapeHtml(lookup.kind)}">
          <span class="search-result-icon">${icons.flight}</span>
          <div class="search-result-content">
            <div class="search-result-title">${escapeHtml(flightLookupTitle(lookup))}</div>
            <div class="search-result-subtitle">${escapeHtml(flightLookupSubtitle(lookup))}</div>
          </div>
          <span class="search-result-type">${escapeHtml(SCOPE_LABELS.flights)}</span>
        </div>`;
      globalIndex++;
    }

    if (this.commandResults.length > 0) {
      html += `<div class="search-section-header">${t('modals.search.commands')}</div>`;
      for (const { command } of this.commandResults) {
        const addable = this.isAddablePanel(command);
        const addLabel = t('modals.search.addPanel', { defaultValue: 'Add' });
        const typeLabel = addable ? addLabel : resolveCategoryLabel(command);
        const ariaLabel = addable ? ` aria-label="${escapeHtml(`${addLabel}: ${resolveCommandLabel(command)}`)}"` : '';
        html += `
          <div class="search-result-item command-item ${addable ? 'command-addable' : ''} ${globalIndex === this.selectedIndex ? 'selected' : ''}" data-index="${globalIndex}" data-command="${escapeHtml(command.id)}"${ariaLabel}>
            <span class="search-result-icon">${renderCommandIcon(command)}</span>
            <div class="search-result-content">
              <div class="search-result-title">${escapeHtml(resolveCommandLabel(command))}</div>
            </div>
            <span class="search-result-type${addable ? ' search-result-type-add' : ''}">${escapeHtml(typeLabel)}</span>
          </div>`;
        globalIndex++;
      }
    }

    // Alerts sent to the user get their own section; every other result keeps
    // the "Results" heading, shown when something precedes it. Headers carry
    // no data-index, so option indexes are unchanged.
    let section: 'none' | 'lookups' | 'commands' | 'alerts' | 'results' = this.commandResults.length > 0
      ? 'commands'
      : this.flightLookups.length > 0 ? 'lookups' : 'none';
    for (const result of this.results) {
      const resultSection = result.type === 'alert' ? 'alerts' : 'results';
      if (resultSection !== section) {
        if (resultSection === 'alerts') {
          html += `<div class="search-section-header" data-search-section="alerts">${escapeHtml(t('modals.search.sentAlerts'))}</div>`;
        } else if (section !== 'none') {
          html += `<div class="search-section-header">${t('modals.search.results')}</div>`;
        }
        section = resultSection;
      }
      html += `
        <div class="search-result-item ${result.type === 'headline' ? 'search-result-headline ' : ''}${resultSection === 'alerts' ? 'search-result-alert ' : ''}${globalIndex === this.selectedIndex ? 'selected' : ''}" data-index="${globalIndex}">
          <span class="search-result-icon">${icons[result.type]}</span>
          <div class="search-result-content">
            <div class="search-result-title">${this.highlightMatch(result.title)}</div>
            ${result.subtitle ? `<div class="search-result-subtitle"${result.storySources ? ` title="${escapeHtml(result.storySources.join(', '))}"` : ''}>${escapeHtml(subtitleWithSources(result))}</div>` : ''}
          </div>
          <span class="search-result-type">${escapeHtml(t(`modals.search.types.${RESULT_TYPE_LABEL_KEYS[result.type] ?? result.type}`) || result.type)}</span>
        </div>`;
      globalIndex++;
    }

    setTrustedHtml(this.resultsList, trustedHtml(html, "legacy direct innerHTML migration"));

    this.resultsList.querySelectorAll('.search-result-item').forEach((el) => {
      el.addEventListener('click', () => {
        const index = parseInt((el as HTMLElement).dataset.index || '0', 10);
        this.selectResult(index);
      });
    });
    this.announceResultCount(this.totalResultCount);
  }

  /**
   * Announce the outcome of the last keystroke to assistive tech (#7023):
   * how many results the current query produced, or that there are none.
   * Polite (not assertive) so it follows, rather than interrupts, the
   * keystroke echo. Render paths that never reach the count (idle deck,
   * command list) leave the last announcement standing, which is correct —
   * those views are not search outcomes.
   */
  private renderZeroResultsFallback(): void {
    if (!this.resultsList) return;
    this.emptySuggestionIndex = -1;
    const rawInput = this.input?.value || '';
    const fuzzyMatches = suggestZeroResultCommands({
      rawInput,
      scope: this.activeScope,
      commands: getAllCommands(),
      isPanelCommandVisible: (panelId) => this.isPanelCommandVisible(panelId),
      isLayerCommandExecutable: (layerKey) => this.layerExecutableFn(layerKey),
      isCommandVisible: (command) => this.commandVisibleFn(command),
      resolveCommandLabel,
      resolveCommandCategoryLabel: resolveCategoryLabel,
    }, 5);

    const hasCommands = this.getVisibleCommandCount() > 0;
    const scopeResetBtn = this.activeScope !== 'all'
      ? `<button type="button" class="search-empty-suggestion search-empty-suggestion--scope" data-reset-scope="true">${escapeHtml(t('modals.search.searchAllIntel', { defaultValue: 'Search all intel' }))}</button>`
      : '';

    let suggestionButtonsHtml = '';
    if (this.activeScope === 'flights') {
      suggestionButtonsHtml = FLIGHT_LOOKUP_EXAMPLES.map((example) => (
        `<button type="button" class="search-empty-suggestion" data-flight-example="${escapeHtml(example)}">${escapeHtml(example)}</button>`
      )).join('');
    } else if (fuzzyMatches.length > 0) {
      suggestionButtonsHtml = fuzzyMatches.map(({ command, title }) => (
        `<button type="button" class="search-empty-suggestion" data-suggest-command="${escapeHtml(command.id)}">${escapeHtml(title)}</button>`
      )).join('');
    } else if (hasCommands) {
      suggestionButtonsHtml = STARTER_QUICK_JUMPS.map((chip) => (
        `<button type="button" class="search-empty-suggestion" data-suggest-query="${escapeHtml(chip.query)}">${escapeHtml(starterLabel(chip))}</button>`
      )).join('');
    }

    const suggestionsSection = (suggestionButtonsHtml || scopeResetBtn)
      ? `<div class="search-empty-suggestions">
          <div class="search-empty-suggestions-label">${escapeHtml(t('modals.search.trySearching', { defaultValue: 'Try searching' }))}</div>
          <div class="search-empty-suggestions-list">${scopeResetBtn}${suggestionButtonsHtml}</div>
        </div>`
      : '';

    setTrustedHtml(this.resultsList, trustedHtml(`
      <div class="search-empty">
        <div class="search-empty-icon">\u2205</div>
        <div>${this.emptyResultLabel()}</div>
        ${suggestionsSection}
      </div>
    `, "legacy direct innerHTML migration"));

    this.resultsList.querySelector<HTMLButtonElement>('[data-reset-scope]')?.addEventListener('click', () => {
      this.setActiveScope('all');
    });
    this.wireFlightExampleChips();

    this.resultsList.querySelectorAll<HTMLButtonElement>('[data-suggest-command]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.suggestCommand;
        const command = getAllCommands().find((c) => c.id === id);
        if (command) {
          this.saveRecentSearch(this.input?.value.trim() || '');
          this.close();
          this.onCommand?.(command);
        }
      });
    });

    this.resultsList.querySelectorAll<HTMLButtonElement>('[data-suggest-query]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const query = btn.dataset.suggestQuery || '';
        if (!query) return;
        if (this.activeScope !== 'all') this.setActiveScope('all', { skipSearch: true });
        this.applyProgrammaticQuery(query);
      });
    });
  }

  private emptyResultLabel(): string {
    return this.overlay?.querySelector('[data-search-coverage]')
      ? t('modals.search.noPartialMatches') : t('modals.search.noResults');
  }

  private announceResultCount(count: number): void {
    if (!this.resultsStatus) return;
    const query = this.lastSearchedQuery ?? '';
    this.resultsStatus.textContent = count === 0
      ? `${this.emptyResultLabel()}${query ? `: ${query}` : ''}`
      : t('modals.search.resultAnnouncement', { count, query });
  }

  private renderFlightSearchTrigger(callsign: string): void {
    if (!this.resultsList) return;
    setTrustedHtml(this.resultsList, trustedHtml(`
      <div class="search-result-item selected" data-flight-trigger="${escapeHtml(callsign)}">
        <span class="search-result-icon">\u2708\uFE0F</span>
        <div class="search-result-content">
          <div class="search-result-title">Search live flight <strong>${escapeHtml(callsign)}</strong></div>
          <div class="search-result-subtitle">${escapeHtml(t('modals.search.flightSearchHint'))}</div>
        </div>
        <span class="search-result-type">${escapeHtml(t('modals.search.types.flight'))}</span>
      </div>`, "legacy direct innerHTML migration"));
    this.resultsList.querySelector('[data-flight-trigger]')?.addEventListener('click', () => {
      this.triggerFlightSearch(callsign);
    });
  }

  private triggerFlightSearch(callsign: string): void {
    if (!this.onFlightSearch || !this.resultsList) return;
    this.flightSearchFired = true;
    setTrustedHtml(this.resultsList, trustedHtml(`
      <div class="search-result-item">
        <span class="search-result-icon">\u2708\uFE0F</span>
        <div class="search-result-content">
          <div class="search-result-title">Searching for <strong>${escapeHtml(callsign)}</strong>\u2026</div>
        </div>
      </div>`, "legacy direct innerHTML migration"));
    this.onFlightSearch(callsign);
  }

  private renderChips(query?: string): void {
    if (!this.chipsContainer) return;
    if (query && query.length >= 1) {
      setTrustedHtml(this.chipsContainer, trustedHtml('', "legacy direct innerHTML migration"));
      return;
    }

    const commands = getAllCommands().filter(command => this.commandVisibleFn(command));
    const byId = new Map(commands.map((cmd) => [cmd.id, cmd]));
    // All Intel restores the pre-deck country-first + view/actions mix; other
    // channels stay scoped via idleChipCommandIds.
    const chips = idleChipCommandIds(this.activeScope, commands).flatMap((id) => {
      const cmd = byId.get(id);
      if (!cmd) return [];
      const label = cmd.id.startsWith('country:') ? cmd.label : resolveCommandLabel(cmd);
      return [{ label, value: label.toLowerCase() }];
    });

    setTrustedHtml(this.chipsContainer, trustedHtml(chips.slice(0, 2).map(c =>
      `<button class="search-chip" data-value="${escapeHtml(c.value)}">${escapeHtml(c.label)}</button>`
    ).join(''), "legacy direct innerHTML migration"));

    this.chipsContainer.querySelectorAll('.search-chip').forEach(el => {
      el.addEventListener('click', () => {
        const val = (el as HTMLElement).dataset.value || '';
        this.applyProgrammaticQuery(val);
      });
    });
  }

  private highlightMatch(text: string): string {
    const query = this.input?.value.trim() || '';
    const escapedText = escapeHtml(text);
    if (!query) return escapedText;

    const escapedQuery = escapeHtml(query);
    const regex = new RegExp(`(${escapedQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi');
    return escapedText.replace(regex, '<mark>$1</mark>');
  }

  // Run a pending debounced search synchronously when the input has changed since
  // the last search, so keyboard nav/selection acts on current results.
  private flushPendingSearch(): void {
    const current = (this.input?.value ?? '').trim();
    if (current !== this.lastSearchedInput) {
      this.debouncedSearch.cancel();
      this.handleSearch();
    }
  }

  private handleKeydown(e: KeyboardEvent): void {
    this.onHumanInteraction?.();
    if (e.isComposing && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter')) {
      return;
    }
    if (this.flightAnswerEl) {
      // The answer is one step inside the palette: Esc, or Backspace with
      // nothing left to delete, steps back to the list. The list keys have no
      // row to act on, and editing the query re-runs the search on its own.
      const inputEmpty = !this.input?.value;
      if (e.key === 'Escape' || (e.key === 'Backspace' && inputEmpty && e.target === this.input)) {
        e.preventDefault();
        e.stopPropagation();
        this.closeFlightAnswer();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || (e.key === 'Enter' && e.target === this.input)) {
        e.preventDefault();
      }
      return;
    }
    // The keystroke search is debounced (180ms). Flush it before Arrow/Enter so
    // selection runs against results for the CURRENT query, not stale ones from
    // before the debounce fired (#4537 follow-up — review #4556).
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter') {
      this.flushPendingSearch();
    }
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        this.moveSelection(1);
        break;
      case 'ArrowUp':
        e.preventDefault();
        this.moveSelection(-1);
        break;
      case 'Enter':
        e.preventDefault();
        if (this.currentFlightCallsign && this.onFlightSearch && this.totalResultCount === 0) {
          // Only auto-trigger flight when the input still holds a flight prefix;
          // after clear, fall through to idle launch/recent selection instead.
          const stillFlightPrefix = (this.input?.value.toLowerCase() || '').trim().startsWith('flight ');
          if (stillFlightPrefix) {
            this.triggerFlightSearch(this.currentFlightCallsign);
            return;
          }
          this.currentFlightCallsign = null;
        }
        this.selectResult(this.selectedIndex);
        break;
      case 'Escape':
        e.preventDefault();
        this.close();
        break;
    }
  }

  private moveSelection(delta: number): void {
    if (this.totalResultCount === 0 && this.input?.value.trim()) {
      const suggestions = this.resultsList?.querySelectorAll<HTMLButtonElement>('.search-empty-suggestion');
      if (!suggestions?.length) return;
      const count = suggestions.length;
      this.emptySuggestionIndex = this.emptySuggestionIndex < 0
        ? (delta > 0 ? 0 : count - 1)
        : (this.emptySuggestionIndex + delta + count) % count;
      suggestions.forEach((btn, i) => {
        btn.setAttribute('role', 'option');
        btn.classList.toggle('selected', i === this.emptySuggestionIndex);
        btn.setAttribute('aria-selected', String(i === this.emptySuggestionIndex));
      });
      const active = suggestions[this.emptySuggestionIndex];
      if (active) {
        if (!active.id) active.id = `search-empty-suggestion-${this.emptySuggestionIndex}`;
        this.input?.setAttribute('aria-activedescendant', active.id);
      }
      active?.scrollIntoView({ block: 'nearest' });
      return;
    }

    const idleItemCount = this.activeScope === 'all' && this.recentSearches.length > 0
      ? this.recentSearches.length
      : this.quickLaunchExamples.length;
    const max = this.totalResultCount || idleItemCount;
    if (max === 0) return;

    this.selectedIndex = (this.selectedIndex + delta + max) % max;
    this.updateSelection();
  }

  private updateSelection(): void {
    if (!this.resultsList) return;

    this.resultsList.querySelectorAll('.search-result-item').forEach((el, i) => {
      el.classList.toggle('selected', i === this.selectedIndex);
    });

    this.decorateResultOptions();
    const selected = this.resultsList.querySelector('.selected');
    selected?.scrollIntoView({ block: 'nearest' });
  }

  /**
   * Apply option semantics to whatever the last render left in the listbox:
   * each result becomes an id'd role="option" with aria-selected, section
   * headers become presentational, and the input's aria-activedescendant
   * tracks the visually selected row — without this, arrow keys move a CSS
   * class that screen readers never hear about.
   */
  private decorateResultOptions(): void {
    if (!this.resultsList || !this.input) return;
    decorateSearchResultOptions(this.resultsList, this.input, {
      skipOptions: this.showingAllCommands,
    });
  }

  private selectResult(index: number): void {
    if (this.totalResultCount === 0) {
      const inputEmpty = !(this.input?.value.trim());
      if (!inputEmpty && this.emptySuggestionIndex >= 0) {
        const suggestions = this.resultsList?.querySelectorAll<HTMLButtonElement>('.search-empty-suggestion');
        suggestions?.[this.emptySuggestionIndex]?.click();
        return;
      }
      const term = resolveIdleSelectionTerm(
        this.activeScope,
        this.recentSearches,
        this.quickLaunchExamples,
        index,
        inputEmpty,
      );
      if (term) this.applyProgrammaticQuery(term);
      return;
    }

    const lookup = this.flightLookups[index];
    if (lookup) {
      this.saveRecentSearch(this.input?.value.trim() || '');
      this.openFlightAnswer(lookup);
      return;
    }

    const commandIndex = index - this.flightLookups.length;
    if (commandIndex < this.commandResults.length) {
      const cmd = this.commandResults[commandIndex]?.command;
      if (cmd) {
        this.saveRecentSearch(this.input?.value.trim() || '');
        this.close();
        this.onCommand?.(cmd);
        return;
      }
    }

    const entityIndex = commandIndex - this.commandResults.length;
    const result = this.results[entityIndex];
    if (!result) return;

    this.saveRecentSearch(this.input?.value.trim() || '');
    this.close();
    this.onSelect?.(result);
  }

  /**
   * Draw a flight lookup's answer in the palette, in place of the list. It has
   * its own container: every list repaint (a source refresh, the debounce, the
   * deferred mobile population) writes to the results list and would wipe it.
   */
  private openFlightAnswer(lookup: FlightLookup): void {
    const host = this.overlay?.querySelector<HTMLElement>('.search-flight-answer');
    if (!host || !this.resultsList) return;
    // A keystroke search still waiting would repaint the list over the answer.
    this.debouncedSearch.cancel();
    this.dropFlightAnswer();
    const generation = this.flightAnswerGeneration;
    const title = flightLookupTitle(lookup);
    setTrustedHtml(host, trustedHtml(`
      <div class="search-flight-answer-header">
        <button type="button" class="search-flight-answer-back" data-flight-answer-back>\u2190 Back <kbd aria-hidden="true">esc</kbd></button>
        <span class="search-flight-answer-title">${escapeHtml(title)}</span>
      </div>
      <div class="search-flight-answer-body"></div>
    `, 'flight answer shell with an escaped title'));
    host.setAttribute('role', 'region');
    host.setAttribute('aria-label', title);
    host.hidden = false;
    this.resultsList.hidden = true;
    this.input?.setAttribute('aria-expanded', 'false');
    this.input?.removeAttribute('aria-activedescendant');
    if (this.resultsStatus) this.resultsStatus.textContent = title;
    this.flightAnswerEl = host;
    const body = host.querySelector<HTMLElement>('.search-flight-answer-body');
    void import('@/components/flight-answer').then(({ mountFlightAnswer }) => {
      if (generation !== this.flightAnswerGeneration || !body?.isConnected) return;
      this.flightAnswer = mountFlightAnswer(body, lookup);
    }).catch(() => {
      if (generation !== this.flightAnswerGeneration || !body) return;
      body.textContent = 'Flight search did not load. Go back and try again.';
    });
  }

  /** Stop the answer and forget it, without touching the list. */
  private dropFlightAnswer(): void {
    this.flightAnswerGeneration += 1;
    this.flightAnswer?.cancel();
    this.flightAnswer = null;
    const host = this.flightAnswerEl;
    this.flightAnswerEl = null;
    if (!host) return;
    host.hidden = true;
    host.replaceChildren();
  }

  /** Step back from an answer to the list it was opened from. */
  private closeFlightAnswer(restoreList = true): void {
    if (!this.flightAnswerEl) return;
    this.dropFlightAnswer();
    if (this.resultsList) this.resultsList.hidden = false;
    this.input?.setAttribute('aria-expanded', 'true');
    if (!restoreList) return;
    // Text edited while the answer was up never ran its search: run it now.
    // Otherwise sources may have refreshed behind the answer: list what is current.
    if ((this.input?.value ?? '').trim() !== this.lastSearchedInput) this.handleSearch();
    else this.refreshResultsInBackground();
    this.input?.focus();
  }

  private loadRecentSearches(): void {
    try {
      const stored = localStorage.getItem(RECENT_SEARCHES_KEY);
      const parsed: unknown = stored ? JSON.parse(stored) : [];
      this.recentSearches = Array.isArray(parsed) ? parsed.filter((term): term is string => typeof term === 'string') : [];
    } catch {
      this.recentSearches = [];
    }
    this.recentSearches = [...new Set([...this.unsavedSearches, ...this.recentSearches])].slice(0, MAX_RECENT);
  }

  private saveRecentSearch(term: string): void {
    if (!term || term.length < 2) return;

    // Another window may have saved one since this modal opened.
    this.loadRecentSearches();
    this.recentSearches = [
      term,
      ...this.recentSearches.filter(t => t !== term)
    ].slice(0, MAX_RECENT);

    try {
      localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(this.recentSearches));
      this.unsavedSearches = [];
    } catch {
      this.unsavedSearches = [term, ...this.unsavedSearches.filter(t => t !== term)].slice(0, MAX_RECENT);
    }
  }
}

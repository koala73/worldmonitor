import { Panel } from './Panel';
import { WindowedList } from './VirtualList';
import type { NewsItem, ClusteredEvent, DeviationLevel, RelatedAsset, RelatedAssetContext } from '@/types';
import { THREAT_PRIORITY } from '@/services/threat-classifier';
import { formatTime, getCSSColor } from '@/utils';
import { escapeHtml, sanitizeUrl, unsafeRawHtml } from '@/utils/sanitize';
import { computeNewSinceVisit } from '@/utils/new-since-visit';
import { assessCorroboration, badgePublisherCount, corroborationFlagHtml, evidenceFromCluster, evidenceFromItem, publisherRoster } from '@/utils/corroboration-flag';
import { analysisWorker } from '@/services/analysis-worker';
import { enrichWithVelocityML } from '@/services/velocity';
import { activityTracker, type ActivityRow } from '@/services/activity-tracker';
import { getClusterAssetContext, MAX_DISTANCE_KM, preloadRelatedAssetTables } from '@/services/related-assets';
import { generateSummary, translateText } from '@/services/summarization';
import { SITE_VARIANT } from '@/config';
import { t, getCurrentLanguage, getCurrentLanguageTag } from '@/services/i18n';
import { track } from '@/services/analytics';
import { setTrustedHtml, trustedHtml } from '@/utils/dom-utils';
import {
  itemAttribution,
  renderCredibilityBadge,
  renderPrimarySourceProvenance,
  renderViaFeedLabel,
} from './news/source-provenance';
import { describePublisherRoster, renderPublisherRosterHtml } from './news/publisher-roster';
import { PanelScopeFilter, focusedEmptyHtml, scopeTagHtml, type ScopeRow } from './panel-scope-filter';
import { getPanelScopeBehaviour } from '@/config/panel-scope';
import { headlineCountries, MAX_ATTRIBUTION_CHARS, withoutOwnSourceSuffix } from '@/services/scope-attribution';
import type { ResolvedScope } from '@/services/tab-focus';
import { effectivePubDateMs } from '@/services/feed-date';
import { getAuthState, subscribeAuthState } from '@/services/auth-state';
import { onEntitlementChange } from '@/services/entitlements';
import { hasPremiumAccess } from '@/services/panel-gating';
import { isFeatureAvailable, subscribeRuntimeConfig } from '@/services/runtime-config';
import { isDesktopRuntime } from '@/services/desktop-runtime';
import { subscribeWidgetAccess } from '@/services/widget-store';
import { closestEventTarget, getEventElement } from '@/utils/event-element';


type SortMode = 'relevance' | 'newest';
type NewsIdentity = Pick<NewsItem, 'link' | 'title' | 'source'>;

/** Identity of a headline across the clustering worker, which hands back copies. */
function newsItemKey(item: NewsIdentity): string {
  return `${item.link}\u0000${item.title}\u0000${item.source}`;
}

function matchesNewsItem(item: NewsIdentity, link: string, identity?: NewsIdentity): boolean {
  return item.link === link && (!identity || (identity.link === link && item.title === identity.title && item.source === identity.source));
}

/** Threshold for enabling virtual scrolling */
const VIRTUAL_SCROLL_THRESHOLD = 15;

/** Summary cache TTL in milliseconds (10 minutes) */
const SUMMARY_CACHE_TTL = 10 * 60 * 1000;

export interface NewsPanelServices {
  clusterNews: (items: NewsItem[]) => Promise<ClusteredEvent[]>;
  generateSummary: typeof generateSummary;
  translateText: typeof translateText;
  /** Whether the reader may translate headlines. Translation is Pro. */
  canTranslate: () => boolean;
}

export class NewsPanel extends Panel {
  private readonly newsServices: NewsPanelServices;
  private clusteredMode = true;
  private deviationEl: HTMLElement | null = null;
  private relatedAssetContext = new Map<string, RelatedAssetContext>();
  private onRelatedAssetClick?: (asset: RelatedAsset) => void;
  private onRelatedAssetsFocus?: (assets: RelatedAsset[], originLabel: string) => void;
  private onRelatedAssetsClear?: () => void;
  private isFirstRender = true;
  private translateAllowed = false;
  private readonly accessUnsubscribers: Array<() => void> = [];
  /** Article IDs that arrived while the user was away (#4923) — their NEW
   * ribbons persist until seen instead of expiring with the 2-min window. */
  private newSinceAwayIds = new Set<string>();
  private windowedList: WindowedList<ClusteredEvent> | null = null;
  private useVirtualScroll = true;
  private renderRequestId = 0;
  private searchReveal: { link: string; identity?: NewsIdentity; renderRequestId: number; expiresAt: number } | null = null;
  private searchRevealTimer: ReturnType<typeof setTimeout> | null = null;
  private lastScrollTop = 0;
  /** Whether the latest scroll event came from the reader, until the rows are replaced. */
  private readerScrolled = false;
  private boundScrollHandler: (() => void) | null = null;
  private boundClickHandler: (() => void) | null = null;

  // Sort mode toggle (#107)
  private sortMode!: SortMode;
  private sortBtn: HTMLButtonElement | null = null;
  private lastRawClusters: ClusteredEvent[] | null = null;
  private lastRawItems: NewsItem[] | null = null;
  private relatedAssetTableRefreshPending = false;
  private refreshDegraded = false;
  private renderedBadgeState: 'none' | 'live' | 'cached' | 'unavailable' = 'none';

  // Dashboard focus (#10453). `scopeSourceItems` is the last full list handed
  // to renderNews, kept so a focus change or a strip toggle re-renders in
  // memory instead of refetching. `scopeRows` marks what is rendered now.
  private readonly scopeFilter: PanelScopeFilter;
  private scopeSourceItems: NewsItem[] | null = null;
  private scopeRows = new Map<string, ScopeRow<NewsItem>>();

  // Panel summary feature
  private summaryBtn: HTMLButtonElement | null = null;
  private summaryContainer: HTMLElement | null = null;
  private currentHeadlines: string[] = [];
  // RSS descriptions paired 1:1 with currentHeadlines. Used to ground the
  // SummarizeArticle LLM (U7) so it stops hallucinating across unrelated
  // headlines. Empty strings preserve today headline-only behavior (R6).
  private currentBodies: string[] = [];
  private lastHeadlineSignature = '';
  private isSummarizing = false;

  // Optional risk score getter: computes 0-100 score per cluster for badge display
  private riskScoreGetter: ((cluster: ClusteredEvent) => number | null) | null = null;

  public setRiskScoreGetter(fn: (cluster: ClusteredEvent) => number | null): void {
    this.riskScoreGetter = fn;
  }

  constructor(id: string, title: string, infoTooltip?: string,
    services: Partial<NewsPanelServices> = {},
  ) {
    super({ id, title, showCount: true, trackActivity: true, infoTooltip });
    this.scopeFilter = new PanelScopeFilter({ content: this.content, onChange: () => this.renderScopedNews() });
    this.newsServices = {
      clusterNews: items => analysisWorker.clusterNews(items),
      generateSummary,
      translateText,
      // Pro, or the desktop app's own local model (free, like translateText).
      canTranslate: () => hasPremiumAccess(getAuthState())
        || (isDesktopRuntime() && isFeatureAvailable('aiOllama')),
      ...services,
    };
    // hasPremiumAccess answers from four signals; re-render the headlines when
    // the answer changes so the translate control follows the reader's access.
    this.translateAllowed = this.newsServices.canTranslate();
    const recheck = () => {
      const allowed = this.newsServices.canTranslate();
      if (allowed === this.translateAllowed) return;
      this.translateAllowed = allowed;
      this.renderScopedNews();
    };
    this.accessUnsubscribers.push(
      subscribeAuthState(recheck),
      onEntitlementChange(recheck),
      subscribeWidgetAccess(recheck),
      subscribeRuntimeConfig(recheck),
    );
    this.sortMode = this.loadSortMode();
    this.createDeviationIndicator();
    this.createSortToggle();
    this.createSummarizeButton();
    this.setupActivityTracking();
    this.initWindowedList();
    this.setupContentDelegation();
  }

  private initWindowedList(): void {
    this.windowedList = new WindowedList<ClusteredEvent>(
      {
        container: this.content,
        chunkSize: 8, // Render 8 items per chunk
        bufferChunks: 1, // 1 chunk buffer above/below
      },
      (cluster, index) => this.renderClusterHtmlSafely(cluster, index),
      () => {
        this.renderActivityBadges();
        // A long scroll lands before its rows are drawn.
        if (this.readerScrolled) this.acknowledgeRowsOnScreen();
      }
    );
  }

  private setupActivityTracking(): void {
    // Register with activity tracker
    activityTracker.register(this.panelId);

    // Listen for new count changes
    activityTracker.onChange(this.panelId, (newCount) => {
      // Pulse if there are new items
      this.setNewBadge(newCount, newCount > 0);
    });

    this.boundScrollHandler = () => {
      const previousTop = this.lastScrollTop;
      this.lastScrollTop = this.content.scrollTop;
      // Replacing the rows can move the scroll position. That event reports the
      // offset recorded at the last paint, so it is not the reader scrolling.
      this.readerScrolled = this.lastScrollTop !== previousTop;
      if (this.readerScrolled) this.acknowledgeRowsOnScreen(previousTop);
    };
    this.content.addEventListener('scroll', this.boundScrollHandler);
    this.boundClickHandler = () => this.acknowledgeRowsOnScreen();
    // Capture: a button such as Sort may replace the rows before the click bubbles.
    this.element.addEventListener('click', this.boundClickHandler, true);
  }

  /** Mark read the headlines on screen now, or at the offset the reader just left. */
  private acknowledgeRowsOnScreen(previousTop = this.content.scrollTop): void {
    if (!this.content.querySelector('[data-news-activity]')) return;
    const region = this.content.getBoundingClientRect();
    const top = Math.max(region.top, 0);
    const bottom = Math.min(region.bottom, window.innerHeight || document.documentElement.clientHeight);
    const scrolledBy = this.content.scrollTop - previousTop;
    const reached: number[] = [];
    for (const row of this.content.querySelectorAll<HTMLElement>('.item-new')) {
      const headline = (row.querySelector('.item-title') ?? row).getBoundingClientRect();
      const middle = (headline.top + headline.bottom) / 2;
      const onScreen = (y: number) => y >= top && y <= bottom;
      if (!onScreen(middle) && !onScreen(middle + scrolledBy)) continue;
      reached.push(Number(row.querySelector<HTMLElement>('[data-news-activity]')?.dataset.newsActivity));
    }
    activityTracker.markAsSeen(this.panelId, reached);
    if (reached.length > 0) this.renderActivityBadges();
  }

  public setRelatedAssetHandlers(options: {
    onRelatedAssetClick?: (asset: RelatedAsset) => void;
    onRelatedAssetsFocus?: (assets: RelatedAsset[], originLabel: string) => void;
    onRelatedAssetsClear?: () => void;
  }): void {
    this.onRelatedAssetClick = options.onRelatedAssetClick;
    this.onRelatedAssetsFocus = options.onRelatedAssetsFocus;
    this.onRelatedAssetsClear = options.onRelatedAssetsClear;
  }

  private createDeviationIndicator(): void {
    const header = this.getElement().querySelector('.panel-header-left');
    if (header) {
      this.deviationEl = document.createElement('span');
      this.deviationEl.className = 'deviation-indicator';
      header.appendChild(this.deviationEl);
    }
  }

  // --- Sort toggle (#107) ---
  private get sortStorageKey(): string {
    return `wm_sort_${SITE_VARIANT}_${this.panelId}`;
  }

  private loadSortMode(): SortMode {
    try {
      const v = localStorage.getItem(this.sortStorageKey);
      return v === 'newest' ? 'newest' : 'relevance';
    } catch { return 'relevance'; }
  }

  private saveSortMode(): void {
    try { localStorage.setItem(this.sortStorageKey, this.sortMode); } catch { /* storage full */ }
  }

  private createSortToggle(): void {
    this.sortBtn = document.createElement('button');
    this.sortBtn.className = 'panel-sort-btn';
    this.updateSortButtonLabel();
    this.sortBtn.addEventListener('click', () => {
      this.sortMode = this.sortMode === 'relevance' ? 'newest' : 'relevance';
      track('news-sort-toggle', { mode: this.sortMode });
      this.saveSortMode();
      this.updateSortButtonLabel();
      // Re-render with cached data
      if (this.lastRawClusters) {
        this.renderClusters(this.lastRawClusters);
      } else if (this.lastRawItems) {
        this.renderFlat(this.lastRawItems);
      }
    });

    const countEl = this.header.querySelector('.panel-count');
    if (countEl) {
      this.header.insertBefore(this.sortBtn, countEl);
    } else {
      this.header.appendChild(this.sortBtn);
    }
  }

  private updateSortButtonLabel(): void {
    if (!this.sortBtn) return;
    // SVG icons for cross-platform consistency
    const icon = this.sortMode === 'newest'
      ? '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="8" r="6.5"/><polyline points="8,4 8,8 11,10"/></svg>'
      : '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M8 2v8M4 7l4 4 4-4"/><line x1="3" y1="14" x2="13" y2="14"/></svg>';
    const label = this.sortMode === 'newest'
      ? t('components.newsPanel.sortNewest') || 'Newest'
      : t('components.newsPanel.sortRelevance') || 'Relevance';
    const tooltip = `${t('components.newsPanel.sortBy') || 'Sort by'}: ${label}`;
    setTrustedHtml(this.sortBtn, trustedHtml(icon, "legacy direct innerHTML migration"));
    this.sortBtn.title = tooltip;
    this.sortBtn.setAttribute('aria-label', tooltip);
  }

  private createSummarizeButton(): void {
    // Create summary container (inserted between header and content)
    this.summaryContainer = document.createElement('div');
    this.summaryContainer.className = 'panel-summary';
    this.summaryContainer.style.display = 'none';
    this.element.insertBefore(this.summaryContainer, this.content);

    // Event delegation: handle close button clicks inside summaryContainer
    // regardless of how many times innerHTML is replaced by showSummary()
    this.summaryContainer.addEventListener('click', (e) => {
      if (closestEventTarget(e.target, '.panel-summary-close')) {
        this.hideSummary();
      }
    });

    // Create summarize button
    this.summaryBtn = document.createElement('button');
    this.summaryBtn.className = 'panel-summarize-btn';
    setTrustedHtml(this.summaryBtn, trustedHtml('✨', "legacy direct innerHTML migration"));
    this.summaryBtn.title = t('components.newsPanel.summarize', { defaultValue: 'Summarize this panel' });
    this.summaryBtn.addEventListener('click', () => {
      track('news-summarize', { panelId: this.panelId });
      this.handleSummarize();
    });

    // Insert before count element (use inherited this.header directly)
    const countEl = this.header.querySelector('.panel-count');
    if (countEl) {
      this.header.insertBefore(this.summaryBtn, countEl);
    } else {
      this.header.appendChild(this.summaryBtn);
    }
  }

  private async handleSummarize(): Promise<void> {
    if (this.isSummarizing || !this.summaryContainer || !this.summaryBtn) return;
    if (this.currentHeadlines.length === 0) return;

    // Check cache first (include variant, version, and language)
    // The full tag, not the stripped code: this is the language the model is
    // asked to WRITE in, and a Traditional reader asking for `zh` gets
    // Simplified prose back. It keys the cache too, so the two scripts cannot
    // serve each other's summary.
    const currentLang = getCurrentLanguageTag();
    const cacheKey = `panel_summary_v3_${SITE_VARIANT}_${this.panelId}_${currentLang}`;
    const cached = this.getCachedSummary(cacheKey);
    if (cached) {
      this.showSummary(cached);
      return;
    }

    // Show loading state
    this.isSummarizing = true;
    setTrustedHtml(this.summaryBtn, trustedHtml('<span class="panel-summarize-spinner"></span>', "legacy direct innerHTML migration"));
    this.summaryBtn.disabled = true;
    this.summaryContainer.style.display = 'block';
    setTrustedHtml(this.summaryContainer, trustedHtml(`<div class="panel-summary-loading">${t('components.newsPanel.generatingSummary')}</div>`, "legacy direct innerHTML migration"));

    const sigAtStart = this.lastHeadlineSignature;

    try {
      const result = await this.newsServices.generateSummary(
        this.currentHeadlines.slice(0, 8),
        undefined,
        this.panelId,
        currentLang,
        { bodies: this.currentBodies.slice(0, 8) },
      );
      if (!this.element?.isConnected) return;
      if (this.lastHeadlineSignature !== sigAtStart) {
        this.hideSummary();
        return;
      }
      if (result?.summary) {
        this.setCachedSummary(cacheKey, result.summary);
        this.showSummary(result.summary);
      } else {
        setTrustedHtml(this.summaryContainer, trustedHtml(`<div class="panel-summary-error">${t('components.newsPanel.summaryError')}</div>`, "legacy direct innerHTML migration"));
        setTimeout(() => this.hideSummary(), 3000);
      }
    } catch {
      if (!this.element?.isConnected) return;
      setTrustedHtml(this.summaryContainer, trustedHtml(`<div class="panel-summary-error">${t('components.newsPanel.summaryFailed')}</div>`, "legacy direct innerHTML migration"));
      setTimeout(() => this.hideSummary(), 3000);
    } finally {
      this.isSummarizing = false;
      if (this.summaryBtn) {
        setTrustedHtml(this.summaryBtn, trustedHtml('✨', "legacy direct innerHTML migration"));
        this.summaryBtn.disabled = false;
      }
    }
  }

  /** The translate control renders for a reader with access whose UI is not English. */
  private showTranslate(): boolean {
    return getCurrentLanguage() !== 'en' && this.translateAllowed;
  }

  private async handleTranslate(element: HTMLElement, text: string): Promise<void> {
    if (element.hasAttribute('disabled') || !this.newsServices.canTranslate()) return;
    // Target language for the translation, so the full tag — same reason as
    // handleSummarize above. The `en` short-circuit is unaffected: no tag that
    // resolves to a Chinese catalogue equals 'en'.
    const currentLang = getCurrentLanguageTag();
    if (currentLang === 'en') return; // Assume news is mostly English, no need to translate if UI is English (or add detection later)

    const titleEl = element.closest('.item')?.querySelector('.item-title') as HTMLElement;
    if (!titleEl) return;

    const originalText = titleEl.textContent || '';
    const item = element.closest('.item');
    item?.querySelector('.item-translation-error')?.remove();

    // Visual feedback
    setTrustedHtml(element, trustedHtml('...', "legacy direct innerHTML migration"));
    element.setAttribute('disabled', '');
    element.style.pointerEvents = 'none';

    try {
      const translated = await this.newsServices.translateText(text, currentLang).catch((e) => {
        console.error('Translation failed', e);
        return null;
      });
      if (!this.element?.isConnected) return;
      if (translated) {
        titleEl.textContent = translated;
        titleEl.dataset.original = originalText;
        setTrustedHtml(element, trustedHtml('✓', "legacy direct innerHTML migration"));
        element.title = 'Original: ' + originalText;
        element.classList.add('translated');
      } else {
        setTrustedHtml(element, trustedHtml('文', "legacy direct innerHTML migration"));
        const error = document.createElement('span');
        error.className = 'item-translation-error';
        error.setAttribute('role', 'status');
        error.textContent = t('components.newsPanel.translationUnavailable');
        item?.appendChild(error);
      }
    } finally {
      if (element.isConnected) {
        element.removeAttribute('disabled');
        element.style.pointerEvents = 'auto';
      }
    }
  }

  private showSummary(summary: string): void {
    if (!this.summaryContainer || !this.element?.isConnected) return;
    this.summaryContainer.style.display = 'block';
    setTrustedHtml(this.summaryContainer, trustedHtml(`
      <div class="panel-summary-content">
        <span class="panel-summary-text">${escapeHtml(summary)}</span>
        <button class="panel-summary-close" title="${t('components.newsPanel.close')}" aria-label="${t('components.newsPanel.close')}">×</button>
      </div>
    `, "legacy direct innerHTML migration"));
    // Close button click is handled via event delegation on summaryContainer (set up in constructor)
  }

  private hideSummary(): void {
    if (!this.summaryContainer) return;
    this.summaryContainer.style.display = 'none';
    setTrustedHtml(this.summaryContainer, trustedHtml('', "legacy direct innerHTML migration"));
  }

  private getHeadlineSignature(): string {
    return JSON.stringify([
      this.currentHeadlines.slice(0, 5).sort(),
      this.currentBodies.slice(0, 5), // NOT sorted — paired with headlines
    ]);
  }

  private updateHeadlineSignature(): void {
    const newSig = this.getHeadlineSignature();
    if (newSig !== this.lastHeadlineSignature) {
      this.lastHeadlineSignature = newSig;
      if (this.summaryContainer?.style.display === 'block') {
        this.hideSummary();
      }
    }
  }

  private getCachedSummary(key: string): string | null {
    try {
      const cached = localStorage.getItem(key);
      if (!cached) return null;
      const parsed = JSON.parse(cached);
      if (!parsed.headlineSignature) { localStorage.removeItem(key); return null; }
      if (parsed.headlineSignature !== this.lastHeadlineSignature) return null;
      if (Date.now() - parsed.timestamp > SUMMARY_CACHE_TTL) { localStorage.removeItem(key); return null; }
      return parsed.summary;
    } catch {
      return null;
    }
  }

  private setCachedSummary(key: string, summary: string): void {
    try {
      localStorage.setItem(key, JSON.stringify({
        headlineSignature: this.lastHeadlineSignature,
        summary,
        timestamp: Date.now(),
      }));
    } catch { /* storage full */ }
  }

  public setDeviation(zScore: number, percentChange: number, level: DeviationLevel): void {
    if (!this.deviationEl) return;

    if (level === 'normal') {
      this.deviationEl.textContent = '';
      this.deviationEl.className = 'deviation-indicator';
      return;
    }

    const arrow = zScore > 0 ? '↑' : '↓';
    const sign = percentChange > 0 ? '+' : '';
    this.deviationEl.textContent = `${arrow}${sign}${percentChange}%`;
    this.deviationEl.className = `deviation-indicator ${level}`;
    this.deviationEl.title = `z-score: ${zScore} (vs 7-day avg)`;
  }

  public override showError(message?: string, onRetry?: () => void, autoRetrySeconds?: number): void {
    this.renderRequestId += 1;
    this.lastRawClusters = null;
    this.lastRawItems = null;
    // A failure is not "nothing for these countries": no counts, and a later
    // focus change must not paint old headlines over the error.
    this.scopeSourceItems = null;
    this.scopeFilter.hideStrip();
    this.renderedBadgeState = 'unavailable';
    super.showError(message, onRetry, autoRetrySeconds);
    if (!this.isLocked) activityTracker.updateItems(this.panelId, []);
  }

  /** Also called by the Panel constructor, before this class's fields exist. */
  public override showLoading(message?: string): void {
    super.showLoading(message);
    if (this.isLocked) return;
    // Pending grouping or a later re-render must not paint old headlines over the loader.
    this.renderRequestId += 1;
    this.lastRawClusters = null;
    this.lastRawItems = null;
    this.scopeSourceItems = null;
    this.scopeFilter?.hideStrip();
    activityTracker.updateItems(this.panelId, []);
  }

  /**
   * Retained headlines remain useful when a refresh window fails, but they
   * must not be relabelled LIVE by time-range or sort re-renders.
   */
  public setRefreshDegraded(degraded: boolean): void {
    this.refreshDegraded = degraded;
    if (this.renderedBadgeState === 'live' || this.renderedBadgeState === 'cached') {
      this.renderCurrentDataBadge();
    }
  }

  private renderCurrentDataBadge(): void {
    const state = this.refreshDegraded ? 'cached' : 'live';
    this.renderedBadgeState = state;
    this.setDataBadge(state);
  }

  /**
   * Dashboard focus (#10453). Only news panels the registry declares as
   * filtering follow the focus; the rest (startups, GitHub, …) stay global
   * and carry the "Not filtered" chip.
   */
  public override applyScope(scope: ResolvedScope | null): void {
    const effective = getPanelScopeBehaviour(this.panelId) === 'filters' ? scope : null;
    if (!this.scopeFilter.setScope(effective)) return;
    if (this.showingLoadFailure) return;
    this.renderScopedNews();
  }

  public renderNews(items: NewsItem[]): void {
    this.scopeSourceItems = items;
    this.renderScopedNews();
  }

  /** Render the retained list through the focus: no fetch, no re-clustering of hidden items. */
  private renderScopedNews(): void {
    const items = this.scopeSourceItems;
    if (!items) return;
    const resolved = this.scopeFilter.scope;
    const candidates = resolved ? [...resolved.chosen, ...resolved.neighbours] : [];
    const view = this.scopeFilter.view(items, (item) => {
      // Reserve room for the explicit location so a long feed title cannot
      // push it past headlineCountries' bounded attribution window.
      const location = item.locationName ? ` ${item.locationName.slice(0, MAX_ATTRIBUTION_CHARS - 1)}` : '';
      const title = withoutOwnSourceSuffix(item.title, item.source).slice(0, MAX_ATTRIBUTION_CHARS - location.length);
      return headlineCountries(`${title}${location}`, candidates, item.lang);
    });
    this.scopeRows = new Map(view.partition ? view.rows.map((row) => [newsItemKey(row.item), row]) : []);
    this.scopeFilter.renderStrip(resolved && items.length > 0 ? view : null);
    if (view.emptyByFocus) {
      this.renderFocusedEmpty();
      return;
    }
    this.renderNewsItems(view.rows.map((row) => row.item));
  }

  /** The focus, not the feed, left nothing: a settled state, distinct from an error. */
  private renderFocusedEmpty(): void {
    this.clearSearchReveal();
    this.renderRequestId += 1;
    this.lastRawClusters = null;
    this.lastRawItems = null;
    this.renderCurrentDataBadge();
    this.setCount(0);
    this.relatedAssetContext.clear();
    this.currentHeadlines = [];
    this.currentBodies = [];
    this.updateHeadlineSignature();
    this.setSafeContent(
      unsafeRawHtml(focusedEmptyHtml(t('focus.filter.emptyNews')), 'focus empty state: escaped by focusedEmptyHtml'),
      () => activityTracker.updateItems(this.panelId, []),
    );
  }

  /** 0 chosen country (or unfocused), 1 neighbour, 2 no country. */
  private scopeRank(item: NewsIdentity): number {
    if (this.scopeRows.size === 0) return 0;
    return this.scopeRows.get(newsItemKey(item))?.rank ?? 2;
  }

  private clusterScopeRow(cluster: ClusteredEvent): ScopeRow<NewsItem> | null {
    if (this.scopeRows.size === 0) return null;
    let best: ScopeRow<NewsItem> | null = null;
    for (const item of cluster.allItems) {
      const row = this.scopeRows.get(newsItemKey(item));
      if (row && (!best || row.rank < best.rank)) best = row;
    }
    return best;
  }

  private renderNewsItems(items: NewsItem[]): void {
    this.clearSearchReveal();
    this.renderRequestId += 1;
    if (items.length === 0) {
      this.renderedBadgeState = 'unavailable';
      this.setDataBadge('unavailable');
      this.showError(t('common.noNewsAvailable'));
      return;
    }

    this.renderCurrentDataBadge();

    // Always show flat items immediately for instant visual feedback,
    // then upgrade to clustered view in the background when ready.
    this.renderFlat(items);

    if (this.clusteredMode) {
      void this.renderClustersAsync(items);
    }
  }

  public renderFilteredEmpty(message: string): void {
    // The time range, not the focus, emptied the list: no focus counts.
    this.scopeSourceItems = null;
    this.scopeRows.clear();
    this.scopeFilter.hideStrip();
    this.clearSearchReveal();
    this.renderRequestId += 1; // Cancel in-flight clustering from previous renders.
    this.lastRawClusters = null;
    this.lastRawItems = null;
    this.renderCurrentDataBadge();
    this.setCount(0);
    this.relatedAssetContext.clear();
    this.currentHeadlines = [];
    this.currentBodies = [];
    this.updateHeadlineSignature();
    this.setSafeContent(
      unsafeRawHtml(`<div class="panel-empty">${escapeHtml(message)}</div>`, 'legacy Panel.setContent() migration'),
      () => activityTracker.updateItems(this.panelId, []),
    );
  }

  private async renderClustersAsync(items: NewsItem[]): Promise<void> {
    const requestId = this.renderRequestId;

    try {
      const clusters = await this.newsServices.clusterNews(items);
      if (requestId !== this.renderRequestId) return;
      const enriched = await enrichWithVelocityML(clusters);
      if (requestId !== this.renderRequestId) return;
      this.renderClusters(enriched);
    } catch (error) {
      if (requestId !== this.renderRequestId) return;
      // Keep already-rendered flat list visible when clustering fails.
      console.warn('[NewsPanel] Failed to cluster news, keeping flat list:', error);
    }
  }

  private renderFlat(items: NewsItem[]): void {
    this.lastRawItems = items;
    this.lastRawClusters = null;

    let sorted: NewsItem[];
    if (this.sortMode === 'newest') {
      sorted = [...items].sort((a, b) => (this.scopeRank(a) - this.scopeRank(b))
        || effectivePubDateMs(b) - effectivePubDateMs(a));
    } else {
      // Relevance: sort by importanceScore desc when available, fall back to pubDate.
      // Under a focus, chosen countries first, then neighbours, then no country.
      sorted = [...items].sort((a, b) => {
        const rank = this.scopeRank(a) - this.scopeRank(b);
        if (rank !== 0) return rank;
        const sa = a.importanceScore ?? 0;
        const sb = b.importanceScore ?? 0;
        if (sb !== sa) return sb - sa;
        return effectivePubDateMs(b) - effectivePubDateMs(a);
      });
    }

    this.setCount(sorted.length);
    const topItems = sorted
      .slice(0, 5)
      .filter((item) => typeof item.title === 'string' && item.title.trim().length > 0);
    this.currentHeadlines = topItems.map((item) => item.title);
    // Paired RSS descriptions for LLM grounding; empty string falls back to
    // headline-only on the server (R6).
    this.currentBodies = topItems.map((item) => typeof item.snippet === 'string' ? item.snippet : '');

    this.updateHeadlineSignature();

    const html = sorted
      .map((item, index) => {
        const attribution = itemAttribution(item);
        const provenance = renderPrimarySourceProvenance(attribution.provenanceName);
        const titleLink = sanitizeUrl(item.link);
        return `
      <div class="item ${item.isAlert ? 'alert' : ''}" data-news-id="${escapeHtml(item.link)}" data-news-title="${escapeHtml(item.title)}" data-news-source="${escapeHtml(item.source)}" ${item.monitorColor ? `style="border-inline-start-color: ${escapeHtml(item.monitorColor)}"` : ''}>
        <div class="item-source">
          ${escapeHtml(attribution.publisher)}
          ${renderViaFeedLabel(attribution.viaFeed)}
          ${renderCredibilityBadge(attribution.provenanceName, item)}
          ${provenance.riskBadge}
          ${provenance.facts}
          <span data-news-activity="${index}" hidden></span>
          ${corroborationFlagHtml(assessCorroboration(evidenceFromItem(item)))}
          ${item.lang && item.lang !== getCurrentLanguage() ? `<span class="lang-badge">${item.lang.toUpperCase()}</span>` : ''}
          ${item.storyMeta?.phase === 'breaking' ? '<span class="phase-badge breaking">BREAKING</span>' : ''}
          ${item.storyMeta?.phase === 'developing' ? `<span class="phase-badge developing">DEVELOPING${item.storyMeta.mentionCount > 1 ? ` ×${item.storyMeta.mentionCount}` : ''}</span>` : ''}
          ${item.storyMeta?.phase === 'sustained' ? '<span class="phase-badge sustained">ONGOING</span>' : ''}
          ${item.isAlert ? '<span class="alert-tag">ALERT</span>' : ''}
          ${scopeTagHtml(this.scopeRows.get(newsItemKey(item)))}
        </div>
        ${titleLink ? `<a class="item-title" href="${titleLink}" target="_blank" rel="noopener">${escapeHtml(item.title)}</a>` : `<span class="item-title">${escapeHtml(item.title)}</span>`}
        ${item.snippet ? `<div class="item-snippet">${escapeHtml(item.snippet.length > 200 ? item.snippet.slice(0, 200).replace(/\s+\S*$/, '') + '…' : item.snippet)}</div>` : ''}
        <div class="item-time">
          ${formatTime(item.pubDate)}
          ${this.showTranslate() ? `<button class="item-translate-btn" title="Translate" data-text="${escapeHtml(item.title)}">文</button>` : ''}
        </div>
      </div>
    `;
      })
      .join('');

    this.setSafeContentFirstPaint(unsafeRawHtml(html, 'legacy Panel.setContent() migration'), () => {
      // A slow or failed worker leaves these rows interactive. Only track the
      // flat list if it actually paints before the grouped view replaces it.
      this.trackActivity(sorted.map(item => ({ id: newsItemKey(item), firstSeen: item.pubDate })));
      this.renderActivityBadges();
      this.revealSearchItem();
      this.reportDataPainted(() => this.firstVisibleNewsItem());
    });
  }

  private trackActivity(rows: (ActivityRow & { firstSeen: Date })[]): void {
    activityTracker.updateItems(this.panelId, rows);
    if (!this.isFirstRender) {
      // A later report can take over the headline of a story that arrived while
      // away. Its ribbon lasts as long as that story stays unread.
      for (const { id, articleIds = [] } of rows) {
        if (activityTracker.isUnread(this.panelId, id)
          && articleIds.some(article => this.newSinceAwayIds.has(article) && activityTracker.isUnread(this.panelId, article))) {
          this.newSinceAwayIds.add(id);
        }
      }
      return;
    }
    if (rows.length === 0) return;

    // #4923: the oldest report determines whether the story arrived while
    // away. Keep that decision for each article if a filter splits the group.
    const { newIds, seenIds } = computeNewSinceVisit(
      rows.flatMap(row => (row.articleIds ?? [row.id]).map(id => ({ id, firstSeen: row.firstSeen }))),
      activityTracker.getPreviousVisitTime(),
    );
    this.newSinceAwayIds = new Set(newIds);
    activityTracker.markItemsSeen(this.panelId, seenIds);
    this.isFirstRender = false;
  }

  // The panel coalesces writes. Mark only the rows that actually painted,
  // including chunks mounted later by the windowed list.
  private renderActivityBadges(): void {
    for (const tag of this.content.querySelectorAll<HTMLElement>('[data-news-activity]')) {
      const row = tag.closest('.item');
      const id = activityTracker.getUnreadItemId(this.panelId, Number(tag.dataset.newsActivity));
      if (!row || (id === undefined && !row.classList.contains('item-new'))) continue;
      const showTag = id !== undefined && (this.newSinceAwayIds.has(id) || activityTracker.isNewItem(this.panelId, id));
      row.classList.toggle('item-new', id !== undefined);
      row.classList.toggle('item-new-highlight', id !== undefined && activityTracker.shouldHighlight(this.panelId, id));
      tag.classList.toggle('new-tag', showTag);
      tag.hidden = !showTag;
      tag.textContent = showTag ? t('common.new') : '';
    }
    this.lastScrollTop = this.content.scrollTop;
  }

  private renderClusters(clusters: ClusteredEvent[]): void {
    this.lastRawClusters = clusters;
    this.lastRawItems = null;

    // Sort based on user preference (#107). Under a focus, chosen countries
    // first, then neighbours, then no country (#10453).
    const clusterRank = new Map(clusters.map((c) => [c, this.clusterScopeRow(c)?.rank ?? (this.scopeRows.size ? 2 : 0)]));
    const sorted = [...clusters].sort((a, b) => {
      const rank = (clusterRank.get(a) ?? 0) - (clusterRank.get(b) ?? 0);
      if (rank !== 0) return rank;
      if (this.sortMode === 'newest') {
        // Pure chronological, newest first
        return b.lastUpdated.getTime() - a.lastUpdated.getTime();
      }
      // Default: threat priority first, then recency within same level
      const pa = THREAT_PRIORITY[a.threat?.level ?? 'info'];
      const pb = THREAT_PRIORITY[b.threat?.level ?? 'info'];
      if (pb !== pa) return pb - pa;
      return b.lastUpdated.getTime() - a.lastUpdated.getTime();
    });

    const totalItems = sorted.reduce((sum, c) => sum + c.sourceCount, 0);
    this.setCount(totalItems);
    this.relatedAssetContext.clear();

    // Store headlines for summarization (cap at 5 to reduce entity conflation in small models)
    this.currentHeadlines = sorted.slice(0, 5).map(c => c.primaryTitle);
    // Cluster objects don't carry a description (news:insights:v1 producer
    // doesn't plumb it yet). Passing empty bodies preserves today behavior
    // (R6); when the producer adds a primarySnippet, this falls through to
    // grounded mode without further code change.
    this.currentBodies = sorted.slice(0, 5).map(() => '');

    this.updateHeadlineSignature();

    // Cluster IDs change when a report is filtered out and can collide
    // between unrelated headlines. Track the articles behind each row.
    const trackRows = () => this.trackActivity(sorted.map(cluster => ({
      id: newsItemKey({ link: cluster.primaryLink, title: cluster.primaryTitle, source: cluster.primarySource }),
      articleIds: cluster.allItems.map(newsItemKey),
      firstSeen: cluster.firstSeen,
    })));

    // Use windowed rendering for large lists, direct render for small
    if (this.useVirtualScroll && sorted.length > VIRTUAL_SCROLL_THRESHOLD && this.windowedList) {
      this.setContentNodes();
      if (this.isLocked) return;
      trackRows();
      this.readerScrolled = false;
      this.windowedList.setItems(sorted);
      this.revealSearchItem();
      this.reportDataPainted(() => this.firstVisibleNewsItem());
    } else {
      // Direct render for small lists
      const html = sorted
        .map((cluster, index) => this.renderClusterHtmlSafely(cluster, index))
        .join('');
      this.setSafeContentFirstPaint(unsafeRawHtml(html, 'legacy Panel.setContent() migration'), () => {
        trackRows();
        this.renderActivityBadges();
        this.revealSearchItem();
        this.reportDataPainted(() => this.firstVisibleNewsItem());
      });
    }
    this.refreshRelatedAssetsAfterLazyTables(sorted);
  }

  private refreshRelatedAssetsAfterLazyTables(clusters: ClusteredEvent[]): void {
    if (this.relatedAssetTableRefreshPending) return;
    const titles = clusters.flatMap(cluster => cluster.allItems.map(item => item.title));
    this.relatedAssetTableRefreshPending = true;
    void preloadRelatedAssetTables(titles)
      .then((shouldRefresh) => {
        this.relatedAssetTableRefreshPending = false;
        if (shouldRefresh && this.lastRawClusters) {
          this.renderClusters(this.lastRawClusters);
        }
      })
      .catch(() => {
        this.relatedAssetTableRefreshPending = false;
      });
  }

  /**
   * The first headline that rendered and is on screen: a panel that kept its
   * scroll position can have its first rows above the viewport. Render-error
   * cards are not data.
   */
  private firstVisibleNewsItem(): Element | null {
    const region = this.content.getBoundingClientRect();
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight;
    const viewportWidth = window.innerWidth || document.documentElement.clientWidth;
    for (const row of this.content.querySelectorAll('.item:not(.item-render-error)')) {
      const rect = row.getBoundingClientRect();
      // Rows run top to bottom: once one starts below the panel's scroll
      // region, none after it is visible.
      if (rect.top >= region.bottom) return null;
      // Visible means the row, the panel's scroll region and the viewport overlap.
      const top = Math.max(rect.top, region.top, 0);
      const bottom = Math.min(rect.bottom, region.bottom, viewportHeight);
      const left = Math.max(rect.left, region.left, 0);
      const right = Math.min(rect.right, region.right, viewportWidth);
      if (top < bottom && left < right) return row;
    }
    return null;
  }

  private renderClusterHtmlSafely(cluster: ClusteredEvent, index: number): string {
    try {
      return this.renderClusterHtml(cluster, index);
    } catch (error) {
      console.error('[NewsPanel] Failed to render cluster card:', error, cluster);
      const clusterId = typeof cluster?.id === 'string' ? cluster.id : 'unknown-cluster';
      return `
        <div class="item clustered item-render-error" data-cluster-id="${escapeHtml(clusterId)}">
          <div class="item-source">${t('common.error')}</div>
          <div class="item-title">Failed to display this cluster.</div>
        </div>
      `;
    }
  }

  /**
   * Render a single cluster to HTML string
   */
  private renderClusterHtml(cluster: ClusteredEvent, index: number): string {
    // #6428: "N sources" is a corroboration claim, so it counts PUBLISHERS.
    // cluster.sourceCount is the article count, which read nine reprints of
    // one wire across one newsroom's feeds as nine sources. The velocity
    // badge below keeps sourceCount — velocity IS about article volume.
    const evidence = evidenceFromCluster(cluster);
    const corroboration = assessCorroboration(evidence);
    const publisherCount = badgePublisherCount(corroboration, cluster.uniquePublisherCount ?? 0);
    const sourceBadge = publisherCount > 1
      ? `<span class="source-count">${t('components.newsPanel.sources', { count: String(publisherCount), defaultValue: '{{count}} sources' })}</span>`
      : '';

    const velocity = cluster.velocity;
    const velocityBadge = velocity && velocity.level !== 'normal' && cluster.sourceCount > 1
      ? `<span class="velocity-badge ${velocity.level}">${velocity.trend === 'rising' ? '↑' : ''}+${velocity.sourcesPerHour}/hr</span>`
      : '';

    const sentimentIcon = velocity?.sentiment === 'negative' ? '⚠' : velocity?.sentiment === 'positive' ? '✓' : '';
    const sentimentBadge = sentimentIcon && Math.abs(velocity?.sentimentScore || 0) > 2
      ? `<span class="sentiment-badge ${velocity?.sentiment}">${sentimentIcon}</span>`
      : '';

    const langBadge = cluster.lang && cluster.lang !== getCurrentLanguage()
      ? `<span class="lang-badge">${cluster.lang.toUpperCase()}</span>`
      : '';

    const primaryItem = cluster.allItems.find(item =>
      item.source === cluster.primarySource && item.link === cluster.primaryLink && item.title === cluster.primaryTitle)
      ?? cluster.allItems.find(item => item.source === cluster.primarySource)
      ?? cluster.allItems[0];
    const attribution = itemAttribution(primaryItem ?? { source: cluster.primarySource });
    // Unknown provenance is always visible; "Wire" is reserved for reviewed wire types.
    const {
      riskBadge: primaryPropBadge,
      tierBadge,
      facts: primaryProvenanceFacts,
    } = renderPrimarySourceProvenance(attribution.provenanceName);

    const rosterView = describePublisherRoster(corroboration, publisherRoster(evidence));

    const assetContext = getClusterAssetContext(cluster);
    if (assetContext && assetContext.assets.length > 0) {
      this.relatedAssetContext.set(cluster.id, assetContext);
    }

    const relatedAssetsHtml = assetContext && assetContext.assets.length > 0
      ? `
        <div class="related-assets" data-cluster-id="${escapeHtml(cluster.id)}">
          <div class="related-assets-header">
            ${t('components.newsPanel.relatedAssetsNear', { location: escapeHtml(assetContext.origin.label), defaultValue: 'Related assets near {{location}}' })}
            <span class="related-assets-range">(${MAX_DISTANCE_KM}km)</span>
          </div>
          <div class="related-assets-list">
            ${assetContext.assets.map(asset => `
              <button class="related-asset" data-cluster-id="${escapeHtml(cluster.id)}" data-asset-id="${escapeHtml(asset.id)}" data-asset-type="${escapeHtml(asset.type)}">
                <span class="related-asset-type">${escapeHtml(this.getLocalizedAssetLabel(asset.type))}</span>
                <span class="related-asset-name">${escapeHtml(asset.name)}</span>
                <span class="related-asset-distance">${Math.round(asset.distanceKm)}km</span>
              </button>
            `).join('')}
          </div>
        </div>
      `
      : '';

    // Category tag from threat classification
    const cat = cluster.threat?.category;
    const catLabel = cat && cat !== 'general' ? cat.charAt(0).toUpperCase() + cat.slice(1) : '';
    const threatVarMap: Record<string, string> = { critical: '--threat-critical', high: '--threat-high', medium: '--threat-medium', low: '--threat-low', info: '--threat-info' };
    const catColor = cluster.threat ? getCSSColor(threatVarMap[cluster.threat.level] || '--text-dim') : '';
    const categoryBadge = catLabel
      ? `<span class="category-tag" style="--category-color:${catColor};--category-background:${catColor}20">${escapeHtml(catLabel)}</span>`
      : '';

    // Numeric risk score badge (0-100): from external getter or fallback to threat-level derivation
    const riskScore = this.riskScoreGetter
      ? this.riskScoreGetter(cluster)
      : (() => {
          if (!cluster.threat) return null;
          const levelScore: Record<string, number> = { critical: 95, high: 75, medium: 50, low: 25, info: 10 };
          const base = levelScore[cluster.threat.level] ?? 10;
          return Math.round(base * (cluster.threat.confidence ?? 1));
        })();
    const riskBadge = riskScore !== null && riskScore >= 50
      ? `<span class="risk-score-badge" style="color:${catColor || getCSSColor('--text-dim')};border-color:${catColor ? catColor + '40' : 'var(--border)'};background:${catColor ? catColor + '15' : 'transparent'}" title="Event risk score">${riskScore}</span>`
      : '';

    // Build class list for item
    const itemClasses = [
      'item',
      'clustered',
      cluster.isAlert ? 'alert' : '',
    ].filter(Boolean).join(' ');

    const titleLink = sanitizeUrl(cluster.primaryLink);
    return `
      <div class="${itemClasses}" ${cluster.monitorColor ? `style="border-inline-start-color: ${escapeHtml(cluster.monitorColor)}"` : ''} data-cluster-id="${escapeHtml(cluster.id)}" data-news-id="${escapeHtml(cluster.primaryLink)}">
        <div class="item-source">
          ${tierBadge}
          ${escapeHtml(attribution.publisher)}
          ${renderViaFeedLabel(attribution.viaFeed)}
          ${renderCredibilityBadge(attribution.provenanceName, primaryItem)}
          ${primaryPropBadge}
          ${primaryProvenanceFacts}
          ${langBadge}
          <span data-news-activity="${index}" hidden></span>
          ${sourceBadge}
          ${corroborationFlagHtml(corroboration)}
          ${velocityBadge}
          ${sentimentBadge}
          ${cluster.isAlert ? '<span class="alert-tag">ALERT</span>' : ''}
          ${categoryBadge}
          ${riskBadge}
          ${scopeTagHtml(this.clusterScopeRow(cluster))}
        </div>
        ${titleLink ? `<a class="item-title" href="${titleLink}" target="_blank" rel="noopener">${escapeHtml(cluster.primaryTitle)}</a>` : `<span class="item-title">${escapeHtml(cluster.primaryTitle)}</span>`}
        <div class="cluster-meta">
          <div class="cluster-roster">${rosterView ? renderPublisherRosterHtml(rosterView) : ''}</div>
          <span class="item-time">${formatTime(cluster.lastUpdated)}</span>
          ${this.showTranslate() ? `<button class="item-translate-btn" title="Translate" data-text="${escapeHtml(cluster.primaryTitle)}">文</button>` : ''}
        </div>
        ${relatedAssetsHtml}
      </div>
    `;
  }

  private setupContentDelegation(): void {
    this.content.addEventListener('click', (e) => {
      const target = getEventElement(e.target);
      if (!target) return;

      const assetBtn = target.closest<HTMLElement>('.related-asset');
      if (assetBtn) {
        e.stopPropagation();
        const clusterId = assetBtn.dataset.clusterId;
        const assetId = assetBtn.dataset.assetId;
        const assetType = assetBtn.dataset.assetType as RelatedAsset['type'] | undefined;
        if (!clusterId || !assetId || !assetType) return;
        const context = this.relatedAssetContext.get(clusterId);
        const asset = context?.assets.find(item => item.id === assetId && item.type === assetType);
        if (asset) this.onRelatedAssetClick?.(asset);
        return;
      }

      const translateBtn = target.closest<HTMLElement>('.item-translate-btn');
      if (translateBtn) {
        e.stopPropagation();
        const text = translateBtn.dataset.text;
        if (text) this.handleTranslate(translateBtn, text);
        return;
      }
    });

    this.content.addEventListener('mouseover', (e) => {
      const container = closestEventTarget<HTMLElement>(e.target, '.related-assets');
      if (!container) return;
      const related = (e as MouseEvent).relatedTarget as Node | null;
      if (related && container.contains(related)) return;
      const context = this.relatedAssetContext.get(container.dataset.clusterId ?? '');
      if (context) this.onRelatedAssetsFocus?.(context.assets, context.origin.label);
    });

    this.content.addEventListener('mouseout', (e) => {
      const container = closestEventTarget<HTMLElement>(e.target, '.related-assets');
      if (!container) return;
      const related = (e as MouseEvent).relatedTarget as Node | null;
      if (related && container.contains(related)) return;
      this.onRelatedAssetsClear?.();
    });
  }

  private getLocalizedAssetLabel(type: RelatedAsset['type']): string {
    const fallbackMap: Record<RelatedAsset['type'], { key: string; defaultValue: string }> = {
      pipeline: { key: 'modals.countryBrief.infra.pipeline', defaultValue: 'Pipelines' },
      cable: { key: 'modals.countryBrief.infra.cable', defaultValue: 'Undersea Cables' },
      datacenter: { key: 'modals.countryBrief.infra.datacenter', defaultValue: 'Data Centers' },
      base: { key: 'modals.countryBrief.infra.base', defaultValue: 'Military Bases' },
      nuclear: { key: 'modals.countryBrief.infra.nuclear', defaultValue: 'Nuclear Facilities' },
    };
    const entry = fallbackMap[type];
    return t(entry.key, { defaultValue: entry.defaultValue });
  }

  /**
   * Returns true if this panel contains a news item with the given link
   * (either as a cluster primary or secondary article).
   */
  public hasNewsItem(link: string, identity?: NewsIdentity): boolean {
    if (this.lastRawClusters) {
      return this.lastRawClusters.some(
        c => (!identity && c.primaryLink === link) || c.allItems.some(item => matchesNewsItem(item, link, identity))
      );
    }
    if (this.lastRawItems) {
      return this.lastRawItems.some(item => matchesNewsItem(item, link, identity));
    }
    return false;
  }

  /**
   * Scroll the panel to the item with the given link and flash-highlight it.
   * For virtual-scrolled panels, renders the containing chunk first.
   */
  public scrollToNewsItem(link: string, identity?: NewsIdentity): void {
    this.clearSearchReveal();
    if (!this.hasNewsItem(link, identity)) return;
    this.searchReveal = { link, identity, renderRequestId: this.renderRequestId, expiresAt: Date.now() + 3100 };
    this.searchRevealTimer = setTimeout(() => this.clearSearchReveal(), 3100);
    this.revealSearchItem();
  }

  private clearSearchReveal(): void {
    if (this.searchRevealTimer !== null) clearTimeout(this.searchRevealTimer);
    this.searchRevealTimer = null;
    this.searchReveal = null;
    this.content.querySelectorAll('.search-highlight').forEach(el => el.classList.remove('search-highlight'));
  }

  private revealSearchItem(): void {
    const selection = this.searchReveal;
    if (!selection || selection.renderRequestId !== this.renderRequestId || this.isLocked) return;
    if (Date.now() >= selection.expiresAt) {
      this.clearSearchReveal();
      return;
    }
    const { link, identity } = selection;
    if (!this.hasNewsItem(link, identity)) return;
    const cluster = this.lastRawClusters?.find(c =>
      (!identity && c.primaryLink === link) || c.allItems.some(item => matchesNewsItem(item, link, identity)));
    const selector = cluster
      ? `.item.clustered[data-cluster-id="${CSS.escape(cluster.id)}"]`
      : `.item[data-news-id="${CSS.escape(link)}"]`;
    const reveal = () => {
      if (this.searchReveal !== selection || selection.renderRequestId !== this.renderRequestId || Date.now() >= selection.expiresAt) return;
      const el = identity && !cluster
        ? [...this.content.querySelectorAll<HTMLElement>(selector)].find(row => row.dataset.newsTitle === identity.title && row.dataset.newsSource === identity.source)
        : this.content.querySelector(selector);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        this.flashHighlight(el);
      }
    };
    if (cluster && this.useVirtualScroll && this.lastRawClusters && this.lastRawClusters.length > VIRTUAL_SCROLL_THRESHOLD && this.windowedList) {
      if (this.windowedList.scrollToItem(item => item.id === cluster.id)) setTimeout(reveal, 350);
      return;
    }
    reveal();
  }

  private flashHighlight(el: Element): void {
    el.classList.remove('search-highlight');
    void (el as HTMLElement).offsetWidth;
    el.classList.add('search-highlight');
  }

  /**
   * Clean up resources
   */
  public destroy(): void {
    this.clearSearchReveal();
    this.renderRequestId += 1;
    // Clean up windowed list
    this.windowedList?.destroy();
    this.windowedList = null;

    // Remove activity tracking listeners
    if (this.boundScrollHandler) {
      this.content.removeEventListener('scroll', this.boundScrollHandler);
      this.boundScrollHandler = null;
    }
    if (this.boundClickHandler) {
      this.element.removeEventListener('click', this.boundClickHandler, true);
      this.boundClickHandler = null;
    }

    // Unregister from activity tracker
    activityTracker.unregister(this.panelId);
    for (const unsubscribe of this.accessUnsubscribers.splice(0)) unsubscribe();

    // Call parent destroy
    super.destroy();
  }
}

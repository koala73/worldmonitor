import { Panel } from './Panel';
import { createLazyClient, getRpcBaseUrl, rpcFetch } from '@/services/rpc-client';
import { getLocale, t } from '@/services/i18n';
import { sanitizeUrl } from '@/utils/sanitize';
import { parseLocalDate } from '@/utils/calendar-date';
import { addLocalDays, localYmd } from '@/utils/local-date';
import { h, replaceChildren } from '@/utils/dom-utils';
import { isDesktopRuntime } from '@/services/runtime';

import type { TechEvent, ListTechEventsResponse } from '@/generated/client/worldmonitor/research/v1/service_client';
import type { NewsItem, DeductContextDetail } from '@/types';
import { buildNewsContext } from '@/utils/news-context';
import { getHydratedData } from '@/services/bootstrap';
import { ResearchServiceClient } from '@/services/generated-rpc-clients';

type ViewMode = 'upcoming' | 'conferences' | 'earnings' | 'all';

function isNotOver(event: TechEvent, todayKey: string): boolean {
  return (event.endDate || event.startDate) >= todayKey;
}

const getResearchClient = createLazyClient(() => new ResearchServiceClient(getRpcBaseUrl(), { fetch: rpcFetch }));

export class TechEventsPanel extends Panel {
  private viewMode: ViewMode = 'upcoming';
  private events: TechEvent[] = [];
  private loading = true;
  private error: string | null = null;
  private onMapNavigate: ((lat: number, lng: number) => void) | null = null;
  private badgeDayKey = '';
  private badgeDayFmt: Intl.DateTimeFormat | null = null;

  constructor(id: string, private getLatestNews?: () => NewsItem[]) {
    super({ id, title: t('panels.events'), showCount: true, infoTooltip: t('components.techEvents.infoTooltip') });
    this.element.classList.add('panel-tall');
    void this.fetchEvents();
  }

  private async fetchEvents(): Promise<void> {
    this.loading = true;
    this.error = null;
    this.render();

    // Try hydrated bootstrap data first (instant, no RPC call)
    const hydrated = getHydratedData('techEvents') as ListTechEventsResponse | undefined;
    if (hydrated?.events?.length) {
      this.events = hydrated.events;
      this.loading = false;
      this.render();
      return;
    }

    // Fallback: single RPC call — listTechEvents reads from Redis seed,
    // retrying on empty returns the same stale result each time.
    try {
      const data = await getResearchClient().listTechEvents({
        type: '',
        mappable: false,
        days: 180,
        limit: 100,
      });
      if (!this.element?.isConnected) return;
      if (!data.success) throw new Error(data.error || 'Unknown error');
      this.events = data.events;
      this.error = null;
    } catch (err) {
      if (this.isAbortError(err)) return;
      if (!this.element?.isConnected) return;
      this.error = t('common.failedToLoad');
      console.error('[TechEvents] Fetch error:', err);
    }
    this.loading = false;
    this.render();
  }

  protected render(): void {
    if (this.loading) {
      replaceChildren(this.content,
        h('div', { className: 'tech-events-loading' },
          h('div', { className: 'loading-spinner' }),
          h('span', null, t('components.techEvents.loading')),
        ),
      );
      return;
    }

    if (this.error) {
      this.showError(this.error, () => this.refresh());
      return;
    }

    const filteredEvents = this.getFilteredEvents();
    const todayKey = localYmd(new Date());
    const upcomingConferences = this.events.filter(e => e.type === 'conference' && isNotOver(e, todayKey));
    this.setCount(upcomingConferences.length);
    const mappableCount = upcomingConferences.filter(e => e.coords && !e.coords.virtual).length;

    const tabEntries: [ViewMode, string][] = [
      ['upcoming', t('components.techEvents.upcoming')],
      ['conferences', t('components.techEvents.conferences')],
      ['earnings', t('components.techEvents.earnings')],
      ['all', t('components.techEvents.all')],
    ];

    this.setContentNodes(
      h('div', { className: 'tech-events-panel' },
        h('div', { className: 'panel-tabs' },
          ...tabEntries.map(([view, label]) =>
            h('button', {
              className: `panel-tab ${this.viewMode === view ? 'active' : ''}`,
              dataset: { view },
              onClick: () => { this.viewMode = view; this.render(); },
            }, label),
          ),
        ),
        h('div', { className: 'tech-events-stats' },
          h('span', { className: 'stat' }, `📅 ${t('components.techEvents.conferencesCount', { count: String(upcomingConferences.length) })}`),
          h('span', { className: 'stat' }, `📍 ${t('components.techEvents.onMap', { count: String(mappableCount) })}`),
          h('a', { href: 'https://www.techmeme.com/events', target: '_blank', rel: 'noopener', className: 'source-link' }, t('components.techEvents.techmemeEvents')),
        ),
        h('div', { className: 'tech-events-list' },
          ...(filteredEvents.length > 0
            ? filteredEvents.map(e => this.buildEvent(e))
            : [h('div', { className: 'empty-state' }, t('components.techEvents.noEvents'))]),
        ),
      ),
    );
  }

  private getFilteredEvents(): TechEvent[] {
    const now = new Date();
    const todayKey = localYmd(now);
    const thirtyDaysKey = localYmd(addLocalDays(now, 30));

    switch (this.viewMode) {
      case 'upcoming':
        return this.events.filter(e => isNotOver(e, todayKey) && e.startDate <= thirtyDaysKey).slice(0, 20);

      case 'conferences':
        return this.events.filter(e => e.type === 'conference' && isNotOver(e, todayKey)).slice(0, 30);

      case 'earnings':
        return this.events.filter(e => e.type === 'earnings' && isNotOver(e, todayKey)).slice(0, 30);

      case 'all':
        return this.events.filter(e => isNotOver(e, todayKey)).slice(0, 50);

      default:
        return [];
    }
  }

  private buildEvent(event: TechEvent): HTMLElement {
    const startDate = parseLocalDate(event.startDate);
    const endDate = parseLocalDate(event.endDate || event.startDate);
    const now = new Date();

    const todayKey = localYmd(now);
    const isToday = event.startDate <= todayKey && isNotOver(event, todayKey);
    const isSoon = !isToday && event.startDate <= localYmd(addLocalDays(now, 2));
    const isThisWeek = event.startDate <= localYmd(addLocalDays(now, 7));

    const dateRange = (locale: string): string => {
      const format = (date: Date): string => date.toLocaleDateString(locale, { month: 'short', day: 'numeric' });
      return endDate > startDate && endDate.toDateString() !== startDate.toDateString()
        ? `${format(startDate)} - ${format(endDate)}`
        : format(startDate);
    };
    // Only the number: some locales add a word or a dot to a day on its own.
    const locale = getLocale();
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const badgeDayKey = `${locale}|${timeZone}`;
    if (badgeDayKey !== this.badgeDayKey || !this.badgeDayFmt) {
      this.badgeDayKey = badgeDayKey;
      this.badgeDayFmt = new Intl.DateTimeFormat(locale, { day: 'numeric', timeZone });
    }
    const badgeDay = this.badgeDayFmt.formatToParts(startDate)
      .find(part => part.type === 'day')?.value ?? '';

    const typeIcons: Record<string, string> = {
      conference: '🎤',
      earnings: '📊',
      ipo: '🔔',
      other: '📌',
    };

    const typeClasses: Record<string, string> = {
      conference: 'type-conference',
      earnings: 'type-earnings',
      ipo: 'type-ipo',
      other: 'type-other',
    };

    const className = [
      'tech-event',
      typeClasses[event.type],
      isToday ? 'is-today' : '',
      isSoon ? 'is-soon' : '',
      isThisWeek ? 'is-this-week' : '',
    ].filter(Boolean).join(' ');

    const safeEventUrl = sanitizeUrl(event.url || '');

    return h('div', { className },
      h('div', { className: 'event-date' },
        h('span', { className: 'event-month' }, startDate.toLocaleDateString(getLocale(), { month: 'short' }).toLocaleUpperCase(getLocale())),
        h('span', { className: 'event-day' }, badgeDay),
        isToday ? h('span', { className: 'today-badge' }, t('components.techEvents.today')) : false,
        isSoon ? h('span', { className: 'soon-badge' }, t('components.techEvents.soon')) : false,
      ),
      h('div', { className: 'event-content' },
        h('div', { className: 'event-header' },
          h('span', { className: 'event-icon' }, typeIcons[event.type] ?? '📌'),
          h('span', { className: 'event-title' }, event.title),
          safeEventUrl
            ? h('a', { href: safeEventUrl, target: '_blank', rel: 'noopener', className: 'event-url', title: t('components.techEvents.moreInfo') }, '↗')
            : false,
        ),
        h('div', { className: 'event-meta' },
          h('span', { className: 'event-dates' }, dateRange(getLocale())),
          event.location
            ? h('span', { className: 'event-location' }, event.location)
            : false,
          isDesktopRuntime() ? h('button', {
            className: 'event-deduce-link',
            title: 'Deduce Situation with AI',
            style: 'background: none; border: none; cursor: pointer; opacity: 0.7; font-size: 1.1em; transition: opacity 0.2s; margin-left: auto; padding-right: 4px;',
            onClick: (e: Event) => {
              e.preventDefault();
              e.stopPropagation();

              let geoContext = `Event details: ${event.title} (${event.type}) taking place from ${dateRange('en-US')}. Location: ${event.location || 'Unknown/Virtual'}.`;

              if (this.getLatestNews) {
                const newsCtx = buildNewsContext(this.getLatestNews);
                if (newsCtx) geoContext += `\n\n${newsCtx}`;
              }

              const detail: DeductContextDetail = {
                query: `What is the expected impact of the tech event: ${event.title}?`,
                geoContext,
                autoSubmit: true,
              };
              document.dispatchEvent(new CustomEvent('wm:deduct-context', { detail }));
            },
          }, '\u{1F9E0}') : false,
          event.coords && !event.coords.virtual
            ? h('button', {
              className: 'event-map-link',
              title: t('components.techEvents.showOnMap'),
              onClick: (e: Event) => {
                e.preventDefault();
                this.panToLocation(event.coords!.lat, event.coords!.lng);
              },
            }, '📍')
            : false,
        ),
      ),
    );
  }

  public setMapNavigateHandler(handler: (lat: number, lng: number) => void): void {
    this.onMapNavigate = handler;
  }

  private panToLocation(lat: number, lng: number): void {
    this.onMapNavigate?.(lat, lng);
  }

  public refresh(): void {
    void this.fetchEvents();
  }
}

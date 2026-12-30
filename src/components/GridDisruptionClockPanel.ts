import { Panel } from './Panel';
import { fetchGridDisruptionClock } from '@/services/grid-disruption-clock';
import { getLocale, t } from '@/services/i18n';
import { h, replaceChildren, type DomChild } from '@/utils/dom-utils';
import { validateUrl } from '@/utils/sanitize';
import {
  deriveGridClock, GRID_CLOCK_MAX_AGE_MS, GRID_CLOCK_REGIONS, type GridClockRegion, type GridClockSnapshot, type GridClockWarning,
} from '../../shared/grid-disruption-clock.js';
import '../styles/grid-disruption-clock.css';

type ClockState = ReturnType<typeof deriveGridClock>;

function label(key: string, options?: Record<string, unknown>): string {
  return t('components.gridDisruptionClock.' + key, options);
}

let cachedTimeLocale = '';
let cachedTimeFmt: Intl.DateTimeFormat | null = null;
let cachedNumLocale = '';
let cachedNumFmt: Intl.NumberFormat | null = null;

function getGridTimeFormat(): Intl.DateTimeFormat {
  const locale = getLocale();
  if (locale !== cachedTimeLocale || !cachedTimeFmt) {
    cachedTimeLocale = locale;
    cachedTimeFmt = new Intl.DateTimeFormat(locale, {
      month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC', timeZoneName: 'short',
    });
  }
  return cachedTimeFmt;
}

function getGridNumberFormat(): Intl.NumberFormat {
  const locale = getLocale();
  if (locale !== cachedNumLocale || !cachedNumFmt) {
    cachedNumLocale = locale;
    cachedNumFmt = new Intl.NumberFormat(locale);
  }
  return cachedNumFmt;
}

function time(ms: number): HTMLElement {
  if (!Number.isFinite(ms)) return h('span', '—');
  const date = new Date(ms);
  const iso = date.toISOString();
  return h('time', { datetime: iso, title: iso }, getGridTimeFormat().format(date));
}

function elapsed(since: number | null, now: number): string {
  if (since === null) return '—';
  const minutes = Math.max(0, Math.floor((now - since) / 60_000));
  if (minutes < 60) return label('minutes', { amount: minutes });
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? label('hours', { amount: hours }) : label('days', { amount: Math.floor(hours / 24) });
}

function source(name: string, url: string): HTMLElement {
  const link = validateUrl(url);
  return link.startsWith('https://')
    ? h('a', { href: link, target: '_blank', rel: 'noopener noreferrer' }, name)
    : h('span', name);
}

function section(title: string, ...children: DomChild[]): HTMLElement {
  return h('section', { className: 'grid-clock-section' }, h('h3', title), ...children);
}

function warningRow(warning: GridClockWarning): HTMLElement {
  return h('li', { className: 'grid-clock-notice' },
    h('strong', warning.title),
    h('div', { className: 'grid-clock-meta' }, label('kind.' + warning.kind), ' · ', source(warning.sourceName, warning.sourceUrl)),
    h('div', { className: 'grid-clock-meta' }, label('issued'), ' ', time(warning.issuedAt), ' · ', label('until'), ' ', time(warning.expiresAt)));
}

function warnings(region: GridClockRegion, state: ClockState): HTMLElement {
  const current = state.activeWarnings;
  const earlier = region.recentWarnings?.filter(item => item.issuedAt <= Date.now())
    .sort((a, b) => b.issuedAt - a.issuedAt)[0];
  const checks = region.warningSources.map(check => {
    const checkedAt = check.checkedAt;
    const stale = checkedAt !== null && Date.now() - checkedAt > GRID_CLOCK_MAX_AGE_MS;
    const status = check.status === 'available' && stale ? 'stale' : check.status;
    return h('li', source(check.sourceName, check.sourceUrl), ' · ', label('checks.' + status),
      checkedAt ? h('span', ' · ', time(checkedAt)) : null);
  });
  const manualGridSource = region.warningSources.find(check => check.kind === 'grid' && check.status === 'not_monitored');
  return section(label('warnings'),
    !region.warningSources.some(check => check.kind === 'grid')
      ? h('p', { className: 'grid-clock-meta' }, label('kind.grid'), ' · ', label('checks.not_monitored')) : null,
    current.length ? h('ul', { className: 'grid-clock-list' }, ...current.map(warningRow))
      : h('p', state.warningsFresh ? label('noActive') : label('unknownWarnings')),
    manualGridSource ? h('p', { className: 'grid-clock-meta' }, label('operatorLink'), ' ',
      source(manualGridSource.sourceName, manualGridSource.sourceUrl)) : null,
    earlier ? h('details', { dataset: { clockDisclosure: 'prior-notice' } }, h('summary', label('priorNotice')), h('ul', { className: 'grid-clock-list' }, warningRow(earlier))) : null,
    h('details', { dataset: { clockDisclosure: 'sources' } }, h('summary', label('sources')), h('ul', { className: 'grid-clock-checks' }, ...checks)));
}

function recovery(region: GridClockRegion, state: ClockState): HTMLElement {
  const format = getGridNumberFormat();
  const point = state.freshness === 'unavailable' ? null : region.current;
  let change = label('noComparison');
  if (state.changeCustomers !== null) {
    const delta = state.changeCustomers;
    change = label(delta < 0 ? 'decreased' : delta > 0 ? 'increased' : 'unchanged',
      { amount: format.format(Math.abs(delta)) });
  }
  const history = [...region.history].sort((a, b) => b.observedAt - a.observedAt);
  const historyList = history.length ? h('details', { dataset: { clockDisclosure: 'history' } }, h('summary', label('history', { total: format.format(history.length) })),
    h('ol', { className: 'grid-clock-history' }, ...history.map(item =>
      h('li', time(item.observedAt), h('span', item.customersOut === null ? label('unknown') : format.format(item.customersOut)),
        h('small', item.coverageLabel))))) : null;
  return section(label('recovery'),
    h('p', change, state.comparisonAt === null ? null : h('span', ' · ', label('since'), ' ', time(state.comparisonAt))),
    point?.peakLoadRestoredPct == null ? null : h('p', label('peakLoad', { percent: format.format(point.peakLoadRestoredPct) })),
    historyList);
}

export class GridDisruptionClockPanel extends Panel {
  private snapshot: GridClockSnapshot | null = null;
  private selected: GridClockRegion['code'] = 'CA';
  private refreshFailed = false;
  private clockTimer: ReturnType<typeof setInterval>;
  private readonly selector = h('div', { className: 'panel-filters grid-clock-selector', role: 'group' });
  private readonly readings = h('div');
  private readonly clock = h('div', { className: 'grid-clock' }, this.selector, this.readings);

  constructor() {
    super({
      id: 'grid-disruption-clock', title: t('panels.gridDisruptionClock'), trackActivity: false,
    });
    this.showLoading();
    this.clockTimer = setInterval(() => this.render(), 60_000);
  }

  public override destroy(): void {
    clearInterval(this.clockTimer);
    super.destroy();
  }

  public async fetchData(): Promise<void> {
    try {
      this.snapshot = await fetchGridDisruptionClock();
      if (!this.snapshot.regions.some(region => region.code === this.selected)) this.selected = 'CA';
      this.refreshFailed = false;
    } catch {
      if (!this.snapshot) {
        this.showError(label('loadError'), () => void this.fetchData());
        return;
      }
      this.refreshFailed = true;
    }
    this.render();
  }

  private render(): void {
    const region = this.snapshot?.regions.find(item => item.code === this.selected);
    if (!region) return;
    if (this.isLocked) {
      this.clearErrorState();
      return;
    }
    // A local clock tick must not close disclosures or steal keyboard focus.
    const openDetails = new Set([...this.content.querySelectorAll<HTMLDetailsElement>('details[open]')]
      .map(detail => detail.dataset.clockDisclosure));
    const focused = this.content.contains(document.activeElement) ? document.activeElement : null;
    const focusedRegion = focused instanceof HTMLElement ? focused.dataset.region : undefined;
    const focusedSummary = focused?.tagName === 'SUMMARY';
    const focusedHref = focused instanceof HTMLAnchorElement ? focused.href : null;
    const focusedDisclosure = focused?.closest('details')?.dataset.clockDisclosure;
    const now = Date.now();
    const state = deriveGridClock(region, now);
    const point = state.freshness === 'unavailable' ? null : region.current;
    const number = getGridNumberFormat();
    const regions = this.snapshot!.regions;
    this.selector.setAttribute('aria-label', label('region'));
    if (this.selector.children.length !== regions.length
      || regions.some(({ code }, index) => this.selector.children[index]?.getAttribute('data-region') !== code)) {
      this.selector.replaceChildren(...regions.map(({ code }) => h('button', {
        type: 'button', className: 'panel-filter', 'data-region': code,
        onclick: (event: MouseEvent) => {
          (event.currentTarget as HTMLButtonElement).focus({ preventScroll: true });
          this.selected = code;
          this.render();
        },
      }, GRID_CLOCK_REGIONS[code].name)));
    }
    for (const button of this.selector.children) {
      button.setAttribute('aria-pressed', String(button.getAttribute('data-region') === this.selected));
    }
    const firstWarning = state.activeWarnings.length
      ? Math.min(...state.activeWarnings.map(warning => warning.issuedAt)) : null;
    const ageLabel = elapsed(firstWarning ?? point?.observedAt ?? null, now);
    const currentTotal = point?.customersOut;
    if (this.refreshFailed) this.setDataBadge('cached');
    else if (state.freshness === 'fresh' || state.warningsFresh) this.setDataBadge('live');
    else if (state.freshness === 'stale') this.setDataBadge('cached');
    else this.setDataBadge('unavailable');
    this.clock.dataset.phase = state.phase;
    replaceChildren(this.readings,
      this.refreshFailed ? h('p', { className: 'grid-clock-meta', role: 'status' }, label('retained')) : null,
      h('div', { className: 'grid-clock-readout' },
        h('div', h('span', { className: 'grid-clock-phase' }, label('phase.' + state.phase)),
          h('strong', { className: 'grid-clock-total' }, currentTotal == null ? label('unknown') : number.format(currentTotal)),
          h('div', { className: 'grid-clock-meta' }, label(state.freshness === 'stale' || this.refreshFailed ? 'lastCustomers' : 'customers'))),
        h('div', { className: 'grid-clock-age' }, h('strong', ageLabel), h('span', label(firstWarning ? 'warningAge' : 'dataAge')))),
      point ? h('p', { className: 'grid-clock-coverage' }, point.coverageLabel,
        point.customersTracked === null ? h('span', ' · ', label('denominatorUnknown')) : h('span', ' · ', label('tracked', { amount: number.format(point.customersTracked) })),
        h('span', { className: 'grid-clock-attribution' }, source(point.sourceName, point.sourceUrl), ' · ', time(point.observedAt)),
        point.detail ? h('span', { className: 'grid-clock-attribution' }, point.detail) : null)
        : h('p', { className: 'grid-clock-coverage' }, label('noObservation')),
      warnings(region, state), recovery(region, state));
    if (this.clock.parentElement !== this.content) this.setContentNodes(this.clock);
    else this.clearErrorState();
    for (const detail of this.content.querySelectorAll('details')) {
      const summary = detail.querySelector('summary');
      detail.open = openDetails.has(detail.dataset.clockDisclosure);
      if (focusedSummary && detail.dataset.clockDisclosure === focusedDisclosure) summary?.focus({ preventScroll: true });
    }
    if (focusedRegion && !focused?.isConnected) {
      this.content.querySelector<HTMLButtonElement>(`button[data-region="${focusedRegion}"]`)?.focus({ preventScroll: true });
    }
    if (focusedHref) {
      [...this.content.querySelectorAll('a')].find(link => link.href === focusedHref
        && link.closest('details')?.dataset.clockDisclosure === focusedDisclosure)?.focus({ preventScroll: true });
    }
  }
}

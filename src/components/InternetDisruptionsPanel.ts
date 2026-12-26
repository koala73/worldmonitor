import { Panel } from './Panel';
import { getLocale, t } from '@/services/i18n';
import { h } from '@/utils/dom-utils';
import type { InternetOutage } from '@/types';
import type { ResolvedScope } from '@/services/tab-focus';
import { countryCodeFromName } from '@/services/scope-attribution';
import { PanelScopeFilter, focusedEmptyNode, scopeTagNode, type ScopeRow, type ScopeView } from './panel-scope-filter';
import type {
  ListInternetConnectivityResponse,
  ListInternetDdosAttacksResponse,
  TrafficAnomaly,
} from '@/generated/client/worldmonitor/infrastructure/v1/service_client';
import {
  compareOutageSources,
  currentIodaReading,
  type IodaReading,
  type RadarReading,
  type SourceComparisonRow,
  type SourceVerdict,
} from '@/services/infrastructure/outage-source-comparison';
import { closestEventTarget } from '@/utils/event-element';

const IODA_BADGE_CLASS: Record<IodaReading, string> = {
  blackout: 'severity-total',
  outage: 'severity-major',
  degraded: 'severity-partial',
  normal: 'historical',
  unmeasured: 'historical',
};
const RADAR_BADGE_CLASS: Record<RadarReading, string> = {
  nationwide: 'severity-total',
  regional: 'severity-major',
  none: 'historical',
};
const VERDICT_KEY: Record<SourceVerdict, string> = {
  agree: 'agree',
  disagree: 'disagree',
  partial: 'partial',
  regional: 'regional',
  'ioda-only': 'iodaOnly',
  unmeasured: 'unmeasured',
};
const IODA_I18N = 'components.internetDisruptions.ioda';

interface SourceComparison {
  rows: SourceComparisonRow[];
  /** Countries with a current IODA reading. */
  measured: number;
}

type Tab = 'outages' | 'ddos' | 'anomalies';

export class InternetDisruptionsPanel extends Panel {
  private tab: Tab = 'outages';
  private outages: InternetOutage[] = [];
  private ddos: ListInternetDdosAttacksResponse | null = null;
  private anomalies: TrafficAnomaly[] = [];
  private connectivity: ListInternetConnectivityResponse | null = null;
  // Dashboard focus (#10453): only outages name a country (a Cloudflare Radar
  // name). The DDoS and Anomalies tabs are global and say so in the strip.
  private readonly scopeFilter: PanelScopeFilter;
  private hasData = false;

  constructor() {
    super({
      id: 'internet-disruptions',
      title: t('panels.internetDisruptions'),
      showCount: true,
      trackActivity: true,
      infoTooltip: t('components.internetDisruptions.infoTooltip'),
    });
    this.scopeFilter = new PanelScopeFilter({ content: this.content, onChange: () => this.render() });
    this.content.addEventListener('click', (e: Event) => {
      const btn = closestEventTarget<HTMLElement>(e.target, '[data-tab]');
      if (btn?.dataset.tab) {
        this.tab = btn.dataset.tab as Tab;
        this.render();
      }
    });
    this.showLoading();
  }

  public setOutages(outages: InternetOutage[]): void {
    this.outages = outages;
    this.hasData = true;
    this.render();
  }

  public setDdos(data: ListInternetDdosAttacksResponse): void {
    this.ddos = data;
    this.hasData = true;
    this.render();
  }

  public setAnomalies(anomalies: TrafficAnomaly[]): void {
    this.anomalies = anomalies;
    this.hasData = true;
    this.render();
  }

  public setConnectivity(data: ListInternetConnectivityResponse): void {
    this.connectivity = data;
    this.hasData = true;
    this.render();
  }

  public override applyScope(scope: ResolvedScope | null): void {
    if (!this.scopeFilter.setScope(scope)) return;
    // The next successful delivery draws with the new focus; redrawing now
    // would erase the loading state or a load failure.
    if (this.hasData && !this.showingLoadFailure) this.render();
  }

  public override showLoading(message?: string): void {
    this.scopeFilter?.hideStrip();
    super.showLoading(message);
  }

  public override showError(message?: string, onRetry?: () => void, autoRetrySeconds?: number): void {
    this.scopeFilter.hideStrip();
    super.showError(message, onRetry, autoRetrySeconds);
  }

  protected render(): void {
    const view = this.scopeFilter.view(this.outages, (o) => countryCodeFromName(o.country));
    const comparison = this.sourceComparison();
    // The panel and Outages tab counts follow the focus; anomalies are global.
    this.setCount(view.rows.length + this.anomalies.length);
    // The strip counts both sources: an IODA-only row hidden by focus must stay
    // revealable when Radar has nothing to hide.
    const stripCountries = [
      ...this.outages.map((o) => countryCodeFromName(o.country)),
      ...(comparison?.rows ?? []).filter((row) => row.radar === 'none').map((row) => row.countryCode),
    ];
    if (this.tab !== 'outages') this.scopeFilter.renderStrip(null, t('focus.filter.tabNotFiltered'));
    else if (stripCountries.length === 0) this.scopeFilter.hideStrip();
    else this.scopeFilter.renderStrip(this.scopeFilter.view(stripCountries, (code) => code));
    const tabs = this.buildTabs(view.rows.length);
    const body = this.tab === 'outages'
      ? this.buildOutages(view, comparison)
      : this.tab === 'ddos'
        ? this.buildDdos()
        : this.buildAnomalies();
    // Route through the sanctioned helper (#6557). render() has four callers:
    // the three data setters (setOutages/setDdos/setAnomalies), each a proven
    // success, and the [data-tab] click listener bound in the constructor,
    // which is not. Clearing the error state on a tab click is harmless only
    // because showError() replaces this.content, so no tab button survives for
    // the user to click while the chip is set. If a retry callback is ever
    // wired to this panel, give the tab path a write that does not clear —
    // otherwise a click resets the backoff rung on a still-failing source.
    // applyScope and the focus strip also call render(); applyScope skips it
    // during a load failure and showError hides the strip.
    this.setContentNodes(tabs, body);
  }

  private buildTabs(outageCount: number): HTMLElement {
    const counts: Record<Tab, number> = {
      outages: outageCount,
      ddos: this.ddos ? (this.ddos.protocol.length + this.ddos.vector.length) : 0,
      anomalies: this.anomalies.length,
    };
    const labels: Record<Tab, string> = {
      outages: t('panels.internetDisruptionsTabs.outages'),
      ddos: t('panels.internetDisruptionsTabs.ddos'),
      anomalies: t('panels.internetDisruptionsTabs.anomalies'),
    };
    return h('div', { className: 'panel-tabs id-tabs' },
      ...(['outages', 'ddos', 'anomalies'] as Tab[]).map(tab =>
        h('button', {
          className: `panel-tab id-tab-btn${this.tab === tab ? ' active' : ''}`,
          dataset: { tab },
        },
          labels[tab],
          counts[tab] > 0 ? h('span', { className: 'id-tab-count' }, String(counts[tab])) : false,
        ),
      ),
    );
  }

  // ── Tab: Outages ──────────────────────────────────────────────────────────

  private buildOutages(view: ScopeView<InternetOutage>, source: SourceComparison | null): HTMLElement {
    const radar = this.buildRadarOutages(view);
    const comparison = source ? this.buildSourceComparison(source) : null;
    return comparison ? h('div', { className: 'id-outages' }, radar, comparison) : radar;
  }

  private buildRadarOutages(view: ScopeView<InternetOutage>): HTMLElement {
    if (!this.outages.length) {
      return h('div', { className: 'id-empty' }, t('components.internetDisruptions.noOutages'));
    }
    if (view.emptyByFocus) return focusedEmptyNode(t('focus.filter.emptyOutages'));
    // Chosen countries, then neighbours, then no-country rows; severity within each.
    const sorted = [...view.rows].sort((a, b) => {
      const order = { total: 0, major: 1, partial: 2 };
      return a.rank - b.rank || (order[a.item.severity] ?? 3) - (order[b.item.severity] ?? 3);
    });
    return h('div', { className: 'id-list' },
      ...sorted.map(row => this.buildOutageRow(row.item, row)),
    );
  }

  private buildOutageRow(o: InternetOutage, row?: ScopeRow<InternetOutage>): HTMLElement {
    const severityColor = o.severity === 'total' ? 'var(--semantic-critical)' : o.severity === 'major' ? 'var(--semantic-high)' : 'var(--semantic-elevated)';
    const badge = o.severity === 'total' ? 'NATIONWIDE' : o.severity === 'major' ? 'REGIONAL' : 'PARTIAL';
    const ongoing = !o.endDate;
    return h('div', { className: 'id-row' },
      h('div', { className: 'id-row-header' },
        h('span', { className: 'id-severity-dot', style: { color: severityColor } }, '●'),
        h('span', { className: 'id-row-title' }, o.country),
        scopeTagNode(row),
        h('span', { className: `id-badge severity-${o.severity}` }, badge),
        ongoing
          ? h('span', { className: 'id-badge ongoing' }, '⚡ LIVE')
          : h('span', { className: 'id-badge historical' }, 'RESOLVED'),
      ),
      h('div', { className: 'id-row-sub' }, o.title),
      h('div', { className: 'id-row-meta' }, this.formatSpan(o.pubDate.getTime(), o.endDate?.getTime())),
      o.cause ? h('div', { className: 'id-row-meta' }, o.cause.replace(/_/g, ' ')) : false,
    );
  }

  // ── Outages tab: Cloudflare Radar vs IODA ─────────────────────────────────

  /**
   * Null until IODA has published, and again once no country has a current
   * reading: expired readings are no data, never "every country reachable".
   */
  private sourceComparison(): SourceComparison | null {
    const data = this.connectivity;
    if (!data || !data.fetchedAt || !data.countries.length) return null;
    const now = Date.now();
    const measured = data.countries.filter((c) => currentIodaReading(c, now).reading !== 'unmeasured').length;
    if (!measured) return null;
    return { rows: compareOutageSources(this.outages, data.countries, countryCodeFromName, now), measured };
  }

  private buildSourceComparison({ rows, measured }: SourceComparison): HTMLElement {
    const data = this.connectivity!;
    const view = this.scopeFilter.view(rows, (row) => row.countryCode);
    const p = IODA_I18N;
    const body = view.rows.length
      ? h('div', { className: 'id-list' }, ...view.rows.map((row) => this.buildSourceRow(row.item, row)))
      : h('div', { className: 'id-source-empty' }, view.emptyByFocus || rows.length
        ? t(`${p}.noneInFocus`)
        : t(`${p}.allNormal`, { count: measured }));
    return h('div', { className: 'id-section id-source-comparison' },
      h('div', { className: 'id-section-title' }, t(`${p}.title`)),
      body,
      h('div', { className: 'id-source-note' }, t(`${p}.caveat`)),
      h('div', { className: 'id-source-note' }, t(`${p}.attribution`, { time: this.formatEpoch(data.fetchedAt) })),
    );
  }

  private buildSourceRow(row: SourceComparisonRow, scope: ScopeRow<SourceComparisonRow>): HTMLElement {
    const p = IODA_I18N;
    const radarLabel: Record<RadarReading, string> = {
      nationwide: t(`${p}.radarNationwide`),
      regional: t(`${p}.radarRegional`),
      none: t(`${p}.radarNone`),
    };
    return h('div', { className: `id-source-row verdict-${row.verdict}`, dataset: { country: row.countryCode } },
      h('div', { className: 'id-row-header' },
        h('span', { className: 'id-row-title' }, row.countryName),
        scopeTagNode(scope),
        h('span', { className: `id-badge ${RADAR_BADGE_CLASS[row.radar]}` }, radarLabel[row.radar]),
        h('span', { className: `id-badge ${IODA_BADGE_CLASS[row.ioda]}` }, t(`${p}.band.${row.ioda}`)),
      ),
      h('div', { className: 'id-source-verdict' }, t(`${p}.verdict.${VERDICT_KEY[row.verdict]}`)),
      row.iodaRatio !== null
        ? h('div', { className: 'id-row-meta' }, t(`${p}.ratio`, { pct: Math.floor(row.iodaRatio * 100) }))
        : false,
    );
  }

  // ── Tab: DDoS ─────────────────────────────────────────────────────────────

  private buildDdos(): HTMLElement {
    const l3Targets = this.ddos?.topTargetLocations ?? [];
    const l7Targets = this.ddos?.topLayer7TargetLocations ?? [];
    if (!this.ddos || (!this.ddos.protocol.length && !this.ddos.vector.length && !l3Targets.length && !l7Targets.length)) {
      return h('div', { className: 'id-empty' }, t('components.internetDisruptions.noDdos'));
    }
    const d = this.ddos;
    const dateRange = d.dateRangeStart
      ? `${this.formatDate(d.dateRangeStart)} – ${this.formatDate(d.dateRangeEnd)}`
      : '';

    return h('div', { className: 'id-ddos' },
      dateRange ? h('div', { className: 'id-date-range' }, dateRange) : false,

      d.protocol.length > 0
        ? h('div', { className: 'id-section' },
            h('div', { className: 'id-section-title' }, t('components.internetDisruptions.byProtocol')),
            ...d.protocol.map(e => this.buildBar(e.label, e.percentage, '#b400ff')),
          )
        : false,

      d.vector.length > 0
        ? h('div', { className: 'id-section' },
            h('div', { className: 'id-section-title' }, t('components.internetDisruptions.byVector')),
            ...d.vector.map(e => this.buildBar(e.label, e.percentage, 'var(--semantic-high)')),
          )
        : false,

      l3Targets.length > 0
        ? h('div', { className: 'id-section', dataset: { ddosLayer: 'l3' } },
            h('div', { className: 'id-section-title' }, `${t('components.internetDisruptions.topTargets')} (L3/L4)`),
            ...l3Targets.slice(0, 8).map(loc =>
              this.buildBar(loc.countryName || loc.countryCode, loc.percentage, 'var(--semantic-critical)'),
            ),
          )
        : false,

      l7Targets.length > 0
        ? h('div', { className: 'id-section', dataset: { ddosLayer: 'l7' } },
            h('div', { className: 'id-section-title' }, `${t('components.internetDisruptions.topTargets')} (L7)`),
            ...l7Targets.slice(0, 8).map(loc =>
              this.buildBar(loc.countryName || loc.countryCode, loc.percentage, 'var(--semantic-elevated)'),
            ),
          )
        : false,
    );
  }

  private buildBar(label: string, pct: number, color: string): HTMLElement {
    return h('div', { className: 'id-bar-row' },
      h('span', { className: 'id-bar-label' }, label),
      h('div', { className: 'id-bar-track' },
        h('div', { className: 'id-bar-fill', style: { width: `${Math.min(pct, 100)}%`, background: color } }),
      ),
      h('span', { className: 'id-bar-pct' }, `${pct.toFixed(1)}%`),
    );
  }

  // ── Tab: Anomalies ────────────────────────────────────────────────────────

  private buildAnomalies(): HTMLElement {
    if (!this.anomalies.length) {
      return h('div', { className: 'id-empty' }, t('components.internetDisruptions.noAnomalies'));
    }
    // Cloudflare's status is a verification state; only endDate says an anomaly ended.
    const sorted = [...this.anomalies].sort((a, b) =>
      Number(Boolean(a.endDate)) - Number(Boolean(b.endDate)) || (b.startDate ?? 0) - (a.startDate ?? 0));
    return h('div', { className: 'id-list' },
      ...sorted.map(a => this.buildAnomalyRow(a)),
    );
  }

  private buildAnomalyRow(a: TrafficAnomaly): HTMLElement {
    const ongoing = !a.endDate;
    const typeLabel = a.type.replace(/^ANOMALY_/, '');
    const location = a.locationName || a.locationCode || '';
    const asn = a.asnName ? `AS${a.asn} ${a.asnName}` : '';
    return h('div', { className: 'id-row' },
      h('div', { className: 'id-row-header' },
        h('span', { className: 'id-anomaly-type' }, typeLabel),
        location ? h('span', { className: 'id-row-title' }, location) : false,
        ongoing
          ? h('span', { className: 'id-badge ongoing' }, '⚡ ONGOING')
          : h('span', { className: 'id-badge historical' }, 'ENDED'),
      ),
      asn ? h('div', { className: 'id-row-meta' }, asn) : false,
      a.startDate
        ? h('div', { className: 'id-row-meta' }, this.formatSpan(a.startDate, a.endDate))
        : false,
    );
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  private formatDate(iso: string): string {
    try { return new Date(iso).toLocaleDateString(getLocale(), { month: 'short', day: 'numeric' }); }
    catch { return iso; }
  }

  private formatSpan(startMs: number, endMs?: number): string {
    return endMs ? `${this.formatEpoch(startMs)} – ${this.formatEpoch(endMs)}` : this.formatEpoch(startMs);
  }

  private formatEpoch(ms: number): string {
    try { return new Date(ms).toLocaleString(getLocale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); }
    catch { return ''; }
  }
}

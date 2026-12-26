import type {
  GetChinaMacroSnapshotResponse,
} from '@/generated/client/worldmonitor/economic/v1/service_client';
import { Panel } from './Panel';
import { createLazyClient, getRpcBaseUrl, rpcFetch } from '@/services/rpc-client';
import { EconomicServiceClient } from '@/services/generated-rpc-clients';
import { getLocale, t } from '@/services/i18n';
import { escapeHtml, unsafeRawHtml } from '@/utils/sanitize';
import { getEurostatCountryData } from '@/services/economic';
import type { GetEurostatCountryDataResponse } from '@/services/economic';
import { ensureHydrated } from '@/services/bootstrap';
import {
  chinaTileHtml,
  hasChinaMacroData,
  isChinaLaunchReady,
  normalizeHydratedChina,
} from './macro-tiles-china';
import { closestEventTarget } from '@/utils/event-element';

const getEconomicClient = createLazyClient(() => new EconomicServiceClient(getRpcBaseUrl(), { fetch: rpcFetch }));

type Tab = 'us' | 'eu' | 'cn';

interface MacroTile {
  id: string;
  label: string;
  value: number | null;
  prior: number | null;
  date: string;
  lowerIsBetter: boolean;
  neutral?: boolean;
  format: (v: number) => string;
  deltaUnit: DeltaUnit;
}

type DeltaUnit = 'pp' | 'billions';

const DELTA_UNITS: Record<DeltaUnit, { digits: number; format: (magnitude: number) => string }> = {
  pp: { digits: 2, format: (m) => `${m.toFixed(2)} pp` },
  billions: { digits: 0, format: (m) => `${m.toLocaleString(getLocale(), { maximumFractionDigits: 0 })}B` },
};

function roundHalfAway(v: number, digits: number): number {
  const scale = 10 ** digits;
  return (Math.sign(v) * Math.round(Number((Math.abs(v) * scale).toPrecision(12)))) / scale || 0;
}

function pctFmt(v: number): string {
  return `${roundHalfAway(v, 1).toFixed(1)}%`;
}

function gdpFmt(v: number): string {
  return `$${v.toLocaleString(getLocale(), { maximumFractionDigits: 0 })}B`;
}

function yearEarlierMonth(date: string): string {
  return `${Number(date.slice(0, 4)) - 1}${date.slice(4, 7)}`;
}

function yoyAt(obs: { date: string; value: number }[], index: number): number | null {
  const current = obs[index];
  if (!current) return null;
  const base = obs.find((o) => o.date.slice(0, 7) === yearEarlierMonth(current.date));
  return base && base.value > 0 ? ((current.value - base.value) / base.value) * 100 : null;
}

function cpiYoY(obs: { date: string; value: number }[]): { value: number | null; prior: number | null; date: string } {
  const latest = obs[obs.length - 1];
  if (!latest) return { value: null, prior: null, date: '' };
  const yoy = yoyAt(obs, obs.length - 1);
  return { value: yoy, prior: yoy === null ? null : yoyAt(obs, obs.length - 2), date: latest.date };
}

function lastTwo(obs: { date: string; value: number }[]): { value: number | null; prior: number | null; date: string } {
  const last = obs[obs.length - 1];
  if (!obs.length || !last) return { value: null, prior: null, date: '' };
  const prev = obs[obs.length - 2];
  return { value: last.value, prior: prev?.value ?? null, date: last.date };
}

function deltaClass(delta: number, lowerIsBetter: boolean, neutral: boolean): string {
  if (neutral || delta === 0) return 'neutral';
  return (lowerIsBetter ? delta < 0 : delta > 0) ? 'positive' : 'negative';
}

function formatDelta(delta: number, unit: DeltaUnit): { text: string; rounded: number } {
  const { digits, format } = DELTA_UNITS[unit];
  const rounded = roundHalfAway(delta, digits);
  const sign = rounded > 0 ? '+' : rounded < 0 ? '-' : '';
  return { text: `${sign}${format(Math.abs(rounded))}`, rounded };
}

function tileHtml(tile: MacroTile): string {
  const val = tile.value !== null ? escapeHtml(tile.format(tile.value)) : 'N/A';
  const change = tile.value !== null && tile.prior !== null ? formatDelta(tile.value - tile.prior, tile.deltaUnit) : null;
  const delta = change?.rounded ?? null;
  const deltaStr = change ? `${change.text} vs prior` : '';
  const changeClass = delta !== null ? deltaClass(delta, tile.lowerIsBetter, tile.neutral ?? false) : 'neutral';
  return `<div class="macro-summary-card panel-stat">
    <div class="macro-summary-head">
      <span class="indicator-name panel-stat-label">${escapeHtml(tile.label)}</span>
    </div>
    <div class="macro-summary-value panel-stat-value">${val}</div>
    ${deltaStr ? `<div class="macro-summary-change ${changeClass}">${escapeHtml(deltaStr)}</div>` : ''}
    <div class="indicator-date">${escapeHtml(tile.date)}</div>
  </div>`;
}

const EU_CORE = ['DE', 'FR', 'IT', 'ES'];

function fmtEuDate(d: string): string {
  if (!d) return '';
  // YYYY-MM → "Jan 2026"; YYYY-QN stays as-is
  const parts = /^(\d{4})-(\d{2})$/.exec(d);
  if (parts) {
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const mon = months[parseInt(parts[2] ?? '0', 10) - 1];
    return mon ? `${mon} ${parts[1] ?? d}` : d;
  }
  return d;
}

function euAvg(
  eurostat: GetEurostatCountryDataResponse,
  key: 'cpi' | 'unemployment' | 'gdpGrowth',
): { value: number | null; prior: number | null; date: string; countries: string[] } {
  const values: number[] = [];
  const countries: string[] = [];
  const priorValues: number[] = [];
  let latestDate = '';
  for (const code of EU_CORE) {
    const m = eurostat.countries[code]?.[key];
    if (m && typeof m.value === 'number' && Number.isFinite(m.value)) {
      values.push(m.value);
      countries.push(code);
      if (!latestDate || m.date > latestDate) latestDate = m.date;
    }
    if (m?.hasPrior && Number.isFinite(m.priorValue)) {
      priorValues.push(m.priorValue);
    }
  }
  if (values.length === 0) return { value: null, prior: null, date: '', countries };
  const mean = (xs: number[]) => Number((xs.reduce((s, v) => s + v, 0) / xs.length).toPrecision(12));
  const avg = mean(values);
  const priorAvg = priorValues.length === values.length ? mean(priorValues) : null;
  return { value: avg, prior: priorAvg, date: fmtEuDate(latestDate), countries };
}

export class MacroTilesPanel extends Panel {
  private _hasData = false;
  private _tab: Tab = 'us';
  private _usTiles: MacroTile[] = [];
  private _eurostat: GetEurostatCountryDataResponse | null = null;
  private _estrObs: { date: string; value: number }[] = [];
  private _china: GetChinaMacroSnapshotResponse | null = null;

  constructor() {
    super({ id: 'macro-tiles', title: 'Macro Indicators', showCount: false, infoTooltip: t('components.macroTiles.infoTooltip') });

    this.content.addEventListener('click', (e) => {
      const btn = closestEventTarget<HTMLElement>(e.target, '[data-tab]');
      if (btn?.dataset.tab === 'us' || btn?.dataset.tab === 'eu' || btn?.dataset.tab === 'cn') {
        this._tab = btn.dataset.tab as Tab;
        this._render();
      }
    });
    this.content.addEventListener('keydown', (e) => {
      if (!(e instanceof KeyboardEvent)) return;
      const btn = closestEventTarget<HTMLElement>(e.target, '[role="tab"][data-tab]');
      if (!btn || !['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) return;
      const tabs = this._availableTabs();
      const current = tabs.indexOf(btn.dataset.tab as Tab);
      if (current < 0) return;
      e.preventDefault();
      const next = e.key === 'Home'
        ? tabs[0]
        : e.key === 'End'
          ? tabs[tabs.length - 1]
          : tabs[(current + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
      if (!next) return;
      this._tab = next;
      this._render(() => {
        this.content.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus();
      });
    });
  }

  public async fetchData(): Promise<boolean> {
    this.showLoading();
    try {
      const client = getEconomicClient();
      const china = Promise.all([
        ensureHydrated('chinaMacro'),
        ensureHydrated('chinaReleaseCalendar'),
      ]).then(([hydratedMacro, hydratedCalendar]) => (
        normalizeHydratedChina(hydratedMacro, hydratedCalendar) ?? client.getChinaMacroSnapshot({})
      ));
      const [fredResp, eurostatResp, chinaResp] = await Promise.allSettled([
        client.getFredSeriesBatch({
          seriesIds: ['CPIAUCSL', 'UNRATE', 'GDP', 'FEDFUNDS', 'ESTR'],
          limit: 14,
        }),
        getEurostatCountryData(),
        china,
      ]);

      const results = fredResp.status === 'fulfilled' ? (fredResp.value.results ?? {}) : {};
      this._estrObs = results['ESTR']?.observations ?? [];

      if (eurostatResp.status === 'fulfilled' && !eurostatResp.value.unavailable) {
        this._eurostat = eurostatResp.value;
      }
      this._china = chinaResp.status === 'fulfilled' ? chinaResp.value : null;

      const cpi = cpiYoY(results['CPIAUCSL']?.observations ?? []);
      const unrate = lastTwo(results['UNRATE']?.observations ?? []);
      const gdp = lastTwo(results['GDP']?.observations ?? []);
      const fed = lastTwo(results['FEDFUNDS']?.observations ?? []);

      this._usTiles = [
        { id: 'cpi', label: 'Consumer price inflation (annual)', ...cpi, lowerIsBetter: true, format: pctFmt, deltaUnit: 'pp' },
        { id: 'unrate', label: 'Unemployment', ...unrate, lowerIsBetter: true, format: pctFmt, deltaUnit: 'pp' },
        { id: 'gdp', label: 'Economic output (billions)', ...gdp, lowerIsBetter: false, format: gdpFmt, deltaUnit: 'billions' },
        { id: 'fed', label: 'Fed Funds Rate', ...fed, lowerIsBetter: false, neutral: true, format: pctFmt, deltaUnit: 'pp' },
      ];

      const hasUs = this._usTiles.some(t => t.value !== null);
      const hasEu = this._eurostat !== null;
      const hasChina = hasChinaMacroData(this._china);
      if (!hasUs && !hasEu && !hasChina) {
        if (!this._hasData) this.showError('Macro data unavailable', () => void this.fetchData());
        return false;
      }
      if (!hasUs && this._tab === 'us') this._tab = hasChina ? 'cn' : 'eu';
      if (!hasChina && this._tab === 'cn') this._tab = hasUs ? 'us' : 'eu';

      this._hasData = true;
      this._render();
      return true;
    } catch (e) {
      if (!this._hasData) this.showError(e instanceof Error ? e.message : 'Failed to load', () => void this.fetchData());
      return false;
    }
  }

  private _render(afterUpdate?: () => void): void {
    const tabs = this._availableTabs();
    const labels: Record<Tab, string> = { us: 'US', eu: 'Euro Area', cn: 'China' };
    const tabBar = `<div class="panel-tabs macro-tiles-tabs" role="tablist" aria-label="Macro economy">
      ${tabs.map((tab) => `<button type="button" id="macro-tiles-tab-${tab}" role="tab" aria-selected="${this._tab === tab}" aria-controls="macro-tiles-tabpanel" tabindex="${this._tab === tab ? '0' : '-1'}" class="panel-tab${this._tab === tab ? ' active' : ''}" data-tab="${tab}">${labels[tab]}</button>`).join('')}
    </div>`;

    let body: string;
    if (this._tab === 'us') {
      body = `<div class="macro-summary-grid">${this._usTiles.map(tileHtml).join('')}</div>`;
    } else if (this._tab === 'eu') {
      body = this._buildEuBody();
    } else {
      body = this._buildChinaBody();
    }

    const labelledBy = `macro-tiles-tab-${this._tab}`;
    this.setSafeContent(
      unsafeRawHtml(`${tabBar}<div id="macro-tiles-tabpanel" class="macro-tiles-tabpanel" role="tabpanel" aria-labelledby="${labelledBy}">${body}</div>`, 'legacy Panel.setContent() migration'),
      afterUpdate,
    );
  }

  private _availableTabs(): Tab[] {
    return hasChinaMacroData(this._china) ? ['us', 'eu', 'cn'] : ['us', 'eu'];
  }

  private _buildChinaBody(): string {
    if (!hasChinaMacroData(this._china) || !this._china) {
      return '<div class="macro-summary-empty">China macro data unavailable</div>';
    }
    const quality = isChinaLaunchReady(this._china)
      ? ''
      : '<div class="macro-quality-note macro-quality-note--degraded" role="status">Official China macro pulse is degraded; stale or delayed observations remain visible below.</div>';
    const tiles = this._china.indicators.map(chinaTileHtml).join('');
    const today = new Date().toISOString().slice(0, 10);
    const events = this._china.releaseEvents
      .filter((event) => event.countryCode === 'CN' && event.releaseDate >= today)
      .sort((a, b) => a.releaseDate.localeCompare(b.releaseDate))
      .slice(0, 3);
    const calendar = events.length > 0
      ? `<section class="macro-release-calendar" aria-label="China release calendar">
          <div class="macro-release-calendar__heading">China release calendar</div>
          ${events.map((event) => `<div class="macro-release-calendar__event"><span>${escapeHtml(event.event)}</span><span>${escapeHtml(event.releaseDate)} · ${escapeHtml(event.status)}</span></div>`).join('')}
        </section>`
      : '<div class="macro-release-calendar__empty">China release calendar unavailable</div>';
    return `${quality}<div class="macro-summary-grid macro-summary-grid--china">${tiles}</div>${calendar}`;
  }

  private _buildEuBody(): string {
    if (!this._eurostat) {
      return '<div class="macro-summary-empty">Euro Area data unavailable</div>';
    }
    const cpiAvg = euAvg(this._eurostat, 'cpi');
    const unAvg = euAvg(this._eurostat, 'unemployment');
    const gdpAvg = euAvg(this._eurostat, 'gdpGrowth');
    const estr = lastTwo(this._estrObs);

    const avgLabel = (label: string, countries: string[]) =>
      countries.length ? `${label}, avg of ${countries.join(', ')}` : label;

    const euTiles: MacroTile[] = [
      { id: 'eu-cpi', label: avgLabel('Harmonised consumer price inflation (annual)', cpiAvg.countries), value: cpiAvg.value, prior: cpiAvg.prior, date: cpiAvg.date, lowerIsBetter: true, format: pctFmt, deltaUnit: 'pp' },
      { id: 'eu-un', label: avgLabel('Unemployment', unAvg.countries), value: unAvg.value, prior: unAvg.prior, date: unAvg.date, lowerIsBetter: true, format: pctFmt, deltaUnit: 'pp' },
      { id: 'eu-gdp', label: avgLabel('Economic growth (quarterly)', gdpAvg.countries), value: gdpAvg.value, prior: gdpAvg.prior, date: gdpAvg.date, lowerIsBetter: false, format: pctFmt, deltaUnit: 'pp' },
      { id: 'eu-estr', label: 'Euro short-term rate', ...estr, lowerIsBetter: false, neutral: true, format: pctFmt, deltaUnit: 'pp' },
    ];

    if (!euTiles.some(t => t.value !== null)) {
      return '<div class="macro-summary-empty">Euro Area data unavailable</div>';
    }

    return `<div class="macro-summary-grid">${euTiles.map(tileHtml).join('')}</div>
      <div class="economic-source macro-summary-source">Eurostat · ECB · Country averages are unweighted, not official euro area figures</div>`;
  }
}

import { Panel } from './Panel';
import {
  fetchChinaCorridorControlTowers,
  type ChinaCorridorCondition,
  type ChinaCorridorControlTower,
  type ChinaCorridorControlTowerResponse,
  type CorridorAvailability,
  type CorridorSourceSignal,
} from '@/services/supply-chain';
import {
  CHINA_CORRIDOR_SIGNAL_FAMILIES,
  COMTRADE_NATIONAL_FAMILIES,
  type ChinaCorridorSignalFamily,
  type ChinaLogisticsCorridorId,
} from '../../shared/china-logistics-corridors';
import { escapeHtml, sanitizeUrl, unsafeRawHtml } from '@/utils/sanitize';
import { CHINA_COMTRADE_NATIONAL_CAPTION } from '../../shared/china-factory-clusters';
import { getLocale } from '@/services/i18n';
import { closestEventTarget, getEventElement } from '@/utils/event-element';

const FAMILY_LABELS: Record<ChinaCorridorSignalFamily, string> = {
  port: 'Ports',
  aviation: 'Aviation',
  hazard: 'Hazards',
  power_energy: 'Power / energy',
  strategic_industry: 'Strategic industry',
  trade: 'Trade',
};

const AVAILABILITY_LABELS: Record<CorridorAvailability, string> = {
  available: 'Available',
  partial: 'Partial',
  stale: 'Stale',
  unavailable: 'Unavailable',
};
/** Availability as a badge tone (panel design language). */
const AVAILABILITY_TONES: Record<CorridorAvailability, string> = {
  available: 'positive',
  partial: 'caution',
  stale: 'caution',
  unavailable: 'neutral',
};
const statusBadge = (availability: CorridorAvailability): string =>
  `<span class="wm-badge wm-badge--${AVAILABILITY_TONES[availability]} china-corridor-status china-corridor-status--${availability}">${escapeHtml(AVAILABILITY_LABELS[availability])}</span>`;
type MetricField = { key: string; fallbackKey?: string; label: string; format: (value: number) => string };

const formatCount = (value: number): string => Math.round(value).toLocaleString(getLocale());
const formatSignedPercent = (value: number): string =>
  `${value > 0 ? '+' : ''}${value.toLocaleString(getLocale(), { maximumFractionDigits: 1 })}%`;
const formatTonnes = (value: number): string =>
  value >= 1_000_000
    ? `${(value / 1_000_000).toFixed(1)}M t`
    : value >= 1_000
      ? `${(value / 1_000).toFixed(0)}K t`
      : `${Math.round(value)} t`;

const SIGNAL_METRIC_FIELDS: Partial<Record<ChinaCorridorSignalFamily, readonly MetricField[]>> = {
  port: [
    { key: 'tankerCalls30d', label: 'Tanker calls (30d)', format: formatCount },
    { key: 'trendDelta', label: 'Change vs prior 30d', format: formatSignedPercent },
    { key: 'importTankerTonnes30d', fallbackKey: 'importTankerDwt30d', label: 'Import tanker cargo (30d)', format: formatTonnes },
    { key: 'exportTankerTonnes30d', fallbackKey: 'exportTankerDwt30d', label: 'Export tanker cargo (30d)', format: formatTonnes },
  ],
};

function metricsHtml(signal: CorridorSourceSignal): string {
  const items = (SIGNAL_METRIC_FIELDS[signal.family] ?? []).flatMap(({ key, fallbackKey, label, format }) => {
    const raw = signal.metrics[key] ?? (fallbackKey ? signal.metrics[fallbackKey] : undefined);
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return [];
    return [`<span><span class="china-corridor-source__metric-label">${escapeHtml(label)}</span> ${escapeHtml(format(raw))}</span>`];
  });
  return items.length > 0 ? `<div class="china-corridor-source__metrics">${items.join(' ')}</div>` : '';
}

const RENDERER_HINT =
  'The active map renderer centers this corridor but cannot draw its boundary or nodes. Use the WebGL 2D map on a supported device to view the overlay.';

function formatDate(
  value: string | null,
  precision: CorridorSourceSignal['observationTimePrecision'],
): string {
  if (!value || !Number.isFinite(Date.parse(value))) return 'Time unavailable';
  const date = new Date(value);
  if (precision === 'year') return String(date.getUTCFullYear());
  if (precision === 'month') {
    return date.toLocaleString(getLocale(), { year: 'numeric', month: 'short', timeZone: 'UTC' });
  }
  if (precision === 'day') {
    return date.toLocaleString(getLocale(), {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    });
  }
  return new Date(value).toLocaleString(getLocale(), {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
    timeZoneName: 'short',
  });
}

function signalHtml(signal: CorridorSourceSignal): string {
  const sourceUrl = signal.sourceUrl ? sanitizeUrl(signal.sourceUrl) : '';
  const publisher = sourceUrl
    ? `<a href="${escapeHtml(sourceUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(signal.publisher.name)}</a>`
    : escapeHtml(signal.publisher.name);
  return `
    <li class="china-corridor-source" data-source-availability="${signal.availability}">
      <div class="china-corridor-source__summary">${escapeHtml(signal.summary)}</div>
      ${metricsHtml(signal)}
      <div class="china-corridor-source__meta">
        <span>${publisher}</span>
        <span>source ${escapeHtml(signal.availability)}</span>
        <span>observed ${escapeHtml(formatDate(signal.observationTime, signal.observationTimePrecision))} (${escapeHtml(signal.observationTimePrecision)})</span>
        <span>released ${escapeHtml(formatDate(signal.releaseTime, signal.releaseTimePrecision))} (${escapeHtml(signal.releaseTimePrecision)})</span>
        <span>retrieved ${escapeHtml(formatDate(signal.retrievalTime, signal.retrievalTimePrecision))} (${escapeHtml(signal.retrievalTimePrecision)})</span>
        <span>transport ${escapeHtml(signal.transportFreshness)}</span>
        <span>content ${escapeHtml(signal.contentFreshness)}</span>
        <span>revision ${escapeHtml(signal.revision?.state ?? 'unknown')}</span>
      </div>
    </li>`;
}

function conditionHtml(condition: ChinaCorridorCondition): string {
  const sourceBody = condition.sourceSignals.length > 0
    ? `<ul class="china-corridor-sources">${condition.sourceSignals.map(signalHtml).join('')}</ul>`
    : `<p class="china-corridor-missing">${escapeHtml(condition.reason ?? 'No reviewed source signal is available.')}</p>`;
  return `
    <article class="china-corridor-condition" data-family="${condition.family}" data-availability="${condition.availability}">
      <header>
        <h4>${escapeHtml(FAMILY_LABELS[condition.family])}</h4>
        ${statusBadge(condition.availability)}
      </header>
      <div class="china-corridor-provider">Provider family: ${escapeHtml(condition.providerId)}</div>
      ${sourceBody}
    </article>`;
}

export class ChinaCorridorPanel extends Panel {
  private response: ChinaCorridorControlTowerResponse = { generatedAt: '', corridors: [] };
  private selectedId: ChinaLogisticsCorridorId | null = null;
  private readonly selectedFamilies = new Set<ChinaCorridorSignalFamily>(CHINA_CORRIDOR_SIGNAL_FAMILIES);
  private onCorridorSelect: ((corridor: ChinaCorridorControlTower) => boolean | void) | null = null;
  private showRendererHint = false;

  constructor() {
    super({
      id: 'china-corridors',
      title: 'China Logistics Corridors',
      infoTooltip: 'Transparent control towers for four reviewed China logistics corridors. Each condition retains its own source, time, availability, and freshness; no aggregate risk score is produced.',
    });
    this.content.addEventListener('click', (event) => this.handleClick(event));
    this.content.addEventListener('keydown', (event) => this.handleKeydown(event));
  }

  public setOnCorridorSelect(
    callback: (corridor: ChinaCorridorControlTower) => boolean | void,
  ): void {
    this.onCorridorSelect = callback;
  }

  public setRendererSupportsOverlay(supported: boolean): void {
    const showRendererHint = !supported;
    if (showRendererHint === this.showRendererHint) return;
    this.showRendererHint = showRendererHint;
    if (this.selectedId !== null) this.render();
  }

  public async fetchData(): Promise<boolean> {
    // Re-entered by the scroll-driven loadAllData pass and the 15-min
    // scheduler; the service has no client cache (cacheTtlMs: 0), so the
    // loading radar must not replace rendered corridors for the whole RPC
    // round-trip on every refresh.
    if (!this.hasData()) this.showLoading();
    const response = await fetchChinaCorridorControlTowers();
    if (response.corridors.length === 0) {
      // Fail-closed responses still carry all corridors marked unavailable and
      // render normally; an empty payload on a populated panel keeps the last
      // truthful render until the scheduler retries.
      if (!this.hasData()) {
        this.showError('China corridor data unavailable', () => void this.fetchData());
      }
      return false;
    }
    this.setData(response);
    return true;
  }

  public hasData(): boolean {
    return this.response.corridors.length > 0;
  }

  public setData(response: ChinaCorridorControlTowerResponse): void {
    this.response = response;
    this.selectedId ??= response.corridors[0]?.id ?? null;
    this.render();
  }

  /**
   * True when any selected family is backed by national Comtrade data. Gating
   * on 'trade' alone dropped the national-scope caption while the
   * strategic_industry family — also comtrade:reporter:156 — stayed rendered.
   */
  private hasComtradeBackedSelection(): boolean {
    return COMTRADE_NATIONAL_FAMILIES.some((family) => this.selectedFamilies.has(family));
  }

  private selectedCorridor(): ChinaCorridorControlTower | null {
    return this.response.corridors.find((corridor) => corridor.id === this.selectedId) ?? null;
  }

  private selectCorridor(id: string, focus = false): void {
    const corridor = this.response.corridors.find((item) => item.id === id);
    if (!corridor) return;
    this.selectedId = corridor.id;
    const rendererSupportsOverlay = this.onCorridorSelect?.(corridor);
    this.showRendererHint = rendererSupportsOverlay === false;
    this.render(() => {
      if (focus) {
        this.content.querySelector<HTMLElement>(`[role="tab"][data-corridor-id="${corridor.id}"]`)?.focus();
      }
    });
  }

  private handleClick(event: Event): void {
    const target = getEventElement(event.target);
    if (!target) return;
    const corridorButton = target.closest<HTMLElement>('[data-corridor-id]');
    if (corridorButton?.dataset.corridorId) {
      this.selectCorridor(corridorButton.dataset.corridorId);
      return;
    }
    const familyButton = target.closest<HTMLElement>('[data-family-filter]');
    const family = familyButton?.dataset.familyFilter as ChinaCorridorSignalFamily | undefined;
    if (!family || !CHINA_CORRIDOR_SIGNAL_FAMILIES.includes(family)) return;
    if (this.selectedFamilies.has(family)) this.selectedFamilies.delete(family);
    else this.selectedFamilies.add(family);
    this.render();
  }

  private handleKeydown(event: KeyboardEvent): void {
    const tab = closestEventTarget<HTMLElement>(event.target, '[role="tab"][data-corridor-id]');
    if (!tab || !['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
    const ids = this.response.corridors.map((corridor) => corridor.id);
    const current = ids.indexOf(tab.dataset.corridorId as ChinaLogisticsCorridorId);
    if (current < 0) return;
    event.preventDefault();
    let next: ChinaLogisticsCorridorId | undefined;
    if (event.key === 'Home') next = ids[0];
    else if (event.key === 'End') next = ids[ids.length - 1];
    else {
      const offset = event.key === 'ArrowRight' ? 1 : -1;
      next = ids[(current + offset + ids.length) % ids.length];
    }
    if (next) this.selectCorridor(next, true);
  }

  private render(afterUpdate?: () => void): void {
    const selected = this.selectedCorridor();
    if (!selected) return;
    const compare = this.response.corridors.map((corridor) => {
      const available = corridor.conditions.filter((condition) => condition.availability === 'available').length;
      return `<button id="china-corridor-tab-${corridor.id}" role="tab" data-corridor-id="${corridor.id}" aria-selected="${corridor.id === selected.id}" aria-controls="china-corridor-tabpanel" tabindex="${corridor.id === selected.id ? '0' : '-1'}">
        <strong>${escapeHtml(corridor.name)}</strong>
        <small>${available}/${corridor.conditions.length} families available · ${escapeHtml(AVAILABILITY_LABELS[corridor.availability])}</small>
      </button>`;
    }).join('');
    const filters = CHINA_CORRIDOR_SIGNAL_FAMILIES.map((family) =>
      `<button type="button" class="panel-filter china-corridor-filter${this.selectedFamilies.has(family) ? ' active' : ''}" data-family-filter="${family}" aria-pressed="${this.selectedFamilies.has(family)}">${escapeHtml(FAMILY_LABELS[family])}</button>`,
    ).join('');
    const conditions = selected.conditions
      .filter((condition) => this.selectedFamilies.has(condition.family))
      .map(conditionHtml)
      .join('');

    this.setSafeContent(unsafeRawHtml(`
      <div class="china-corridor-panel">
        <div class="china-corridor-compare" role="tablist" aria-label="Compare China logistics corridors">${compare}</div>
        <div class="panel-filters china-corridor-filters" role="group" aria-label="Signal-family filters">${filters}</div>
        <section id="china-corridor-tabpanel" role="tabpanel" aria-labelledby="china-corridor-tab-${selected.id}">
          <div class="china-corridor-detail__heading">
            <div>
              <h3>${escapeHtml(selected.name)}</h3>
              <p class="china-corridor-description">${escapeHtml(selected.description)}</p>
            </div>
            ${statusBadge(selected.availability)}
          </div>
          ${this.showRendererHint
            ? `<p class="china-corridor-renderer-hint" role="status">${escapeHtml(RENDERER_HINT)}</p>`
            : ''}
          ${this.hasComtradeBackedSelection()
            ? `<p class="china-corridor-comtrade-scope" data-comtrade-scope="national">${escapeHtml(CHINA_COMTRADE_NATIONAL_CAPTION)}</p>`
            : ''}
          <div class="china-corridor-conditions">${conditions || '<p class="china-corridor-missing">Select at least one signal family.</p>'}</div>
        </section>
      </div>
    `, 'China corridor values are escaped before rendering'), afterUpdate);
  }
}

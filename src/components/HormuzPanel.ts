import { Panel } from './Panel';
import { getLocale, t, I18N_RESOURCES_LOADED_EVENT } from '@/services/i18n';
import { escapeHtml, unsafeRawHtml } from '@/utils/sanitize';
import { fetchHormuzTracker } from '@/services/hormuz-tracker';
import type { HormuzTrackerData, HormuzChart, HormuzSeries, HormuzLiveMonitor } from '@/services/hormuz-tracker';
import { fetchChokepointDependencies } from '@/services/supply-chain';
import type { GetChokepointDependenciesResponse } from '@/services/supply-chain';
import { hasPremiumAccess } from '@/services/panel-gating';
import { getAuthState, subscribeAuthState } from '@/services/auth-state';
import { onEntitlementChange } from '@/services/entitlements';
import { semanticText } from '@/utils/theme-colors';
import { closestEventTarget } from '@/utils/event-element';

const CHART_COLORS = ['var(--semantic-high)', '#1abc9c', '#9b59b6', 'var(--semantic-normal)'];
const LIVE_CHART_COLORS = ['var(--semantic-high)', 'var(--semantic-info)', 'var(--semantic-normal)', '#9b59b6'];
const ZERO_COLOR = 'color-mix(in srgb, var(--semantic-critical) var(--tint-line), transparent)';

type HormuzTab = 'live' | 'wto';

function finiteNum(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function formatMbd(value: number): string {
  return finiteNum(value).toFixed(2);
}

function formatInt(value: unknown): string {
  return Math.max(0, Math.round(finiteNum(value))).toLocaleString(getLocale());
}

function completeDayCutoff(lastPoll: string | null): string | null {
  if (!lastPoll) return null;
  const ms = Date.parse(lastPoll);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const utcDayStart = Date.UTC(
    new Date(ms).getUTCFullYear(),
    new Date(ms).getUTCMonth(),
    new Date(ms).getUTCDate(),
  );
  return new Date(utcDayStart - 86_400_000).toISOString().slice(0, 10);
}

function zeroFillDailySeries(
  byDate: Map<string, number>,
  cutoffDay: string | null,
  maxDays = 30,
): HormuzSeries[] {
  const dates = [...byDate.keys()]
    .filter(d => !cutoffDay || d <= cutoffDay)
    .sort((a, b) => a.localeCompare(b));
  if (!dates.length) return [];
  const endDay = cutoffDay && cutoffDay >= dates[dates.length - 1]! ? cutoffDay : dates[dates.length - 1]!;
  const endMs = Date.parse(`${endDay}T00:00:00Z`);
  const firstMs = Date.parse(`${dates[0]!}T00:00:00Z`);
  if (!Number.isFinite(endMs) || !Number.isFinite(firstMs)) return [];
  const spanDays = Math.min(maxDays, Math.max(1, Math.round((endMs - firstMs) / 86_400_000) + 1));
  const out: HormuzSeries[] = [];
  for (let i = spanDays - 1; i >= 0; i--) {
    const day = new Date(endMs - i * 86_400_000).toISOString().slice(0, 10);
    out.push({ date: day, value: byDate.get(day) ?? 0 });
  }
  return out;
}

function formatDeltaPct(current: number, prewar: number): { text: string; cls: string } {
  if (!Number.isFinite(prewar) || prewar <= 0) return { text: '—', cls: 'hz-delta-flat' };
  const pct = Math.round(((current - prewar) / prewar) * 100);
  if (pct > 0) return { text: `+${pct}%`, cls: 'hz-delta-up' };
  if (pct < 0) return { text: `${pct}%`, cls: 'hz-delta-down' };
  return { text: '0%', cls: 'hz-delta-flat' };
}

function formatPollTime(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const mon = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${mon}-${day} ${hh}:${mm} UTC`;
}

/** The --semantic-* tone for a strait status. */
function statusTone(status: string): string {
  switch (status) {
    case 'closed':     return 'critical';
    case 'disrupted':  return 'high';
    case 'restricted': return 'elevated';
    default:           return 'normal';
  }
}

function barChart(series: HormuzSeries[], color: string, unit: string, width = 280, height = 52): string {
  if (!series.length) return `<div style="height:${height}px;display:flex;align-items:center;color:var(--text-dim);font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1))">${escapeHtml(t('components.hormuzTracker.noData'))}</div>`;

  const max = Math.max(...series.map(p => p.value), 1);
  const barW = Math.max(2, Math.floor((width - series.length) / series.length));

  let x = 0;
  const rects = series.map(p => {
    const h = Math.max(p.value > 0 ? 2 : 1, Math.round((p.value / max) * (height - 2)));
    const fill = p.value === 0 ? ZERO_COLOR : color;
    const rect = `<rect x="${x}" y="${height - h}" width="${barW}" height="${h}" style="fill:${fill}"/>`;
    x += barW + 1;
    return rect;
  });

  x = 0;
  const hits = series.map(p => {
    const hit = `<rect class="hbar" x="${x}" y="0" width="${barW}" height="${height}" fill="transparent" data-date="${escapeHtml(p.date)}" data-val="${p.value}" data-unit="${escapeHtml(unit)}" style="cursor:crosshair"/>`;
    x += barW + 1;
    return hit;
  });

  // Bars are laid out in a width-unit coordinate space and stretched to the
  // panel body, so the chart never runs past a narrow column or stops short
  // of a wide one. Height stays fixed.
  return `<svg class="hz-svg" viewBox="0 0 ${width} ${height}" width="100%" height="${height}" preserveAspectRatio="none" style="display:block;overflow:visible">${rects.join('')}${hits.join('')}</svg>`;
}

/**
 * A run of zeros drawn as bars is a flat dashed line, which reads as missing
 * data. When WTO recorded no shipments for the whole window, say so.
 */
function noShipmentsNote(series: HormuzSeries[], height = 52): string | null {
  if (!series.length || series.some(p => p.value !== 0)) return null;
  const from = series[0]!.date.slice(5);
  const to = series[series.length - 1]!.date.slice(5);
  return `<div class="hz-no-shipments" style="height:${height}px;display:flex;align-items:center;color:var(--text-dim);font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));border-bottom:1px dashed ${ZERO_COLOR}">${escapeHtml(t('components.hormuzTracker.noShipments', { from, to }))}</div>`;
}

/** Newest day across the WTO series: the date the charts are current to. */
function latestSeriesDate(charts: HormuzChart[]): string {
  let latest = '';
  for (const chart of charts) {
    const last = chart.series[chart.series.length - 1]?.date ?? '';
    if (last > latest) latest = last;
  }
  return latest;
}

function renderChart(chart: HormuzChart, idx: number, unitOverride?: string, palette = CHART_COLORS, decimals = 0): string {
  const color = palette[idx % palette.length] ?? 'var(--semantic-info)';
  const last = chart.series[chart.series.length - 1];
  const lastVal = last ? Number(last.value).toFixed(decimals) : t('components.hormuzTracker.notAvailable');
  const lastDate = last ? last.date.slice(5) : '';
  // Every WTO series is a volume index (Jan–Mar 2025 average = 100), not tonnage.
  const unit = unitOverride ?? t('components.hormuzTracker.units.index');

  return `
    <div class="hz-chart" style="margin-bottom:12px">
      <div style="display:flex;justify-content:space-between;align-items:baseline;gap:8px;margin-bottom:4px">
        <span style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);text-transform:uppercase;letter-spacing:var(--tracking-caps)">${escapeHtml(chart.title)}</span>
        <span style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-strong);color:${semanticText(color)};font-variant-numeric:tabular-nums">${escapeHtml(lastVal)} <span style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">${escapeHtml(unit)} · ${escapeHtml(lastDate)}</span></span>
      </div>
      <div style="position:relative">${noShipmentsNote(chart.series) ?? barChart(chart.series, color, unit)}</div>
    </div>`;
}

function buildLiveCharts(live: HormuzLiveMonitor): Array<{ chart: HormuzChart; unit: string; decimals: number }> {
  // Drop any in-progress UTC day so the latest bar and headline reflect complete UTC days
  // (today's rolling activity is already displayed in the 24h flow table above), and
  // zero-fill missing calendar dates so zero-export days render as zero bars instead of gaps.
  const cutoffDay = completeDayCutoff(live.lastPoll);
  const daily = live.daily ?? { crossings: [], oil: [], gas: [], dryCargo: [], fujairah: [], stsExports: [] };

  const totalByDate = new Map<string, number>();
  for (const r of daily.oil ?? []) totalByDate.set(r.date, (totalByDate.get(r.date) ?? 0) + finiteNum(r.totalBarrels) / 1_000_000);
  for (const r of daily.fujairah ?? []) totalByDate.set(r.date, (totalByDate.get(r.date) ?? 0) + finiteNum(r.barrels) / 1_000_000);
  for (const r of daily.stsExports ?? []) totalByDate.set(r.date, (totalByDate.get(r.date) ?? 0) + finiteNum(r.barrels) / 1_000_000);
  for (const [d, v] of totalByDate) totalByDate.set(d, Math.round(v * 100) / 100);
  const totalOilSeries = zeroFillDailySeries(totalByDate, cutoffDay);

  const fujByDate = new Map<string, number>();
  for (const r of daily.fujairah ?? []) {
    fujByDate.set(r.date, Math.round((finiteNum(r.barrels) / 1_000_000) * 100) / 100);
  }
  const fujairahSeries = zeroFillDailySeries(fujByDate, cutoffDay);

  const crossByDate = new Map<string, number>();
  for (const r of daily.crossings ?? []) {
    crossByDate.set(r.date, Math.max(0, Math.round(finiteNum(r.inbound) + finiteNum(r.outbound))));
  }
  const crossingsSeries = zeroFillDailySeries(crossByDate, cutoffDay);

  const dryByDate = new Map<string, number>();
  for (const r of daily.dryCargo ?? []) {
    dryByDate.set(r.date, Math.round(finiteNum(r.totalTons) / 100) / 10);
  }
  const dryCargoSeries = zeroFillDailySeries(dryByDate, cutoffDay);

  const list: Array<{ chart: HormuzChart; unit: string; decimals: number }> = [];
  if (totalOilSeries.length) {
    list.push({ chart: { label: 'live_total_oil', title: 'Measured Gulf Oil (Strait + Fujairah + STS)', series: totalOilSeries }, unit: 'mb/d', decimals: 2 });
  }
  if (fujairahSeries.length) {
    list.push({ chart: { label: 'live_fujairah', title: 'Fujairah Pipeline Bypass Loadings', series: fujairahSeries }, unit: 'mb/d', decimals: 2 });
  }
  if (crossingsSeries.length) {
    list.push({ chart: { label: 'live_crossings', title: 'Daily Strait Crossings (AIS + Dark-Gap)', series: crossingsSeries }, unit: 'ships', decimals: 0 });
  }
  if (dryCargoSeries.length) {
    list.push({ chart: { label: 'live_dry_cargo', title: 'Dry Cargo Transits (Both Ways)', series: dryCargoSeries }, unit: 'kt', decimals: 1 });
  }
  return list;
}

function renderLiveFlowTable(live: HormuzLiveMonitor): string {
  const f = live.flows;
  const s = live.summary;
  const rows: Array<{ label: string; d24: string; d7: string; delta: { text: string; cls: string }; bold?: boolean }> = [
    { label: 'Through Strait', d24: formatMbd(f.strait24hMbd), d7: formatMbd(f.strait7dAvgMbd), delta: formatDeltaPct(finiteNum(f.strait7dAvgMbd), finiteNum(f.prewarStraitMbd)) },
    { label: 'Fujairah Bypass', d24: formatMbd(f.fujairah24hMbd), d7: formatMbd(f.fujairah7dAvgMbd), delta: formatDeltaPct(finiteNum(f.fujairah7dAvgMbd), finiteNum(f.prewarFujairahMbd)) },
    { label: 'GoO STS Exports', d24: formatMbd(f.stsExports24hMbd), d7: formatMbd(f.stsExports7dAvgMbd), delta: { text: '—', cls: 'hz-delta-flat' } },
    { label: 'Total Measured', d24: formatMbd(f.totalMeasured24hMbd), d7: formatMbd(f.totalMeasured7dAvgMbd), delta: formatDeltaPct(finiteNum(f.totalMeasured7dAvgMbd), finiteNum(f.prewarTotalMbd)), bold: true },
  ];

  const rowHtml = rows.map(r => `
    <tr class="${r.bold ? 'hz-flow-total' : 'hz-flow-row'}">
      <td>${escapeHtml(r.label)}</td>
      <td class="hz-num">${escapeHtml(r.d24)}</td>
      <td class="hz-num">${escapeHtml(r.d7)}</td>
      <td class="hz-num ${r.delta.cls}">${escapeHtml(r.delta.text)}</td>
    </tr>`).join('');

  const sanctionedCount = Math.max(0, Math.round(finiteNum(live.sanctionedCrossings24h, 0)));
  const sanctionBadge = sanctionedCount > 0
    ? `<span class="hz-sanctioned-badge">${escapeHtml(`Sanctioned 24h: ${sanctionedCount}`)}</span>`
    : '';
  const totalCrossings = escapeHtml(formatInt(s.totalCrossings));
  const inbound = escapeHtml(formatInt(s.inbound));
  const outbound = escapeHtml(formatInt(s.outbound));
  const outboundIran = escapeHtml(formatInt(s.outboundIran));
  const outboundOman = escapeHtml(formatInt(s.outboundOman));
  const outboundDark = escapeHtml(formatInt(s.outboundUnidentified));
  const gas7d = escapeHtml(finiteNum(f.gas7dAvgKt).toFixed(1));
  const dry24h = escapeHtml(String(Math.round(finiteNum(f.dryCargo24hKt))));
  const pgShips = escapeHtml(formatInt(s.persianGulfShips));
  const gooShips = escapeHtml(formatInt(s.gulfOfOmanShips));
  const staleTag = live.stale
    ? '<span class="hz-sanctioned-badge">STALE (&gt;6h)</span>'
    : '';

  return `
    <div class="hz-live-summary">
      <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:5px">
        <span style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-strong);letter-spacing:var(--tracking-caps);text-transform:uppercase;color:var(--text)">Oil Leaving the Gulf (mb/d)</span>
        <span style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">AIS lower bound ${staleTag}</span>
      </div>
      <table class="wm-table">
        <thead>
          <tr>
            <th>Route</th>
            <th>24h</th>
            <th>7d avg</th>
            <th>vs pre-war</th>
          </tr>
        </thead>
        <tbody>${rowHtml}</tbody>
      </table>
      <div class="hz-live-kpis">
        <span><strong style="color:var(--text)">${totalCrossings}</strong> crossings (${inbound} in · ${outbound} out)</span>
        <span>·</span>
        <span>Lanes: Iran ${outboundIran} · Oman ${outboundOman} · Dark-gap ${outboundDark}</span>
        <span>·</span>
        <span>LNG/LPG 7d: <strong style="color:var(--text)">${gas7d} kt</strong></span>
        <span>·</span>
        <span>Dry 24h: <strong style="color:var(--text)">${dry24h} kt</strong></span>
        <span>·</span>
        <span>PG ${pgShips} · GoO ${gooShips}</span>
        ${sanctionBadge}
      </div>
    </div>`;
}

/**
 * The part of `el` that is on screen: its box cut by every scrolling or
 * clipping ancestor (the sidebar grid scrolls panels partly out of view) and
 * by the viewport.
 */
function visibleBounds(el: HTMLElement): { left: number; top: number; right: number; bottom: number } {
  const r = el.getBoundingClientRect();
  const box = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
  for (let node = el.parentElement; node && node !== document.body; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
    const clip = node.getBoundingClientRect();
    box.left = Math.max(box.left, clip.left);
    box.top = Math.max(box.top, clip.top);
    box.right = Math.min(box.right, clip.right);
    box.bottom = Math.min(box.bottom, clip.bottom);
  }
  box.left = Math.max(box.left, 0);
  box.top = Math.max(box.top, 0);
  box.right = Math.min(box.right, window.innerWidth);
  box.bottom = Math.min(box.bottom, window.innerHeight);
  return box;
}

export class HormuzPanel extends Panel {
  private data: HormuzTrackerData | null = null;
  // False while a fetch is loading or after it failed, when `data` is an old snapshot.
  private showingData = false;
  private activeTab: HormuzTab | null = null;
  private dependencies: GetChokepointDependenciesResponse | null = null;
  private dependencyState: 'loading' | 'loaded' | 'unavailable' | 'pro-locked' = 'loading';
  private tooltipBound = false;
  private fetchGeneration = 0;
  private dependencyGeneration = 0;
  private dependencyAbortController: AbortController | null = null;
  private dependencyAbortCleanup: (() => void) | null = null;
  private authUnsubscribe: (() => void) | null = null;
  private entitlementUnsubscribe: (() => void) | null = null;
  private lastHadPremium = false;

  constructor() {
    super({ id: 'hormuz-tracker', title: t('components.hormuzTracker.title'), showCount: false, infoTooltip: t('components.hormuzTracker.infoTooltip') });
    this.lastHadPremium = hasPremiumAccess(getAuthState());
    this.authUnsubscribe = subscribeAuthState(() => this.handlePremiumAccessChange());
    this.entitlementUnsubscribe = onEntitlementChange(() => this.handlePremiumAccessChange());
    window.addEventListener(I18N_RESOURCES_LOADED_EVENT, this.handleTranslationsLoaded);
  }

  // The date label, unit and index note are not in the first-paint shell, and the
  // raw-key healer cannot restore an interpolated date, so redraw with real copy.
  // Skip it while loading or after a failed refresh: a redraw would show the old
  // snapshot as current and drop the error's retry.
  private readonly handleTranslationsLoaded = (): void => {
    if (this.data && this.showingData) this.renderPanel();
  };

  public async fetchData(): Promise<boolean> {
    const generation = ++this.fetchGeneration;
    this.invalidateDependencyRequest();
    this.showingData = false;
    this.showLoading();
    // The Hormuz tape itself stays free; only the commodity-dependency fan-out
    // over it is Pro (#6449). Gate just that leg so a free viewer keeps the
    // tracker and sees an upgrade line where the dependencies would be.
    const isPro = hasPremiumAccess(getAuthState());
    this.dependencyState = isPro ? 'loading' : 'pro-locked';
    let dependencyRequest = isPro ? this.startDependencyRequest() : null;
    try {
      const data = await fetchHormuzTracker();
      if (generation !== this.fetchGeneration) return false;
      if (!data) {
        this.showError(t('components.hormuzTracker.errors.unavailable'), () => void this.fetchData());
        return false;
      }
      this.data = data;
      this.showingData = true;
      this.dependencies = null;
      const currentIsPro = hasPremiumAccess(getAuthState());
      if (currentIsPro) {
        this.dependencyState = 'loading';
        if (!dependencyRequest || dependencyRequest.generation !== this.dependencyGeneration) {
          dependencyRequest = this.startDependencyRequest();
        }
      } else {
        this.invalidateDependencyRequest();
        this.dependencyState = 'pro-locked';
      }
      this.renderPanel();
      this.bindTooltip();
      void dependencyRequest?.promise.then((dependencies) => {
        if (
          this.signal.aborted ||
          generation !== this.fetchGeneration ||
          dependencyRequest?.generation !== this.dependencyGeneration ||
          !hasPremiumAccess(getAuthState())
        ) return;
        this.dependencies = dependencies;
        this.dependencyState = dependencies?.upstreamUnavailable === false
          ? 'loaded'
          : 'unavailable';
        this.renderPanel();
      });
      return true;
    } catch (e) {
      if (generation !== this.fetchGeneration) return false;
      this.showError(e instanceof Error ? e.message : t('components.hormuzTracker.errors.failedToLoad'), () => void this.fetchData());
      return false;
    }
  }

  public override destroy(): void {
    window.removeEventListener(I18N_RESOURCES_LOADED_EVENT, this.handleTranslationsLoaded);
    this.authUnsubscribe?.();
    this.authUnsubscribe = null;
    this.entitlementUnsubscribe?.();
    this.entitlementUnsubscribe = null;
    this.invalidateDependencyRequest();
    super.destroy();
  }

  private handlePremiumAccessChange(): void {
    const hasPremium = hasPremiumAccess(getAuthState());
    if (hasPremium === this.lastHadPremium) return;
    this.lastHadPremium = hasPremium;

    if (hasPremium) {
      if (!this.data) return;
      this.dependencies = null;
      this.dependencyState = 'loading';
      this.renderPanel();
      const dependencyRequest = this.startDependencyRequest();
      void dependencyRequest.promise.then((dependencies) => {
        if (
          this.signal.aborted ||
          dependencyRequest.generation !== this.dependencyGeneration ||
          !hasPremiumAccess(getAuthState())
        ) return;
        this.dependencies = dependencies;
        this.dependencyState = dependencies?.upstreamUnavailable === false
          ? 'loaded'
          : 'unavailable';
        this.renderPanel();
      });
      return;
    }

    this.invalidateDependencyRequest();
    this.dependencies = null;
    this.dependencyState = 'pro-locked';
    if (this.data) this.renderPanel();
  }

  private invalidateDependencyRequest(): void {
    this.dependencyGeneration += 1;
    this.dependencyAbortController?.abort();
    this.dependencyAbortController = null;
    this.dependencyAbortCleanup?.();
    this.dependencyAbortCleanup = null;
  }

  private startDependencyRequest(): {
    generation: number;
    promise: Promise<GetChokepointDependenciesResponse | null>;
  } {
    this.invalidateDependencyRequest();
    const generation = ++this.dependencyGeneration;
    const controller = new AbortController();
    const abortWithPanel = () => controller.abort();
    if (this.signal.aborted) {
      controller.abort();
    } else {
      this.signal.addEventListener('abort', abortWithPanel, { once: true });
    }
    const cleanup = () => this.signal.removeEventListener('abort', abortWithPanel);
    this.dependencyAbortController = controller;
    this.dependencyAbortCleanup = cleanup;
    const promise = fetchChokepointDependencies('hormuz_strait', 25, { signal: controller.signal })
      .catch(() => null)
      .finally(() => {
        if (this.dependencyAbortController !== controller) return;
        this.dependencyAbortController = null;
        this.dependencyAbortCleanup = null;
        cleanup();
      });
    return { generation, promise };
  }

  private bindTooltip(): void {
    if (this.tooltipBound || !this.element) return;
    this.tooltipBound = true;

    this.element.addEventListener('click', (e: Event) => {
      const btn = closestEventTarget<HTMLButtonElement>(e.target, '[data-hz-tab]');
      const tab = btn?.dataset.hzTab;
      if ((tab === 'live' || tab === 'wto') && this.activeTab !== tab) {
        this.activeTab = tab;
        this.renderPanel(true, () => {
          this.element?.querySelector<HTMLButtonElement>(`[data-hz-tab="${tab}"]`)?.focus();
        });
      }
    });

    this.element.addEventListener('mousemove', (e: Event) => {
      const target = e.target as Element;
      if (!target.classList?.contains('hbar')) return;
      const date = (target.getAttribute('data-date') ?? '').slice(5);
      const val = target.getAttribute('data-val') ?? '';
      const unit = target.getAttribute('data-unit') ?? '';
      const tip = this.element?.querySelector<HTMLElement>('.hz-tip');
      if (!tip) return;
      const barRect = (target as SVGRectElement).getBoundingClientRect();
      tip.textContent = `${date}  ${val} ${unit}`;
      // The scrolling panel body's layout containment makes it the containing
      // block for this fixed tooltip, and its overflow clips it. Viewport
      // coordinates would land offset by the body's position, so measure
      // where (0, 0) lands and place from there, centred on the bar, inside
      // the visible body, and below the bar when there is no room above it.
      tip.style.transform = 'none';
      tip.style.left = '0px';
      tip.style.top = '0px';
      const origin = tip.getBoundingClientRect();
      const body = visibleBounds(tip.closest<HTMLElement>('.panel-content') ?? this.element as HTMLElement);
      const half = origin.width / 2;
      const centre = Math.min(Math.max(barRect.left + barRect.width / 2, body.left + half + 4), body.right - half - 4);
      const above = barRect.top - origin.height - 6;
      const top = above >= body.top + 4 ? above : Math.min(barRect.bottom + 6, body.bottom - origin.height - 4);
      tip.style.left = `${centre - half - origin.left}px`;
      tip.style.top = `${top - origin.top}px`;
      tip.style.opacity = '1';
    });

    this.element.addEventListener('mouseleave', () => {
      const tip = this.element?.querySelector<HTMLElement>('.hz-tip');
      if (tip) tip.style.opacity = '0';
    });
  }

  private renderPanel(immediate = false, afterUpdate?: () => void): void {
    if (!this.data) return;
    const d = this.data;
    const live = d.liveMonitor;
    const sTone = statusTone(d.status);
    const hasWtoCharts = d.charts.length > 0;
    const liveChartsList = live ? buildLiveCharts(live) : [];
    const hasLiveCharts = liveChartsList.length > 0;
    const defaultTab: HormuzTab = live && !live.stale && hasLiveCharts ? 'live' : (hasWtoCharts ? 'wto' : 'live');
    const selectedTab = this.activeTab ?? defaultTab;
    const effectiveTab: HormuzTab = hasLiveCharts
      ? (selectedTab === 'wto' && hasWtoCharts ? 'wto' : 'live')
      : (hasWtoCharts ? 'wto' : 'live');

    const unavailableHtml = `<div style="color:var(--text-dim);font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));padding:8px 0">${escapeHtml(t('components.hormuzTracker.chartUnavailable'))}</div>`;
    const wtoCharts = hasWtoCharts
      ? d.charts.map((c, i) => renderChart(c, i)).join('')
      : unavailableHtml;

    const liveCharts = hasLiveCharts
      ? liveChartsList.map((item, i) => renderChart(item.chart, i, item.unit, LIVE_CHART_COLORS, item.decimals)).join('')
      : unavailableHtml;

    // The charts refresh daily; WTO's written commentary does not. Lead with the
    // live AIS poll when present, then the newest daily data date.
    const pollLabel = live?.lastPoll
      ? `Live poll ${formatPollTime(live.lastPoll)}${live.stale ? ' (stale)' : ''}`
      : '';
    const dataDate = latestSeriesDate(d.charts);
    const dateLabels = [
      pollLabel,
      dataDate ? t('components.hormuzTracker.dataThrough', { date: dataDate }) : '',
      d.updatedDate ? t('components.hormuzTracker.analysisDate', { date: d.updatedDate }) : '',
    ].filter(Boolean).join(' · ');
    const dateStr = dateLabels ? `<span style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">${escapeHtml(dateLabels)}</span>` : '';

    const tabBar = hasLiveCharts && hasWtoCharts ? `
      <div class="hz-tabs">
        <button type="button" class="hz-tab" data-hz-tab="live" aria-pressed="${effectiveTab === 'live'}">Live Flows (30d)</button>
        <button type="button" class="hz-tab" data-hz-tab="wto" aria-pressed="${effectiveTab === 'wto'}">WTO Indexes</button>
      </div>` : '';

    const indexNote = effectiveTab === 'wto'
      ? `<div style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);margin-bottom:6px">${escapeHtml(t('components.hormuzTracker.indexNote'))}</div>`
      : '';

    const sources: Array<{ source: string; url: string }> = [];
    if (live?.attribution) sources.push(live.attribution);
    if (d.attribution && (!live?.attribution || d.attribution.url !== live.attribution.url)) {
      sources.push(d.attribution);
    }
    const attributionLinks = sources
      .map(s => `<a href="${escapeHtml(s.url)}" target="_blank" rel="noopener" style="color:var(--text-dim);text-decoration:underline">${escapeHtml(s.source)}</a>`)
      .join(' · ');

    const dependencies = this.renderDependencies();

    const html = `
      <div style="padding:12px 14px;position:relative">
        <style>
          .hz-live-summary { margin-bottom:10px; padding:8px 10px; background:color-mix(in srgb, var(--surface) 70%, transparent); border:1px solid var(--border-subtle); border-radius:var(--radius-sm); }
          .hz-flow-row { color:var(--text-dim); }
          .hz-flow-total { border-top:1px solid var(--border-subtle); font-weight:var(--fw-strong); color:var(--text); }
          .hz-num { font-variant-numeric:tabular-nums; }
          .hz-delta-up { color:${semanticText('var(--semantic-normal)')}; }
          .hz-delta-down { color:${semanticText('var(--semantic-critical)')}; }
          .hz-delta-flat { color:var(--text-dim); }
          .hz-live-kpis { display:flex; flex-wrap:wrap; gap:5px; margin-top:7px; padding-top:6px; border-top:1px solid var(--border-subtle); font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1)); color:var(--text-dim); font-variant-numeric:tabular-nums; }
          .hz-sanctioned-badge { color:${semanticText('var(--semantic-critical)')}; background:color-mix(in srgb, var(--semantic-critical) var(--tint), transparent); border:1px solid color-mix(in srgb, var(--semantic-critical) var(--tint-line), transparent); border-radius:var(--radius-sm); padding:1px 5px; }
          .hz-tabs { display:flex; gap:6px; margin-bottom:8px; }
          .hz-tab { cursor:pointer; border:1px solid var(--border-subtle); background:transparent; color:var(--text-dim); border-radius:var(--radius-sm); padding:2px 8px; font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1)); font-weight:var(--fw-strong); }
          .hz-tab[aria-pressed="true"] { border-color:color-mix(in srgb, var(--semantic-high) var(--tint-line), transparent); background:color-mix(in srgb, var(--semantic-high) var(--tint), transparent); color:var(--text); }
        </style>
        <div class="hz-tip" style="position:fixed;pointer-events:none;background:var(--surface);border:1px solid var(--overlay-heavy);border-radius:var(--radius-sm);padding:3px 8px;font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text);white-space:nowrap;z-index:9999;opacity:0;transition:opacity 0.08s;letter-spacing:0.02em"></div>
        <div style="display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:10px">
          <span class="wm-badge" style="color:var(--semantic-${sTone}-text, var(--semantic-${sTone}));background:color-mix(in srgb, var(--semantic-${sTone}) var(--tint), transparent);border-color:color-mix(in srgb, var(--semantic-${sTone}) var(--tint-line), transparent)">${escapeHtml(d.status.toUpperCase())}</span>
          ${dateStr}
        </div>
        ${live ? renderLiveFlowTable(live) : ''}
        ${tabBar}
        ${indexNote}
        <div>${effectiveTab === 'live' ? liveCharts : wtoCharts}</div>
        ${dependencies}
        <div style="margin-top:4px;font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">
          ${escapeHtml(t('components.hormuzTracker.sourcePrefix'))} ${attributionLinks}
        </div>
      </div>`;

    const focusedTabRaw = !immediate && !afterUpdate && document.activeElement instanceof HTMLElement
      && this.element?.contains(document.activeElement)
      ? document.activeElement.closest<HTMLButtonElement>('[data-hz-tab]')?.dataset.hzTab
      : undefined;
    const focusedTab: HormuzTab | undefined = focusedTabRaw === 'live' || focusedTabRaw === 'wto' ? focusedTabRaw : undefined;
    const commitCallback = afterUpdate ?? (focusedTab
      ? () => {
          this.element?.querySelector<HTMLButtonElement>(`[data-hz-tab="${focusedTab}"]`)?.focus();
        }
      : undefined);

    const safe = unsafeRawHtml(html, 'legacy Panel.setContent() migration');
    if (immediate) this.setSafeContentImmediate(safe, commitCallback);
    else this.setSafeContent(safe, commitCallback);
  }

  private renderDependencies(): string {
    const response = this.dependencies;
    if (this.dependencyState === 'loading') {
      return `<div class="hz-dependencies" data-state="loading"><div class="hz-dependencies-title">${escapeHtml(t('components.supplyVulnerability.hormuzTitle'))}</div><div class="hz-dependencies-empty">${escapeHtml(t('components.supplyVulnerability.loading'))}</div></div>`;
    }
    if (this.dependencyState === 'pro-locked' || !response || response.upstreamUnavailable || response.dependencies.length === 0) {
      const emptyMessage = this.dependencyState === 'pro-locked'
        ? t('components.supplyVulnerability.proLocked')
        : !response || response.upstreamUnavailable
          ? t('components.supplyVulnerability.unavailable')
          : t('components.supplyVulnerability.noCoverage');
      return `<div class="hz-dependencies" data-state="${this.dependencyState}"><div class="hz-dependencies-title">${escapeHtml(t('components.supplyVulnerability.hormuzTitle'))}</div><div class="hz-dependencies-empty">${escapeHtml(emptyMessage)}</div></div>`;
    }

    const countries = new Map<string, typeof response.dependencies[number]>();
    const commodities = new Map<string, typeof response.dependencies[number]>();
    for (const dependency of response.dependencies) {
      if (!countries.has(dependency.countryIso2)) countries.set(dependency.countryIso2, dependency);
      if (!commodities.has(dependency.commodityId)) commodities.set(dependency.commodityId, dependency);
    }
    const renderItems = (items: Array<typeof response.dependencies[number]>, mode: 'country' | 'commodity') => items
      .slice(0, 5)
      .map((dependency) => {
        const label = mode === 'country' ? dependency.countryName : dependency.commodity;
        const context = mode === 'country' ? dependency.commodity : dependency.countryName;
        const score = dependency.score == null
          ? t('components.supplyVulnerability.unknown')
          : dependency.score.toFixed(1);
        const state = dependency.state === 'ok'
          ? t('components.supplyVulnerability.stateOk')
          : dependency.state === 'stale_input'
            ? t('components.supplyVulnerability.stateStale')
            : t('components.supplyVulnerability.stateInsufficient');
        return `<li class="hz-dependency"><span class="hz-dependency-label">${escapeHtml(label)}</span><span class="hz-dependency-context">${escapeHtml(context)} · ${escapeHtml(state)} · ${escapeHtml(score)}</span></li>`;
      })
      .join('');

    return `<div class="hz-dependencies">
      <div class="hz-dependencies-title">${escapeHtml(t('components.supplyVulnerability.hormuzTitle'))}</div>
      <div class="hz-dependencies-grid">
        <div><strong class="hz-dependencies-heading">${escapeHtml(t('components.supplyVulnerability.dependentCountries'))}</strong><ul class="hz-dependencies-list">${renderItems([...countries.values()], 'country')}</ul></div>
        <div><strong class="hz-dependencies-heading">${escapeHtml(t('components.supplyVulnerability.dependentCommodities'))}</strong><ul class="hz-dependencies-list">${renderItems([...commodities.values()], 'commodity')}</ul></div>
      </div>
      <div class="hz-dependencies-method">${escapeHtml(t('components.supplyVulnerability.methodology'))}: ${escapeHtml(response.methodologyVersion)}</div>
    </div>`;
  }
}

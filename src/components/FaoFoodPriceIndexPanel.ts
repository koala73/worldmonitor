import { FoodPricesCard } from './FoodPricesCard';
import { setTrustedHtml, trustedHtml, h } from '@/utils/dom-utils';
import { Panel } from './Panel';
import { t } from '@/services/i18n';
import { escapeHtml } from '@/utils/sanitize';
import { axisTicks } from '@/utils/chart-axis-ticks';
import { ensureHydrated } from '@/services/bootstrap';
import { createLazyClient, getRpcBaseUrl, rpcFetch } from '@/services/rpc-client';

import type { GetFaoFoodPriceIndexResponse, FaoFoodPricePoint } from '@/generated/client/worldmonitor/economic/v1/service_client';
import { EconomicServiceClient } from '@/services/generated-rpc-clients';

const getEconomicClient = createLazyClient(() => new EconomicServiceClient(getRpcBaseUrl(), { fetch: rpcFetch }));

// The viewBox is about as wide as the panel draws it, so 10px labels render at 9px or more.
const SVG_W = 240;
const SVG_H = 70;
const ML = 36;
const MR = 12;
const MT = 8;
const MB = 20;
const CW = SVG_W - ML - MR;
const CH = SVG_H - MT - MB;

const SERIES: { key: keyof FaoFoodPricePoint; color: string; label: string }[] = [
  { key: 'ffpi',    color: '#f5a623', label: 'Food' },
  { key: 'cereals', color: '#7ed321', label: 'Cereals' },
  { key: 'meat',    color: '#e86c6c', label: 'Meat' },
  { key: 'dairy',   color: '#74c8e8', label: 'Dairy' },
  { key: 'oils',    color: '#b57ce8', label: 'Oils' },
  { key: 'sugar',   color: '#f0c36a', label: 'Sugar' },
];

function xPos(i: number, total: number): number {
  if (total <= 1) return ML + CW / 2;
  return ML + (i / (total - 1)) * CW;
}

function yPos(v: number, yMin: number, yMax: number): number {
  const range = yMax - yMin || 1;
  return MT + CH - ((v - yMin) / range) * CH;
}

function buildLine(points: FaoFoodPricePoint[], key: keyof FaoFoodPricePoint, yMin: number, yMax: number): string {
  const coords = points
    .map((p, i) => {
      const v = p[key] as number;
      if (!Number.isFinite(v) || v <= 0) return null;
      return `${xPos(i, points.length).toFixed(1)},${yPos(v, yMin, yMax).toFixed(1)}`;
    })
    .filter(Boolean)
    .join(' ');
  return coords;
}

function buildChart(points: FaoFoodPricePoint[]): string {
  if (!points.length) return '';

  // Collect all values to compute y range
  const vals: number[] = [];
  for (const p of points) {
    for (const s of SERIES) {
      const v = p[s.key] as number;
      if (Number.isFinite(v) && v > 0) vals.push(v);
    }
  }
  const yMin = Math.floor(Math.min(...vals) * 0.96);
  const yMax = Math.ceil(Math.max(...vals) * 1.02);

  // Y-axis labels (4 ticks: bottom, 1/3, 2/3, top)
  const yAxis = [0, 1, 2, 3].map(i => {
    const v = yMin + ((yMax - yMin) / 3) * i;
    const y = yPos(v, yMin, yMax);
    return `
      <line x1="${ML}" y1="${y.toFixed(1)}" x2="${SVG_W - MR}" y2="${y.toFixed(1)}" style="stroke:var(--overlay-light)" stroke-width="1"/>
      <text x="${(ML - 3).toFixed(0)}" y="${y.toFixed(1)}" text-anchor="end" style="fill:var(--text-muted);font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1))" dominant-baseline="middle">${v.toFixed(0)}</text>`;
  }).join('');

  // Four dates fit at 10px. The end labels anchor inward so they don't clip.
  const last = points.length - 1;
  const ticks = axisTicks(points.length, 4);
  const xAxis = points.map((p, i) => {
    if (!ticks.has(i)) return '';
    const x = xPos(i, points.length);
    const label = p.date;
    return `<text x="${x.toFixed(1)}" y="${SVG_H - MB + 12}" text-anchor="${i === 0 ? 'start' : i === last ? 'end' : 'middle'}" style="fill:var(--text-muted);font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1))">${escapeHtml(label)}</text>`;
  }).join('');

  // Series lines
  const lines = SERIES.map(s => {
    const coords = buildLine(points, s.key, yMin, yMax);
    if (!coords) return '';
    return `<polyline points="${coords}" fill="none" style="stroke:${s.color}" stroke-width="${s.key === 'ffpi' ? 2 : 1.2}" opacity="${s.key === 'ffpi' ? 1 : 0.7}"/>`;
  }).join('');

  return `<svg viewBox="0 0 ${SVG_W} ${SVG_H}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="FAO food price index history by commodity group" style="width:100%;height:auto;display:block">${yAxis}${xAxis}${lines}</svg>`;
}

function buildLegend(): string {
  return SERIES.map(s =>
    `<span class="fao-legend-item"><span class="fao-legend-dot" style="background:${s.color}"></span>${escapeHtml(t(`components.faoFoodPriceIndex.${s.key}`))}</span>`
  ).join('');
}

export class FaoFoodPriceIndexPanel extends Panel {
  private readonly monthly = h('div', { className: 'fao-monthly-context' });
  private readonly local = h('div');
  private readonly foodPrices: FoodPricesCard;
  constructor() {
    super({ id: 'fao-food-price-index', title: t('panels.faoFoodPriceIndex'), infoTooltip: t('components.faoFoodPriceIndex.infoTooltip') });
    this.foodPrices = new FoodPricesCard(this.local);
    this.setContentNodes(this.local, this.monthly);
  }

  public async fetchData(): Promise<void> {
    await Promise.all([this.fetchMonthly(), this.fetchLocal()]);
  }

  private async fetchLocal(): Promise<void> {
    try {
      const data = await getEconomicClient().getFoodPrices({});
      if (this.element.isConnected) {
        const sources = data.sources ?? [];
        if (data.unavailable || sources.length === 0) this.foodPrices.showError(() => void this.fetchLocal());
        else this.foodPrices.update(sources);
      }
    } catch {
      if (this.element.isConnected) this.foodPrices.showError(() => void this.fetchLocal());
    }
  }

  private async fetchMonthly(): Promise<void> {
    try {
      const hydrated = (await ensureHydrated('faoFoodPriceIndex')) as GetFaoFoodPriceIndexResponse | undefined;
      if (hydrated?.points?.length) {
        if (!this.element?.isConnected) return;
        this.renderChart(hydrated);
        void getEconomicClient().getFaoFoodPriceIndex({}).then(data => {
          if (!this.element?.isConnected || !data.points?.length) return;
          this.renderChart(data);
        }).catch(() => {});
        return;
      }
      const data = await getEconomicClient().getFaoFoodPriceIndex({});
      if (!this.element?.isConnected) return;
      this.renderChart(data);
    } catch (err) {
      if (this.isAbortError(err)) return;
      if (!this.element?.isConnected) return;
      this.showMonthlyError();
    }
  }

  private showMonthlyError(): void {
    this.monthly.replaceChildren(h('p', {}, t('common.failedMarketData')),
      h('button', { type: 'button', onclick: () => void this.fetchMonthly() }, t('common.retry')));
  }

  private renderChart(data: GetFaoFoodPriceIndexResponse): void {
    if (!data.points?.length) {
      this.showMonthlyError();
      return;
    }

    const momSign = data.momPct >= 0 ? '+' : '';
    const yoySign = data.yoyPct >= 0 ? '+' : '';
    const momCls = data.momPct >= 0 ? 'fao-up' : 'fao-down';
    const yoyCls = data.yoyPct >= 0 ? 'fao-up' : 'fao-down';
    const latest = data.points[data.points.length - 1];

    const headline = `
      <div class="fao-headline">
        <div class="fao-headline-primary">
          <span class="fao-index-value">${data.currentFfpi.toFixed(1)}</span>
          <span class="fao-index-label">${escapeHtml(t('components.faoFoodPriceIndex.indexLabel'))}</span>
        </div>
        <div class="fao-headline-changes">
          <span class="fao-change ${momCls}">${momSign}${data.momPct.toFixed(1)}% ${escapeHtml(t('components.faoFoodPriceIndex.mom'))}</span>
          <span class="fao-change ${yoyCls}">${yoySign}${data.yoyPct.toFixed(1)}% ${escapeHtml(t('components.faoFoodPriceIndex.yoy'))}</span>
        </div>
        <div class="fao-as-of">${escapeHtml(t('components.faoFoodPriceIndex.asOf'))} ${escapeHtml(latest?.date ?? '')}</div>
      </div>`;

    const chart = buildChart(data.points);
    const legend = `<div class="fao-legend">${buildLegend()}</div>`;
    const base = `<div class="fao-base-note">${escapeHtml(t('components.faoFoodPriceIndex.baseNote'))}</div>`;

    setTrustedHtml(this.monthly, trustedHtml(`<h3>${escapeHtml(t('components.foodPrices.global'))}</h3><div class="fao-food-price-index-panel">${headline}${chart}${legend}${base}</div>`, 'Escaped FAO chart labels and numeric values'));
  }
}

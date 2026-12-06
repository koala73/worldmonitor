import { Panel } from './Panel';
import { t } from '@/services/i18n';
import { setTrustedHtml, trustedHtml } from '@/utils/dom-utils';
import { escapeHtml, unsafeRawHtml } from '@/utils/sanitize';
import { ensureHydrated } from '@/services/bootstrap';
import { toApiUrl } from '@/services/runtime';
import { combineAbortSignals, createTimeoutSignal } from '@/services/timeout-signal';
import { semanticText } from '@/utils/theme-colors';

const SPARK_MIN_WIDTH = 280;
const SPARK_DEFAULT_WIDTH = 320;
const SPARK_HEIGHT = 60;
const SPARK_PAD = 4;
const CONTENT_HORIZONTAL_PADDING = 16;

interface WeekData {
  date: string;
  bullish: number;
  bearish: number;
  neutral: number;
  spread: number;
}

interface AAIIData {
  seededAt: string;
  fallback?: boolean;
  source: string;
  latest: WeekData;
  previous: WeekData | null;
  avg8w: { bullish: number; bearish: number; neutral: number; spread: number } | null;
  historicalAvg: { bullish: number; bearish: number; neutral: number };
  extremes: { spreadBelow20: number; bullishAbove50: number; bearishAbove50: number };
  weeks: WeekData[];
}

function spreadColor(spread: number): string {
  if (spread <= -20) return 'var(--semantic-critical)';
  if (spread <= -10) return 'var(--semantic-high)';
  if (spread < 0) return 'var(--semantic-elevated)';
  if (spread < 10) return 'var(--text-dim)';
  if (spread < 20) return 'var(--semantic-normal)';
  return 'var(--semantic-positive)';
}


function sentimentLabel(spread: number): string {
  if (spread <= -20) return 'Extreme Bearish';
  if (spread <= -10) return 'Bearish';
  if (spread < 0) return 'Mildly Bearish';
  if (spread < 10) return 'Neutral';
  if (spread < 20) return 'Bullish';
  return 'Extreme Bullish';
}

function renderBar(pct: number, color: string, label: string, value: string): string {
  return `<div style="margin:4px 0">
    <div style="display:flex;justify-content:space-between;font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);margin-bottom:2px">
      <span>${escapeHtml(label)}</span>
      <span style="color:${semanticText(color)};font-weight:var(--fw-strong)">${escapeHtml(value)}</span>
    </div>
    <div style="height:6px;background:var(--overlay-medium);border-radius:0">
      <div style="width:${Math.min(pct, 100)}%;height:100%;background:${color};border-radius:0;transition:width 0.3s"></div>
    </div>
  </div>`;
}

function renderSpreadBar(spread: number): string {
  const color = spreadColor(spread);
  const clamped = Math.max(-60, Math.min(60, spread));
  const center = 50;
  const barWidth = Math.abs(clamped) / 60 * 50;
  const leftPct = clamped >= 0 ? center : center - barWidth;

  return `<div style="margin:8px 0">
    <div style="display:flex;justify-content:space-between;font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);margin-bottom:3px">
      <span>Bull-Bear Spread</span>
      <span style="color:${semanticText(color)};font-weight:var(--fw-numeral)">${clamped >= 0 ? '+' : ''}${spread.toFixed(1)}%</span>
    </div>
    <div style="position:relative;height:10px;background:var(--overlay-light);border-radius:0">
      <div style="position:absolute;top:0;bottom:0;left:50%;width:1px;background:var(--overlay-heavy)"></div>
      <div style="position:absolute;top:0;bottom:0;left:${leftPct.toFixed(1)}%;width:${barWidth.toFixed(1)}%;background:${color};border-radius:0;transition:all 0.3s"></div>
    </div>
    <div style="display:flex;justify-content:space-between;font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);margin-top:2px">
      <span>Bearish</span>
      <span>Bullish</span>
    </div>
  </div>`;
}

function renderSparkChartSvg(weeks: WeekData[], drawnWidth = SPARK_DEFAULT_WIDTH): string {
  if (weeks.length < 2) return '';
  const data = [...weeks].reverse();
  const W = Math.max(SPARK_MIN_WIDTH, Math.round(drawnWidth || SPARK_DEFAULT_WIDTH));
  const H = SPARK_HEIGHT;
  const PAD = SPARK_PAD;
  const spreads = data.map(w => w.spread);
  const maxAbs = Math.max(Math.abs(Math.min(...spreads)), Math.abs(Math.max(...spreads)), 20);
  const stepX = (W - PAD * 2) / (data.length - 1);
  const barW = Math.min(5, Math.max(2, stepX * 0.45));
  const midY = H / 2;
  const scaleY = (midY - PAD) / maxAbs;

  const points = data.map((w, i) => {
    const x = (PAD + i * stepX).toFixed(1);
    const y = (midY - w.spread * scaleY).toFixed(1);
    return `${x},${y}`;
  });
  const polyline = points.join(' ');

  const bars = data.map((w, i) => {
    const x = PAD + i * stepX - barW / 2;
    const barH = Math.abs(w.spread) * scaleY;
    const y = w.spread >= 0 ? midY - barH : midY;
    const fill = w.spread >= 0 ? 'color-mix(in srgb, var(--semantic-positive) var(--tint), transparent)' : 'color-mix(in srgb, var(--semantic-critical) var(--tint), transparent)';
    return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" style="fill:${fill}"/>`;
  }).join('');

  const zeroLine = `<line x1="${PAD}" y1="${midY}" x2="${W - PAD}" y2="${midY}" style="stroke:var(--overlay-heavy)" stroke-width="0.5" stroke-dasharray="3,3"/>`;
  const contrarian = midY + 20 * scaleY;
  const contrarianLine = `<line x1="${PAD}" y1="${contrarian.toFixed(1)}" x2="${W - PAD}" y2="${contrarian.toFixed(1)}" style="stroke:color-mix(in srgb, var(--semantic-critical) var(--tint-line), transparent)" stroke-width="0.5" stroke-dasharray="2,4"/>`;
  const contrarianLabel = `<text x="${W - PAD}" y="${(contrarian - 2).toFixed(1)}" text-anchor="end" style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));fill:color-mix(in srgb, var(--semantic-critical) var(--tint-line), transparent)" font-family="system-ui,sans-serif">-20 buy signal</text>`;

  return `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="AAII 52-week bull-bear spread history" style="display:block">
      ${bars}
      ${zeroLine}
      ${contrarianLine}
      ${contrarianLabel}
      <polyline points="${polyline}" fill="none" style="stroke:var(--text-dim)" stroke-width="1.2" stroke-linejoin="round"/>
    </svg>`;
}

function renderSparkChart(weeks: WeekData[], drawnWidth = SPARK_DEFAULT_WIDTH): string {
  if (weeks.length < 2) return '';
  return `<div style="margin:8px 0">
    <div style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);text-transform:uppercase;letter-spacing:var(--tracking-caps);margin-bottom:4px">52-Week Spread History</div>
    <div class="aaii-spark-host">${renderSparkChartSvg(weeks, drawnWidth)}</div>
  </div>`;
}

export class AAIISentimentPanel extends Panel {
  private data: AAIIData | null = null;
  private lastSparkWidth = 0;
  private chartResize: ResizeObserver | null = null;

  constructor() {
    super({
      id: 'aaii-sentiment',
      title: 'AAII Investor Sentiment',
      showCount: false,
      infoTooltip: 'Weekly AAII survey: individual investors report 6-month market outlook as bullish, neutral, or bearish. Spread below -20 is a historical contrarian buy signal.',
    });
    if (typeof ResizeObserver !== 'undefined') {
      this.chartResize = new ResizeObserver(() => this.refitChart());
      this.chartResize.observe(this.content);
    }
  }

  public override destroy(): void {
    this.chartResize?.disconnect();
    this.chartResize = null;
    super.destroy();
  }

  private measureSparkWidth(): number {
    const host = this.content.querySelector<HTMLElement>('.aaii-spark-host');
    if (host && host.clientWidth > 0) return Math.max(SPARK_MIN_WIDTH, Math.round(host.clientWidth));
    const contentWidth = this.content.clientWidth - CONTENT_HORIZONTAL_PADDING;
    if (contentWidth > 0) return Math.max(SPARK_MIN_WIDTH, Math.round(contentWidth));
    return SPARK_DEFAULT_WIDTH;
  }

  private refitChart(): void {
    const weeks = this.data?.weeks;
    if (!weeks || weeks.length < 2) return;
    const host = this.content.querySelector<HTMLElement>('.aaii-spark-host');
    if (!host || host.clientWidth <= 0) return;
    const nextWidth = Math.max(SPARK_MIN_WIDTH, Math.round(host.clientWidth));
    if (Math.abs(nextWidth - this.lastSparkWidth) < 2) return;
    this.lastSparkWidth = nextWidth;
    setTrustedHtml(
      host,
      trustedHtml(renderSparkChartSvg(weeks, nextWidth), 'AAII spread sparkline SVG (escaped static labels)'),
    );
  }

  public async fetchData(): Promise<boolean> {
    // aaiiSentiment is an on-demand key: every call, the hourly refresh
    // included, reads the per-key public bootstrap URL.
    const signal = this.signal;
    const hydrated = (await ensureHydrated('aaiiSentiment', signal)) as AAIIData | undefined;
    if (signal?.aborted || !this.element?.isConnected) return false;
    if (hydrated?.latest) {
      this.data = hydrated;
      this.renderPanel();
      return true;
    }
    // Retry once against the bootstrap API directly before giving up.
    try {
      const requestSignal = signal
        ? combineAbortSignals([signal, createTimeoutSignal(5_000)])
        : createTimeoutSignal(5_000);
      const resp = await fetch(toApiUrl('/api/bootstrap?keys=aaiiSentiment'), {
        signal: requestSignal,
      });
      if (signal?.aborted || !this.element?.isConnected) return false;
      if (resp.ok) {
        const { data } = (await resp.json()) as { data: { aaiiSentiment?: AAIIData } };
        if (signal?.aborted || !this.element?.isConnected) return false;
        if (data.aaiiSentiment?.latest) {
          this.data = data.aaiiSentiment;
          this.renderPanel();
          return true;
        }
      }
    } catch { /* fallback below */ }
    if (signal?.aborted || !this.element?.isConnected) return false;
    // Retry after ~5 minutes so the panel recovers on its own if the seed
    // arrives late (AAII cadence is weekly but the cron can be delayed).
    this.showError('AAII sentiment data unavailable', () => { void this.fetchData(); }, 300);
    return false;
  }

  private renderPanel(): void {
    if (!this.data?.latest) {
      this.showError(t('common.noDataShort'), () => void this.fetchData());
      return;
    }

    const d = this.data;
    const { latest, previous, avg8w, historicalAvg, extremes, weeks } = d;
    const color = spreadColor(latest.spread);
    const label = sentimentLabel(latest.spread);

    const prevSpread = previous?.spread;
    const spreadDelta = prevSpread != null ? latest.spread - prevSpread : null;
    const deltaStr = spreadDelta != null
      ? `<span style="color:${semanticText(spreadDelta >= 0 ? 'var(--semantic-positive)' : 'var(--semantic-critical)')};font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));margin-left:4px">${spreadDelta >= 0 ? '+' : ''}${spreadDelta.toFixed(1)} vs prev</span>`
      : '';

    const contrarianSignal = latest.spread <= -20
      ? `<div style="display:flex;align-items:center;gap:6px;padding:6px 8px;margin:8px 0;border-radius:var(--radius-sm);border:1px solid var(--semantic-positive);background:color-mix(in srgb, var(--semantic-positive) var(--tint-weak), transparent);font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--semantic-positive-text, var(--semantic-positive))">
          &#9432; Contrarian buy signal active: spread at ${latest.spread.toFixed(1)}% (threshold: -20%)
        </div>`
      : latest.bearish >= 50
        ? `<div style="display:flex;align-items:center;gap:6px;padding:6px 8px;margin:8px 0;border-radius:var(--radius-sm);border:1px solid var(--semantic-high);background:color-mix(in srgb, var(--semantic-high) var(--tint-weak), transparent);font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--semantic-high-text, var(--semantic-high))">
            &#9888; Extreme bearish reading: ${latest.bearish.toFixed(1)}% bearish (avg: ${historicalAvg.bearish}%)
          </div>`
        : '';

    const avgSection = avg8w ? `
      <div style="margin-top:8px;padding-top:8px;border-top:1px solid var(--overlay-light)">
        <div style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);text-transform:uppercase;letter-spacing:var(--tracking-caps);margin-bottom:4px">8-Week Moving Average</div>
        <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:4px;text-align:center">
          <div><div style="font-size:calc(var(--fs-lg) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-strong);color:var(--semantic-positive-text, var(--semantic-positive))">${avg8w.bullish}%</div><div style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">Bull</div></div>
          <div><div style="font-size:calc(var(--fs-lg) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-strong);color:var(--text-dim)">${avg8w.neutral}%</div><div style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">Neutral</div></div>
          <div><div style="font-size:calc(var(--fs-lg) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-strong);color:var(--semantic-critical-text, var(--semantic-critical))">${avg8w.bearish}%</div><div style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">Bear</div></div>
        </div>
      </div>` : '';

    const extremeSection = (extremes.spreadBelow20 > 0 || extremes.bearishAbove50 > 0)
      ? `<div style="margin-top:6px;font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">
          52w extremes: ${extremes.spreadBelow20} contrarian signals, ${extremes.bearishAbove50} extreme bear, ${extremes.bullishAbove50} extreme bull
        </div>` : '';

    const fallbackBadge = d.fallback
      ? '<span style="display:inline-block;padding:1px 5px;border-radius:var(--radius-sm);background:color-mix(in srgb, var(--semantic-high) var(--tint), transparent);color:var(--semantic-high-text, var(--semantic-high));font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));margin-left:4px">(fallback data)</span>'
      : '';
    const dateStr = latest.date ? `<div style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);text-align:right;margin-top:4px">Survey: ${escapeHtml(latest.date)}${fallbackBadge}</div>` : '';

    const sparkWidth = this.measureSparkWidth();
    this.lastSparkWidth = weeks.length >= 2 ? sparkWidth : 0;

    const html = `
      <div style="padding:12px 0">
        <div style="text-align:center;margin-bottom:8px">
          <div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-strong);color:${semanticText(color)};letter-spacing:var(--tracking-caps);text-transform:uppercase">${escapeHtml(label)}</div>
          ${deltaStr ? `<div style="margin-top:2px">${deltaStr}</div>` : ''}
        </div>

        ${contrarianSignal}

        <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:6px;text-align:center;padding:8px;background:var(--overlay-subtle);border-radius:var(--radius-sm);margin-bottom:8px">
          <div>
            <div style="font-size:calc(var(--fs-2xl) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-numeral);color:var(--semantic-positive-text, var(--semantic-positive))">${latest.bullish.toFixed(1)}%</div>
            <div style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">Bullish</div>
            <div style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">avg ${historicalAvg.bullish}%</div>
          </div>
          <div>
            <div style="font-size:calc(var(--fs-2xl) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-numeral);color:var(--text-dim)">${latest.neutral.toFixed(1)}%</div>
            <div style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">Neutral</div>
            <div style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">avg ${historicalAvg.neutral}%</div>
          </div>
          <div>
            <div style="font-size:calc(var(--fs-2xl) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-numeral);color:var(--semantic-critical-text, var(--semantic-critical))">${latest.bearish.toFixed(1)}%</div>
            <div style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">Bearish</div>
            <div style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">avg ${historicalAvg.bearish}%</div>
          </div>
        </div>

        ${renderBar(latest.bullish, 'var(--semantic-positive)', 'Bullish', `${latest.bullish.toFixed(1)}%`)}
        ${renderBar(latest.neutral, 'var(--text-dim)', 'Neutral', `${latest.neutral.toFixed(1)}%`)}
        ${renderBar(latest.bearish, 'var(--semantic-critical)', 'Bearish', `${latest.bearish.toFixed(1)}%`)}

        ${renderSpreadBar(latest.spread)}

        ${renderSparkChart(weeks, sparkWidth)}

        ${avgSection}
        ${extremeSection}
        ${dateStr}
      </div>`;

    this.setSafeContent(unsafeRawHtml(html, 'legacy Panel.setContent() migration'), () => {
      // Restore the width baked into this committed HTML before refitting to the live host.
      this.lastSparkWidth = weeks.length >= 2 ? sparkWidth : 0;
      this.refitChart();
    });
  }
}

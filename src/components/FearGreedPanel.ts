import { Panel } from './Panel';
import { createLazyClient, getRpcBaseUrl, rpcFetch } from '@/services/rpc-client';
import { MarketServiceClient } from '@/services/generated-rpc-clients';
import { t } from '@/services/i18n';
import { escapeHtml, unsafeRawHtml } from '@/utils/sanitize';
import { getHydratedData } from '@/services/bootstrap';

const getMarketClient = createLazyClient(() => new MarketServiceClient(getRpcBaseUrl(), { fetch: rpcFetch }));

interface FearGreedData {
  compositeScore: number;
  compositeLabel: string;
  previousScore: number;
  seededAt: string;
  sentiment?: CategoryData;
  volatility?: CategoryData;
  positioning?: CategoryData;
  trend?: CategoryData;
  breadth?: CategoryData;
  momentum?: CategoryData;
  liquidity?: CategoryData;
  credit?: CategoryData;
  macro?: CategoryData;
  crossAsset?: CategoryData;
  vix: number;
  hySpread: number;
  yield10y: number;
  putCallRatio: number;
  pctAbove200d: number;
  cnnFearGreed: number;
  cnnLabel: string;
  aaiiBull: number;
  aaiiBear: number;
  fedRate: string;
  unavailable?: boolean;
}

interface CategoryData {
  score: number;
  weight: number;
  contribution: number;
  degraded?: boolean;
  inputsJson?: string;
}

function scoreColor(score: number): string {
  if (score <= 20) return 'var(--semantic-critical)';
  if (score <= 40) return 'var(--semantic-high)';
  if (score <= 60) return 'var(--semantic-elevated)';
  if (score <= 80) return 'var(--semantic-normal)';
  return 'var(--semantic-positive)';
}

// Text takes the light-theme `-text` variant; in dark it falls back to the fill token.
const TEXT_TONE: Record<string, string> = {
  'var(--semantic-critical)': 'var(--semantic-critical-text, var(--semantic-critical))',
  'var(--semantic-high)': 'var(--semantic-high-text, var(--semantic-high))',
  'var(--semantic-elevated)': 'var(--semantic-elevated-text, var(--semantic-elevated))',
  'var(--semantic-normal)': 'var(--semantic-positive-text, var(--semantic-normal))',
  'var(--semantic-positive)': 'var(--semantic-positive-text, var(--semantic-positive))',
};

function textTone(color: string): string {
  return TEXT_TONE[color] ?? color;
}

function fmt(v: number | null | undefined, digits = 2): string {
  if (v == null) return 'N/A';
  return v.toFixed(digits);
}

function getRegimeState(score: number): { state: string; stance: string; color: string } {
  if (score <= 20) return { state: 'Crisis / Risk-Off',    stance: 'CASH',        color: 'var(--semantic-critical)' };
  if (score <= 35) return { state: 'Stressed / Defensive', stance: 'DEFENSIVE',   color: 'var(--semantic-high)' };
  if (score <= 50) return { state: 'Fragile / Hedged',     stance: 'HEDGED',      color: 'var(--semantic-elevated)' };
  if (score <= 65) return { state: 'Stable / Normal',      stance: 'NORMAL',      color: 'var(--semantic-normal)' };
  return               { state: 'Strong / Risk-On',       stance: 'AGGRESSIVE',  color: 'var(--semantic-positive)' };
}

function getDivergenceWarnings(d: FearGreedData): string[] {
  const warnings: string[] = [];
  const mom = d.momentum?.score ?? 50;
  const sent = d.sentiment?.score ?? 50;
  const cnn = d.cnnFearGreed;
  const comp = d.compositeScore;
  const trend = d.trend?.score ?? 50;
  if (mom < 10)  warnings.push('Momentum at extreme low — broad equity selling pressure');
  if (sent < 15) warnings.push('Sentiment in extreme fear zone');
  if (cnn > 0 && Math.abs(comp - cnn) > 20) warnings.push(`CNN F&G ${Math.round(cnn)} diverges ${Math.abs(Math.round(comp - cnn))}pts from composite — sentiment/structural disconnect`);
  if (trend < 20) warnings.push('Trend in breakdown — price structure deteriorating');
  return warnings;
}

function renderGauge(score: number, label: string, delta: number | null, color: string): string {
  const cx = 100, cy = 100, R = 88, r = 60;

  function coord(deg: number, radius: number): string {
    const a = (deg * Math.PI) / 180;
    return `${(cx + radius * Math.cos(a)).toFixed(2)},${(cy - radius * Math.sin(a)).toFixed(2)}`;
  }

  const zones = [
    { a1: 180, a2: 144, fill: 'var(--semantic-critical)' },
    { a1: 144, a2: 108, fill: 'var(--semantic-high)' },
    { a1: 108, a2:  72, fill: 'var(--semantic-elevated)' },
    { a1:  72, a2:  36, fill: 'var(--semantic-normal)' },
    { a1:  36, a2:   0, fill: 'var(--semantic-positive)' },
  ];

  const segs = zones.map(z =>
    `<path d="M${coord(z.a1,R)} A${R},${R} 0 0,0 ${coord(z.a2,R)} L${coord(z.a2,r)} A${r},${r} 0 0,1 ${coord(z.a1,r)} Z" style="fill:${z.fill}" opacity="0.88"/>`
  ).join('');

  const na = ((180 - score * 1.8) * Math.PI) / 180;
  const nx = (cx + 75 * Math.cos(na)).toFixed(1);
  const ny = (cy - 75 * Math.sin(na)).toFixed(1);

  const dStr = delta != null ? `${delta >= 0 ? '+' : ''}${delta.toFixed(1)} vs prev` : '';
  const dFill = delta != null ? (delta >= 0 ? 'var(--semantic-positive-text, var(--semantic-positive))' : 'var(--semantic-critical-text, var(--semantic-critical))') : '';
  const deltaLine = dStr
    ? `<div data-gauge-role="delta" style="font-size:calc(9px * var(--wm-panel-effective-scale, 1));line-height:1.25;color:${dFill}">${dStr}</div>`
    : '';

  return `<div data-gauge-role="root" style="display:flex;flex-direction:column;align-items:center;text-align:center;font-family:system-ui,-apple-system,sans-serif">
    <svg viewBox="0 0 200 115" width="200" height="115" style="display:block;max-width:100%" aria-hidden="true">
      ${segs}
      <line x1="${cx}" y1="${cy}" x2="${nx}" y2="${ny}" style="stroke:${color}" stroke-width="2.5" stroke-linecap="round"/>
      <circle cx="${cx}" cy="${cy}" r="6" style="fill:${color}"/>
      <circle cx="${cx}" cy="${cy}" r="3" style="fill:var(--panel-bg)"/>
    </svg>
    <div data-gauge-role="score" style="font-size:calc(26px * var(--wm-panel-effective-scale, 1));font-weight:700;line-height:1;color:${textTone(color)}">${Math.round(score)}</div>
    <div data-gauge-role="label" style="font-size:calc(9px * var(--wm-panel-effective-scale, 1));font-weight:600;line-height:1.25;color:${textTone(color)};letter-spacing:0.07em">${label}</div>
    ${deltaLine}
  </div>`;
}

function mapSeedPayload(raw: Record<string, unknown>): FearGreedData | null {
  const comp = raw.composite as Record<string, unknown> | undefined;
  if (!comp?.score) return null;
  const cats = (raw.categories ?? {}) as Record<string, Record<string, unknown>>;
  const hdr = (raw.headerMetrics ?? {}) as Record<string, Record<string, unknown> | null>;
  const mapCat = (c: Record<string, unknown> | undefined): CategoryData | undefined => c ? {
    score: Number(c.score ?? 50),
    weight: Number(c.weight ?? 0),
    contribution: Number(c.contribution ?? 0),
    degraded: Boolean(c.degraded),
    inputsJson: JSON.stringify(c.inputs ?? {}),
  } : undefined;
  return {
    compositeScore: Number(comp.score),
    compositeLabel: String(comp.label ?? ''),
    previousScore: Number(comp.previous ?? 0),
    seededAt: String(raw.timestamp ?? ''),
    sentiment: mapCat(cats.sentiment),
    volatility: mapCat(cats.volatility),
    positioning: mapCat(cats.positioning),
    trend: mapCat(cats.trend),
    breadth: mapCat(cats.breadth),
    momentum: mapCat(cats.momentum),
    liquidity: mapCat(cats.liquidity),
    credit: mapCat(cats.credit),
    macro: mapCat(cats.macro),
    crossAsset: mapCat(cats.crossAsset),
    vix: Number(hdr?.vix?.value ?? 0),
    hySpread: Number(hdr?.hySpread?.value ?? 0),
    yield10y: Number(hdr?.yield10y?.value ?? 0),
    putCallRatio: Number(hdr?.putCall?.value ?? 0),
    pctAbove200d: Number(hdr?.pctAbove200d?.value ?? 0),
    cnnFearGreed: Number(hdr?.cnnFearGreed?.value ?? 0),
    cnnLabel: String(hdr?.cnnFearGreed?.label ?? ''),
    aaiiBull: Number(hdr?.aaiBull?.value ?? 0),
    aaiiBear: Number(hdr?.aaiBear?.value ?? 0),
    fedRate: String(hdr?.fedRate?.value ?? ''),
    unavailable: false,
  };
}

const CAT_NAMES = ['sentiment','volatility','positioning','trend','breadth','momentum','liquidity','credit','macro','crossAsset'] as const;

const CAT_DISPLAY: Record<string, string> = {
  sentiment: 'Sentiment',
  volatility: 'Volatility',
  positioning: 'Positioning',
  trend: 'Trend',
  breadth: 'Breadth',
  momentum: 'Momentum',
  liquidity: 'Liquidity',
  credit: 'Credit',
  macro: 'Macro',
  crossAsset: 'Cross-Asset',
};

export class FearGreedPanel extends Panel {
  private data: FearGreedData | null = null;

  constructor() {
    super({ id: 'fear-greed', title: t('panels.fearGreed'), showCount: false, infoTooltip: 'Composite sentiment index: 10 weighted categories (volatility, positioning, breadth, momentum, liquidity, credit, macro, cross-asset, sentiment, trend).' });
  }

  public async fetchData(): Promise<boolean> {
    const hydrated = getHydratedData('fearGreedIndex') as Record<string, unknown> | undefined;
    const hasBootstrap = hydrated && !hydrated.unavailable;
    if (hasBootstrap) {
      const mapped = mapSeedPayload(hydrated);
      if (mapped && mapped.compositeScore > 0) {
        this.data = mapped;
        this.renderPanel();
        // Always refresh from RPC to pick up complete data (bootstrap may have partial fields)
        void this.refreshFromRpc();
        return true;
      }
    }

    this.showLoading();
    return this.refreshFromRpc();
  }

  private async refreshFromRpc(): Promise<boolean> {
    try {
      const client = getMarketClient();
      const resp = await client.getFearGreedIndex({});
      if (resp.unavailable) {
        if (!this.data) this.showError(t('common.noDataShort'), () => void this.fetchData());
        return false;
      }
      this.data = resp as FearGreedData;
      this.renderPanel();
      return true;
    } catch (e) {
      if (!this.data) this.showError(e instanceof Error ? e.message : t('common.failedToLoad'), () => void this.fetchData());
      return false;
    }
  }

  private renderPanel(): void {
    if (!this.data) {
      this.showError(t('common.noDataShort'), () => void this.fetchData());
      return;
    }

    const d = this.data;
    const score = d.compositeScore;
    const label = escapeHtml(d.compositeLabel);
    const prev = d.previousScore;
    const delta = prev > 0 ? score - prev : null;
    const color = scoreColor(score);
    const regime = getRegimeState(score);
    const warnings = getDivergenceWarnings(d);

    const catRows = CAT_NAMES.map(name => {
      const c = d[name] as CategoryData | undefined;
      if (!c) return '';
      const s = Math.round(c.score ?? 50);
      const w = Math.round((c.weight ?? 0) * 100);
      const contrib = (c.contribution ?? 0).toFixed(1);
      const deg = c.degraded ? ' <span style="color:var(--semantic-high-text, var(--semantic-high));font-size:calc(10px * var(--wm-panel-effective-scale, 1))">degraded</span>' : '';
      const barColor = scoreColor(s);
      const displayName = CAT_DISPLAY[name] ?? name;
      return `
        <div style="margin:4px 0">
          <div style="display:flex;justify-content:space-between;font-size:calc(11px * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">
            <span>${escapeHtml(displayName)}${deg}</span>
            <span style="color:${textTone(barColor)};font-weight:600">${s}</span>
          </div>
          <div style="height:4px;background:var(--overlay-medium);border-radius:2px;margin:2px 0">
            <div style="width:${s}%;height:100%;background:${barColor};border-radius:2px;transition:width 0.3s"></div>
          </div>
          <div style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">${w}% weight &middot; +${contrib} pts</div>
        </div>`;
    }).join('');

    const hdrMetric = (lbl: string, val: string) =>
      `<div style="text-align:center;padding:6px 4px">
        <div style="font-size:calc(18px * var(--wm-panel-effective-scale, 1));font-weight:600;color:var(--text)">${escapeHtml(val)}</div>
        <div style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));color:var(--text-dim);margin-top:2px">${escapeHtml(lbl)}</div>
      </div>`;

    const hdr = [
      hdrMetric('VIX', d.vix > 0 ? fmt(d.vix, 2) : 'N/A'),
      hdrMetric('HY Spread', d.hySpread > 0 ? `${fmt(d.hySpread, 2)}%` : 'N/A'),
      hdrMetric('10Y Yield', d.yield10y > 0 ? `${fmt(d.yield10y, 2)}%` : 'N/A'),
      hdrMetric('P/C Ratio', d.putCallRatio > 0 ? fmt(d.putCallRatio, 2) : 'N/A'),
      hdrMetric('% > 200d', d.pctAbove200d ? `${fmt(d.pctAbove200d, 1)}%` : 'N/A'),
      hdrMetric('CNN F&G', d.cnnFearGreed ? `${Math.round(d.cnnFearGreed)}` : 'N/A'),
      hdrMetric('AAII Bull', d.aaiiBull ? `${fmt(d.aaiiBull, 1)}%` : 'N/A'),
      hdrMetric('AAII Bear', d.aaiiBear ? `${fmt(d.aaiiBear, 1)}%` : 'N/A'),
      hdrMetric('Fed Rate', d.fedRate || 'N/A'),
    ].join('');

    const warningsHtml = warnings.length > 0
      ? `<div style="margin-bottom:10px">
          ${warnings.map(w => `<div style="display:flex;align-items:center;gap:6px;padding:5px 8px;margin-bottom:4px;border-radius:4px;border:1px solid var(--semantic-high);background:color-mix(in srgb, var(--semantic-high) var(--tint-weak), transparent);font-size:calc(10px * var(--wm-panel-effective-scale, 1));color:var(--semantic-high-text, var(--semantic-high))">&#9888; ${escapeHtml(w)}</div>`).join('')}
        </div>`
      : '';

    const html = `
      <div style="padding:12px 0">
        <div style="text-align:center;margin-bottom:12px">
          <div style="text-align:center;font-size:calc(11px * var(--wm-panel-effective-scale, 1));font-weight:600;color:${textTone(regime.color)};letter-spacing:0.06em;text-transform:uppercase;margin-bottom:4px">${escapeHtml(regime.state)}</div>
          ${renderGauge(score, label, delta, color)}
          <div style="text-align:center;margin-top:6px;margin-bottom:8px">
            <span class="wm-badge" style="color:${textTone(regime.color)};background:color-mix(in srgb, ${regime.color} var(--tint), transparent);border-color:color-mix(in srgb, ${regime.color} var(--tint-line), transparent)">${escapeHtml(regime.stance)}</span>
          </div>
        </div>
        ${warningsHtml}
        <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:2px;background:var(--overlay-light);border-radius:8px;padding:4px;margin-bottom:12px">
          ${hdr}
        </div>
        <div style="font-size:calc(11px * var(--wm-panel-effective-scale, 1));color:var(--text-dim);text-transform:uppercase;letter-spacing:0.05em;margin-bottom:6px">Category Breakdown</div>
        ${catRows}
      </div>`;

    this.setSafeContent(unsafeRawHtml(html, 'legacy Panel.setContent() migration'));
  }
}

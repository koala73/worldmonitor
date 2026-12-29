import { Panel } from './Panel';
import { createLazyClient, getRpcBaseUrl, rpcFetch } from '@/services/rpc-client';
import { escapeHtml, unsafeRawHtml } from '@/utils/sanitize';
import { getLocale, t } from '@/services/i18n';

import type { GetMacroSignalsResponse } from '@/generated/client/worldmonitor/economic/v1/service_client';
import { getHydratedData } from '@/services/bootstrap';
import { EconomicServiceClient } from '@/services/generated-rpc-clients';
import { semanticText } from '@/utils/theme-colors';

interface MacroSignalData {
  timestamp: string;
  verdict: string;
  bullishCount: number;
  totalCount: number;
  signals: {
    liquidity: { status: string; value: number | null; sparkline: number[] };
    flowStructure: { status: string; btcReturn5: number | null; qqqReturn5: number | null };
    macroRegime: { status: string; qqqRoc20: number | null; xlpRoc20: number | null };
    technicalTrend: { status: string; btcPrice: number | null; sma50: number | null; sma200: number | null; vwap30d: number | null; mayerMultiple: number | null; sparkline: number[] };
    hashRate: { status: string; change30d: number | null };
    priceMomentum: { status: string };
    fearGreed: { status: string; value: number | null; history: Array<{ value: number; date: string }> };
  };
  meta: { qqqSparkline: number[] };
  unavailable?: boolean;
}

const getEconomicClient = createLazyClient(() => new EconomicServiceClient(getRpcBaseUrl(), { fetch: rpcFetch }));

/** Map proto response (optional fields = undefined) to MacroSignalData (null for absent values). */
function mapProtoToData(r: GetMacroSignalsResponse): MacroSignalData {
  const s = r.signals;
  return {
    timestamp: r.timestamp,
    verdict: r.verdict,
    bullishCount: r.bullishCount,
    totalCount: r.totalCount,
    signals: {
      liquidity: {
        status: s?.liquidity?.status ?? 'UNKNOWN',
        value: s?.liquidity?.value ?? null,
        sparkline: s?.liquidity?.sparkline ?? [],
      },
      flowStructure: {
        status: s?.flowStructure?.status ?? 'UNKNOWN',
        btcReturn5: s?.flowStructure?.btcReturn5 ?? null,
        qqqReturn5: s?.flowStructure?.qqqReturn5 ?? null,
      },
      macroRegime: {
        status: s?.macroRegime?.status ?? 'UNKNOWN',
        qqqRoc20: s?.macroRegime?.qqqRoc20 ?? null,
        xlpRoc20: s?.macroRegime?.xlpRoc20 ?? null,
      },
      technicalTrend: {
        status: s?.technicalTrend?.status ?? 'UNKNOWN',
        btcPrice: s?.technicalTrend?.btcPrice ?? null,
        sma50: s?.technicalTrend?.sma50 ?? null,
        sma200: s?.technicalTrend?.sma200 ?? null,
        vwap30d: s?.technicalTrend?.vwap30d ?? null,
        mayerMultiple: s?.technicalTrend?.mayerMultiple ?? null,
        sparkline: s?.technicalTrend?.sparkline ?? [],
      },
      hashRate: {
        status: s?.hashRate?.status ?? 'UNKNOWN',
        change30d: s?.hashRate?.change30d ?? null,
      },
      priceMomentum: {
        status: s?.priceMomentum?.status ?? 'UNKNOWN',
      },
      fearGreed: {
        status: s?.fearGreed?.status ?? 'UNKNOWN',
        value: s?.fearGreed?.value ?? null,
        history: s?.fearGreed?.history ?? [],
      },
    },
    meta: { qqqSparkline: r.meta?.qqqSparkline ?? [] },
    unavailable: r.unavailable,
  };
}

function sparklineSvg(data: number[], width = 80, height = 24, color = 'var(--semantic-info)'): string {
  if (!data || data.length < 2) return '';
  const min = Math.min(...data);
  const max = Math.max(...data);
  const range = max - min || 1;
  const points = data.map((v, i) => {
    const x = (i / (data.length - 1)) * width;
    const y = height - ((v - min) / range) * (height - 2) - 1;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" class="signal-sparkline" aria-hidden="true"><polyline points="${points}" fill="none" style="stroke:${color}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

function donutGaugeSvg(value: number | null, size = 48): string {
  if (value === null) return '<span class="signal-value unknown">N/A</span>';
  const v = Math.max(0, Math.min(100, value));
  const r = (size - 6) / 2;
  const circumference = 2 * Math.PI * r;
  const offset = circumference - (v / 100) * circumference;
  let color = 'var(--semantic-critical)';
  if (v >= 75) color = 'var(--semantic-positive)';
  else if (v >= 50) color = 'var(--semantic-elevated)';
  else if (v >= 25) color = 'var(--semantic-high)';
  return `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" class="fg-donut" role="img" aria-label="Fear and greed index: ${v}">
    <circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" style="stroke:var(--overlay-medium)" stroke-width="5"/>
    <circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" style="stroke:${color}" stroke-width="5" stroke-dasharray="${circumference}" stroke-dashoffset="${offset}" stroke-linecap="round" transform="rotate(-90 ${size / 2} ${size / 2})"/>
    <text x="${size / 2}" y="${size / 2 + 4}" text-anchor="middle" style="fill:${semanticText(color)};font-size:calc(var(--fs-md) * var(--wm-panel-effective-scale, 1))" font-weight="bold">${v}</text>
  </svg>`;
}

function fgSparklineColor(status: string): string {
  const s = status.toUpperCase();
  if (['GREED', 'EXTREME GREED'].includes(s)) return 'var(--semantic-positive)';
  if (['FEAR', 'EXTREME FEAR'].includes(s)) return 'var(--semantic-critical)';
  return 'var(--semantic-info)';
}

function statusBadgeClass(status: string): string {
  const s = status.toUpperCase();
  if (['BULLISH', 'RISK-ON', 'GROWING', 'PROFITABLE', 'ALIGNED', 'NORMAL', 'EXTREME GREED', 'GREED'].includes(s)) return 'badge-bullish';
  if (['BEARISH', 'DEFENSIVE', 'DECLINING', 'SQUEEZE', 'PASSIVE GAP', 'EXTREME FEAR', 'FEAR'].includes(s)) return 'badge-bearish';
  return 'badge-neutral';
}

function formatNum(v: number | null, suffix = '%'): string {
  if (v === null) return 'N/A';
  const sign = v > 0 ? '+' : '';
  return `${sign}${v.toFixed(1)}${suffix}`;
}

export class MacroSignalsPanel extends Panel {
  private data: MacroSignalData | null = null;
  private loading = true;
  private error: string | null = null;
  private lastTimestamp = '';

  constructor() {
    super({ id: 'macro-signals', title: t('panels.macroSignals'), showCount: false, infoTooltip: t('components.macroSignals.infoTooltip') });
  }

  public async fetchData(): Promise<boolean> {
    const hydrated = getHydratedData('macroSignals') as GetMacroSignalsResponse | undefined;
    if (hydrated?.signals && hydrated.totalCount > 0) {
      this.data = mapProtoToData(hydrated);
      this.lastTimestamp = this.data.timestamp;
      this.error = null;
      this.loading = false;
      this.renderPanel();
      void this.refreshFromRpc();
      return true;
    }
    return this.refreshFromRpc();
  }

  private async refreshFromRpc(): Promise<boolean> {
    try {
      const res = await getEconomicClient().getMacroSignals({});
      if (!this.element?.isConnected) return false;
      this.data = mapProtoToData(res);
      this.error = null;
    } catch (err) {
      if (this.isAbortError(err)) return false;
      if (!this.element?.isConnected) return false;
      if (!this.data) {
        console.warn('[MacroSignals] Fetch error:', err);
        this.error = t('common.noDataShort');
      } else {
        return false;
      }
    }
    this.loading = false;
    this.renderPanel();
    const ts = this.data?.timestamp ?? '';
    const changed = ts !== this.lastTimestamp;
    this.lastTimestamp = ts;
    return changed;
  }

  private renderPanel(): void {
    if (this.loading) {
      this.showLoading(t('common.computingSignals'));
      return;
    }

    if (this.error || !this.data) {
      this.showError(this.error || t('common.noDataShort'), () => void this.fetchData());
      return;
    }

    if (this.data.unavailable) {
      this.showError(t('common.upstreamUnavailable'), () => void this.fetchData());
      return;
    }

    const d = this.data;
    const s = d.signals;

    const verdictClass = d.verdict === 'BUY' ? 'verdict-buy' : d.verdict === 'CASH' ? 'verdict-cash' : 'verdict-unknown';

    const html = `
      <div class="macro-signals-container">
        <div class="macro-verdict ${verdictClass}">
          <span class="verdict-label">${t('components.macroSignals.overall')}</span>
          <span style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));background:color-mix(in srgb, var(--semantic-high) var(--tint), transparent);color:var(--semantic-high-text, var(--semantic-high));border:1px solid color-mix(in srgb, var(--semantic-high) var(--tint-line), transparent);padding:1px 5px;border-radius:var(--radius-sm);font-weight:var(--fw-strong);letter-spacing:0.04em;vertical-align:middle">&#x20bf; BTC</span>
          <span class="verdict-value">${d.verdict === 'BUY' ? t('components.macroSignals.verdict.buy') : d.verdict === 'CASH' ? t('components.macroSignals.verdict.cash') : escapeHtml(d.verdict)}</span>
          <span class="verdict-detail">${t('components.macroSignals.bullish', { count: String(d.bullishCount), total: String(d.totalCount) })}</span>
        </div>
        <div class="signals-grid">
          ${this.renderSignalCard(t('components.macroSignals.signals.liquidity'), s.liquidity.status, formatNum(s.liquidity.value), sparklineSvg(s.liquidity.sparkline, 60, 20, 'var(--semantic-info)'), 'JPY 30d ROC', 'https://www.tradingview.com/symbols/JPYUSD/')}
          ${this.renderSignalCard(t('components.macroSignals.signals.flow'), s.flowStructure.status, `BTC ${formatNum(s.flowStructure.btcReturn5)} / QQQ ${formatNum(s.flowStructure.qqqReturn5)}`, '', '5d returns', null)}
          ${this.renderSignalCard(t('components.macroSignals.signals.regime'), s.macroRegime.status, `QQQ ${formatNum(s.macroRegime.qqqRoc20)} / XLP ${formatNum(s.macroRegime.xlpRoc20)}`, sparklineSvg(d.meta.qqqSparkline, 60, 20, '#ab47bc'), '20d ROC', 'https://www.tradingview.com/symbols/QQQ/')}
          ${this.renderSignalCard(t('components.macroSignals.signals.btcTrend'), s.technicalTrend.status, `$${s.technicalTrend.btcPrice?.toLocaleString(getLocale()) ?? 'N/A'}`, sparklineSvg(s.technicalTrend.sparkline, 60, 20, 'var(--semantic-high)'), `SMA50: $${s.technicalTrend.sma50?.toLocaleString(getLocale()) ?? '-'} | VWAP: $${s.technicalTrend.vwap30d?.toLocaleString(getLocale()) ?? '-'} | Mayer: ${s.technicalTrend.mayerMultiple ?? '-'}`, 'https://www.tradingview.com/symbols/BTCUSD/')}
          ${this.renderSignalCard(t('components.macroSignals.signals.hashRate'), s.hashRate.status, formatNum(s.hashRate.change30d), '', '30d change', 'https://mempool.space/mining')}
          ${this.renderSignalCard(t('components.macroSignals.signals.momentum'), s.priceMomentum.status, s.technicalTrend.mayerMultiple?.toFixed(2) ?? '', '', s.technicalTrend.mayerMultiple != null ? 'Mayer Multiple' : '', null)}
          ${this.renderFearGreedCard(s.fearGreed)}
        </div>
      </div>
    `;

    this.setSafeContent(unsafeRawHtml(html, 'legacy Panel.setContent() migration'));
  }

  private renderSignalCard(name: string, status: string, value: string, sparkline: string, detail: string, link: string | null): string {
    const badgeClass = statusBadgeClass(status);
    return `
      <div class="signal-card${link ? ' signal-card-linked' : ''}">
        <div class="signal-header">
          ${link ? `<a href="${escapeHtml(link)}" target="_blank" rel="noopener" class="signal-name signal-card-link">${escapeHtml(name)}</a>` : `<span class="signal-name">${escapeHtml(name)}</span>`}
          <span class="signal-badge ${badgeClass}">${escapeHtml(status)}</span>
        </div>
        <div class="signal-body">
          ${sparkline ? `<div class="signal-sparkline-wrap">${sparkline}</div>` : ''}
          ${value ? `<span class="signal-value">${value}</span>` : ''}
        </div>
        ${detail ? `<div class="signal-detail">${escapeHtml(detail)}</div>` : ''}
      </div>
    `;
  }

  private renderFearGreedCard(fg: MacroSignalData['signals']['fearGreed']): string {
    const badgeClass = statusBadgeClass(fg.status);
    return `
      <div class="signal-card signal-card-fg">
        <div class="signal-header">
          <span class="signal-name">${t('components.macroSignals.signals.fearGreed')}</span>
          <span class="signal-badge ${badgeClass}">${escapeHtml(fg.status)}</span>
        </div>
        <div class="signal-body signal-body-fg">
          <div style="display:flex;align-items:center;gap:8px">
            ${donutGaugeSvg(fg.value)}
            ${sparklineSvg(fg.history.map(h => h.value), 80, 28, fgSparklineColor(fg.status))}
          </div>
        </div>
        <div class="signal-detail">
          <a href="https://alternative.me/crypto/fear-and-greed-index/" target="_blank" rel="noopener">alternative.me</a>
        </div>
      </div>
    `;
  }
}

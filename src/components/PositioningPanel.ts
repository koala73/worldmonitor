import type { HyperliquidAssetFlow } from '@/generated/client/worldmonitor/market/v1/service_client';
import { applyGmxFreshness, GMX_MARKETS } from '../../shared/gmx-open-interest.js';
import { Panel } from './Panel';
import { createLazyClient, getRpcBaseUrl, rpcFetch } from '@/services/rpc-client';
import { MarketServiceClient } from '@/services/generated-rpc-clients';
import { t } from '@/services/i18n';
import { escapeHtml, unsafeRawHtml } from '@/utils/sanitize';
import { ensureHydrated } from '@/services/bootstrap';
import { semanticText } from '@/utils/theme-colors';

const getMarketClient = createLazyClient(() => new MarketServiceClient(getRpcBaseUrl(), { fetch: rpcFetch }));

interface AssetView {
  symbol: string;
  display: string;
  group: string;
  funding: number | null;
  oiDelta1h: number | null;
  composite: number;
  warmup: boolean;
  stale: boolean;
}

interface GmxView {
  symbol: string;
  /** long / (long + short) as 0-1; null when zero total, unavailable or stale. */
  longShare: number | null;
  stale: boolean;
  unavailable: boolean;
  updatedAt: number;
  snapshotTs: number;
}

interface FlowSnapshot {
  warmup: boolean;
  commodityAssets: AssetView[];
  cryptoAssets: AssetView[];
  fxAssets: AssetView[];
  gmxMarkets: GmxView[];
  unavailable: boolean;
}

const ELEVATED_THRESHOLD = 40;

// 12 samples back = 1 hour at 5min cadence. Matches the original
// MarketPanel.ts implementation. Using 2 samples would report a
// 5-minute delta mislabeled as "OI delta 1h".
function oiDelta1h(sparkOi: number[] | undefined): number | null {
  if (!Array.isArray(sparkOi) || sparkOi.length < 13) return null;
  const last = sparkOi[sparkOi.length - 1]!;
  const lookback = sparkOi[sparkOi.length - 13]!;
  if (!(lookback > 0) || !Number.isFinite(last)) return null;
  return (last - lookback) / lookback;
}

function parseFiniteNumber(v: string | number | undefined): number | null {
  if (v == null) return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v));
  return Number.isFinite(n) ? n : null;
}

function mapAsset(a: HyperliquidAssetFlow | Record<string, unknown>, fromSeed: boolean): AssetView {
  const sparkOi = Array.isArray(a.sparkOi) ? (a.sparkOi as number[]).filter((v) => Number.isFinite(v)) : [];
  return {
    symbol: String(a.symbol ?? ''),
    display: String(a.display ?? ''),
    group: String(a.group ?? ''),
    funding: fromSeed
      ? (typeof a.funding === 'number' && Number.isFinite(a.funding) ? a.funding : null)
      : parseFiniteNumber(a.funding as string | number | undefined),
    oiDelta1h: oiDelta1h(sparkOi),
    composite: Number(a.composite || 0),
    warmup: Boolean(a.warmup),
    stale: Boolean(a.stale),
  };
}

function mapResponse(assets: Array<HyperliquidAssetFlow | Record<string, unknown>>, fromSeed: boolean): FlowSnapshot {
  const commodityAssets: AssetView[] = [];
  const cryptoAssets: AssetView[] = [];
  const fxAssets: AssetView[] = [];
  for (const a of assets) {
    const view = mapAsset(a, fromSeed);
    const group = view.group;
    if (group === 'fx') fxAssets.push(view);
    else if (group === 'crypto') cryptoAssets.push(view);
    else commodityAssets.push(view);
  }
  return { warmup: false, commodityAssets, cryptoAssets, fxAssets, gmxMarkets: [], unavailable: false };
}

function mapGmxMarkets(raw: unknown, now = Date.now()): GmxView[] {
  if (!raw || typeof raw !== 'object') return [];
  const markets = (raw as { markets?: unknown }).markets;
  if (!Array.isArray(markets) || markets.length === 0) return [];
  const fresh = applyGmxFreshness(raw as { ts?: number; markets: Array<{ symbol?: string; longShare?: number | null; updatedAt?: number; stale?: boolean; unavailable?: boolean }> }, now);
  const snapshotTs = Number((raw as { ts?: unknown }).ts);
  const out: GmxView[] = [];
  for (const meta of GMX_MARKETS) {
    const market = fresh.markets?.find((entry) => entry?.symbol === meta.symbol);
    if (!market) continue;
    const share = typeof market.longShare === 'number' && Number.isFinite(market.longShare)
      ? market.longShare
      : null;
    out.push({
      symbol: meta.symbol,
      longShare: market.stale || market.unavailable ? null : share,
      stale: Boolean(market.stale),
      unavailable: Boolean(market.unavailable),
      updatedAt: Number.isFinite(market.updatedAt) ? Number(market.updatedAt) : 0,
      snapshotTs: Number.isFinite(snapshotTs) ? snapshotTs : 0,
    });
  }
  return out;
}

function renderGmxSection(markets: GmxView[], now = Date.now()): string {
  if (markets.length === 0) return '';
  const rows = markets.map((retained) => {
    // Retained rows can outlive the 15-minute freshness window, so re-check
    // each row's snapshot and market clocks at render time.
    const market = applyGmxFreshness({ ts: retained.snapshotTs, markets: [retained] }, now).markets?.[0] ?? retained;
    const longPct = market.longShare == null ? null : displayedPercent(market.longShare, 2);
    const shortPct = longPct == null || market.longShare == null ? null : displayedPercent(1 - market.longShare, 2);
    const split = longPct == null || shortPct == null
      ? '--'
      : t('components.liquidityShifts.longShort', { long: `${longPct.toFixed(2)}%`, short: `${shortPct.toFixed(2)}%` });
    const staleBadge = market.stale ? ' <span class="pos-badge pos-badge--stale">stale</span>' : '';
    return `<div class="pos-gmx__row" title="${escapeHtml(`${market.symbol} · GMX · Arbitrum`)}">
      <span class="pos-gmx__symbol">${escapeHtml(market.symbol)}${staleBadge}</span>
      <span class="pos-gmx__split">${escapeHtml(split)}</span>
    </div>`;
  }).join('');
  return `<div class="pos-section pos-gmx">
    <div class="pos-section__header">GMX · ARBITRUM</div>
    ${rows}
  </div>`;
}

/** The gauge's tone: severity by direction of funding, neutral when quiet. */
export function gaugeTone(score: number, funding: number | null): string {
  if (score < 15) return 'var(--text-dim)';
  const bearish = funding != null && funding < 0;
  if (bearish) return score >= 40 && score < 60 ? 'var(--semantic-high)' : 'var(--semantic-critical)';
  return score >= 40 && score < 60 ? 'var(--semantic-normal)' : 'var(--semantic-positive)';
}

/** The 15-39 band fades the arc to the tint; the score text keeps the opaque tone. */
export function renderArcGauge(score: number, tone: string, size = 56): string {
  const arc = score >= 15 && score < 40 ? `color-mix(in srgb, ${tone} var(--tint-line), transparent)` : tone;
  const r = (size - 6) / 2;
  const cx = size / 2;
  const cy = size / 2 + 2;
  const startAngle = Math.PI * 0.8;
  const endAngle = Math.PI * 2.2;
  const totalArc = endAngle - startAngle;
  const fillAngle = startAngle + (score / 100) * totalArc;

  const bgX1 = cx + r * Math.cos(startAngle);
  const bgY1 = cy + r * Math.sin(startAngle);
  const bgX2 = cx + r * Math.cos(endAngle);
  const bgY2 = cy + r * Math.sin(endAngle);

  const fX2 = cx + r * Math.cos(fillAngle);
  const fY2 = cy + r * Math.sin(fillAngle);
  const largeArc = (fillAngle - startAngle) > Math.PI ? 1 : 0;

  const opacity = score < 15 ? 0.4 : score < 40 ? 0.6 : 0.9;

  return `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" class="pos-gauge">
    <path d="M ${bgX1} ${bgY1} A ${r} ${r} 0 1 1 ${bgX2} ${bgY2}" fill="none" style="stroke:var(--border-color)" stroke-width="3" stroke-linecap="round"/>
    ${score > 0 ? `<path d="M ${bgX1} ${bgY1} A ${r} ${r} 0 ${largeArc} 1 ${fX2} ${fY2}" fill="none" style="stroke:${arc}" stroke-width="3.5" stroke-linecap="round" opacity="${opacity}"/>` : ''}
    <text x="${cx}" y="${cy + 2}" text-anchor="middle" dominant-baseline="middle" style="font-size:calc(var(--fs-md) * var(--wm-panel-effective-scale, 1));fill:${semanticText(tone)}" font-weight="600" opacity="${opacity}">${Math.round(score)}</text>
  </svg>`;
}

// Round at display precision first so tiny negatives render as 0, not -0.
function displayedPercent(fraction: number, digits: number): number {
  const rounded = Number((fraction * 100).toFixed(digits));
  return rounded === 0 ? 0 : rounded;
}

function renderAssetCard(asset: AssetView, clickTarget: string | null): string {
  const score = Math.round(asset.composite);
  const color = gaugeTone(score, asset.funding);
  const elevated = score >= ELEVATED_THRESHOLD;
  const fundingPct = asset.funding != null ? displayedPercent(asset.funding, 3) : null;
  const fundingStr = fundingPct != null ? `${fundingPct.toFixed(3)}%` : '--';
  const fundingColor = fundingPct != null && fundingPct < 0 ? 'change-negative' : 'change-positive';
  const oiPct = asset.oiDelta1h != null ? displayedPercent(asset.oiDelta1h, 1) : null;
  const oiStr = oiPct != null ? `${oiPct >= 0 ? '+' : ''}${oiPct.toFixed(1)}%` : '--';
  const oiColor = oiPct != null && oiPct < 0 ? 'change-negative' : 'change-positive';
  const staleBadge = asset.stale ? ' <span class="pos-badge pos-badge--stale">stale</span>' : '';
  const warmupBadge = asset.warmup ? ' <span class="pos-badge pos-badge--warmup">warm</span>' : '';
  const elevatedClass = elevated ? ' pos-card--elevated' : '';
  const glowStyle = elevated ? ` style="--pos-glow-color: ${color}"` : '';
  const clickAttr = clickTarget ? ` data-pos-navigate="${escapeHtml(clickTarget)}"` : '';
  const cursorClass = clickTarget ? ' pos-card--clickable' : '';

  const title = `${asset.symbol} score ${score}/100` +
    (asset.funding != null ? ` | funding ${fundingStr}` : '') +
    (asset.oiDelta1h != null ? ` | OI delta ${oiStr}` : '') +
    (asset.warmup ? ' | warming up' : '') +
    (asset.stale ? ' | upstream stale' : '');

  return `<div class="pos-card${elevatedClass}${cursorClass}"${glowStyle}${clickAttr} title="${escapeHtml(title)}">
    <div class="pos-card__name">${escapeHtml(asset.display)}${staleBadge}${warmupBadge}</div>
    ${renderArcGauge(score, color)}
    <div class="pos-card__metrics">
      <span class="${fundingColor}" title="hourly funding">${escapeHtml(fundingStr)}</span>
      <span class="${oiColor}" title="OI delta 1h">${escapeHtml(oiStr)}</span>
    </div>
  </div>`;
}

// Keys must match the seeded symbol field from seed-hyperliquid-flow.mjs,
// NOT display names. Commodity perps use xyz: prefixed Hyperliquid names.
const CLICK_TARGETS: Record<string, string> = {
  BTC: 'crypto', ETH: 'crypto', SOL: 'crypto',
  PAXG: 'commodities',
  'xyz:CL': 'commodities', 'xyz:BRENTOIL': 'commodities',
  'xyz:GOLD': 'commodities', 'xyz:SILVER': 'commodities',
  'xyz:PLATINUM': 'commodities', 'xyz:PALLADIUM': 'commodities',
  'xyz:COPPER': 'commodities', 'xyz:NATGAS': 'commodities',
};

function resolveClickTarget(symbol: string): string | null {
  const panelId = CLICK_TARGETS[symbol];
  if (!panelId) return null;
  return document.querySelector(`[data-panel="${panelId}"]`) ? panelId : null;
}

function renderSection(header: string, assets: AssetView[]): string {
  if (assets.length === 0) return '';
  const sorted = [...assets].sort((a, b) => b.composite - a.composite);
  const cards = sorted.map((a) => renderAssetCard(a, resolveClickTarget(a.symbol))).join('');
  return `<div class="pos-section">
    <div class="pos-section__header">${escapeHtml(header)}</div>
    <div class="pos-grid">${cards}</div>
  </div>`;
}

export class PositioningPanel extends Panel {
  private _flow: FlowSnapshot | null = null;
  private _inflight: { hyperliquid?: Promise<boolean>; gmx?: Promise<boolean> } = {};

  constructor() {
    super({
      id: 'positioning-247',
      title: t('components.positioning247.title'),
      showCount: false,
      infoTooltip: t('components.positioning247.infoTooltip'),
    });

    this.content.addEventListener('click', (e) => {
      const card = (e.target as HTMLElement).closest<HTMLElement>('[data-pos-navigate]');
      if (card?.dataset.posNavigate) {
        const panelEl = document.querySelector<HTMLElement>(`[data-panel="${card.dataset.posNavigate}"]`);
        if (panelEl) {
          panelEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
          panelEl.classList.add('panel-highlight');
          setTimeout(() => panelEl.classList.remove('panel-highlight'), 1500);
        }
      }
    });
  }

  private _priorGmx(): GmxView[] {
    return this._flow && !this._flow.unavailable ? this._flow.gmxMarkets : [];
  }

  private _hasPriorCards(): boolean {
    const prior = this._flow;
    return Boolean(prior && !prior.unavailable
      && (prior.commodityAssets.length + prior.cryptoAssets.length + prior.fxAssets.length) > 0);
  }

  private _commitHyperliquid(flow: FlowSnapshot | null): void {
    const priorGmx = this._priorGmx();
    if (flow) {
      this._flow = { ...flow, gmxMarkets: priorGmx, unavailable: false };
      this._render();
      return;
    }
    // Hyperliquid had no usable data. Keep already-loaded cards (and any GMX
    // rows) rather than downgrading the panel to an unavailable warmup.
    if (this._hasPriorCards()) {
      this._render();
      return;
    }
    if (priorGmx.length > 0) {
      this._flow = { warmup: true, commodityAssets: [], cryptoAssets: [], fxAssets: [], gmxMarkets: priorGmx, unavailable: false };
    } else if (!this._flow) {
      this._flow = { warmup: true, commodityAssets: [], cryptoAssets: [], fxAssets: [], gmxMarkets: [], unavailable: true };
    }
    this._render();
  }

  private _commitGmx(next: GmxView[]): void {
    // When a refresh returns no GMX snapshot, keep the rows already on screen;
    // renderGmxSection rechecks their freshness so expired splits stay stale.
    const gmxMarkets = next.length > 0 ? next : this._priorGmx();
    const prior = this._flow;
    if (prior && !prior.unavailable) {
      this._flow = { ...prior, gmxMarkets };
    } else if (gmxMarkets.length > 0) {
      this._flow = { warmup: true, commodityAssets: [], cryptoAssets: [], fxAssets: [], gmxMarkets, unavailable: false };
    } else if (!prior) {
      this._flow = { warmup: true, commodityAssets: [], cryptoAssets: [], fxAssets: [], gmxMarkets: [], unavailable: true };
    }
    this._render();
  }

  private async _loadHyperliquid(): Promise<boolean> {
    let flow: FlowSnapshot | null = null;
    try {
      const hydrated = await ensureHydrated('hyperliquidFlow', this.signal);
      if (!this.element?.isConnected) return false;
      const hydratedFlow = hydrated as Record<string, unknown> | undefined;
      if (hydratedFlow && !hydratedFlow.unavailable && Array.isArray(hydratedFlow.assets) && hydratedFlow.assets.length > 0) {
        flow = {
          ...mapResponse(hydratedFlow.assets as Array<Record<string, unknown>>, true),
          warmup: Boolean(hydratedFlow.warmup),
          gmxMarkets: [],
        };
      } else {
        const resp = await getMarketClient().getHyperliquidFlow({});
        if (!this.element?.isConnected) return false;
        if (!resp.unavailable && resp.assets && resp.assets.length > 0) {
          flow = {
            ...mapResponse(resp.assets as HyperliquidAssetFlow[], false),
            warmup: Boolean(resp.warmup),
            gmxMarkets: [],
          };
        }
      }
    } catch (err) {
      console.error('[PositioningPanel] RPC failed:', err instanceof Error ? err.message : err);
      if (!this.element?.isConnected) return false;
    }
    this._commitHyperliquid(flow);
    return Boolean(flow);
  }

  private async _loadGmx(): Promise<boolean> {
    let gmxMarkets: GmxView[] = [];
    try {
      const hydratedGmx = await ensureHydrated('gmxOpenInterest', this.signal);
      if (!this.element?.isConnected) return false;
      gmxMarkets = mapGmxMarkets(hydratedGmx);
      if (gmxMarkets.length === 0) {
        const gmxResp = await getMarketClient().getGmxOpenInterest({});
        if (!this.element?.isConnected) return false;
        gmxMarkets = gmxResp.unavailable ? [] : mapGmxMarkets(gmxResp);
      }
    } catch (err) {
      console.error('[PositioningPanel] GMX RPC failed:', err instanceof Error ? err.message : err);
      if (!this.element?.isConnected) return false;
    }
    this._commitGmx(gmxMarkets);
    return gmxMarkets.length > 0;
  }

  private _chain(venue: 'hyperliquid' | 'gmx'): Promise<boolean> {
    const existing = this._inflight[venue];
    if (existing) return existing;
    const load = venue === 'hyperliquid' ? this._loadHyperliquid() : this._loadGmx();
    const promise = load
      .catch((err) => {
        console.error('[PositioningPanel] RPC failed:', err instanceof Error ? err.message : err);
        return false;
      })
      .finally(() => {
        if (this._inflight[venue] === promise) this._inflight[venue] = undefined;
      });
    this._inflight[venue] = promise;
    return promise;
  }

  public async fetchData(): Promise<boolean> {
    // Each venue runs its own bootstrap -> RPC chain and commits as it
    // settles, so a slow or stalled GMX request never delays Hyperliquid
    // cards (and vice versa), and neither leaves the panel stuck busy.
    const tasks: Promise<boolean>[] = [];
    if (!this._inflight.hyperliquid) tasks.push(this._chain('hyperliquid'));
    if (!this._inflight.gmx) tasks.push(this._chain('gmx'));
    if (tasks.length === 0) return false;
    const results = await Promise.all(tasks);
    return results.some(Boolean);
  }

  private _render(): void {
    if (!this._flow) {
      this.showLoading();
      return;
    }
    if (this._flow.unavailable) {
      // Empty snapshots on fresh deploy / cold seed are normal warmup, not errors.
      // Show guidance that samples populate over the next few minutes.
      this.setSafeContent(unsafeRawHtml(`<div class="pos-panel"><div class="pos-warmup">${escapeHtml(t('components.positioning247.warmup'))}</div></div>`, 'legacy Panel.setContent() migration'));
      return;
    }

    const sections: string[] = [];

    if (this._flow.warmup) {
      sections.push(`<div class="pos-warmup">${escapeHtml(t('components.positioning247.warmup'))}</div>`);
    }

    sections.push(renderSection(t('components.positioning247.commodities'), this._flow.commodityAssets));
    sections.push(renderSection(t('components.positioning247.crypto'), this._flow.cryptoAssets));
    sections.push(renderSection(t('components.positioning247.fx'), this._flow.fxAssets));
    sections.push(renderGmxSection(this._flow.gmxMarkets));

    sections.push(`<div class="pos-footer">${escapeHtml(t('components.positioning247.footer'))}</div>`);

    this.setSafeContent(unsafeRawHtml(`<div class="pos-panel">${sections.join('')}</div>`, 'legacy Panel.setContent() migration'));
  }
}

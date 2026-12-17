import { createTimeoutSignal } from '@/services/timeout-signal';
import { Panel } from './Panel';
import { getLocale, t } from '@/services/i18n';
import { escapeHtml, unsafeRawHtml } from '@/utils/sanitize';
import { toApiUrl } from '@/services/runtime';
import { miniSparkline } from '@/utils/sparkline';
import { sparklineSpanText } from './_sparkline-span';
import { semanticText } from '@/utils/theme-colors';

interface CrossCurrencyPrice { currency: string; flag: string; price: number }
interface CotCategory { longPositions: string; shortPositions: string; netPct: number; oiSharePct: number; wowNetDelta: string }
interface CotData {
  reportDate: string;
  nextReleaseDate: string;
  openInterest: string;
  managedMoney?: CotCategory;
  producerSwap?: CotCategory;
}
interface SessionRange { dayHigh: number; dayLow: number; prevClose: number }
interface Returns { w1: number; m1: number; ytd: number; y1: number }
interface Range52w { hi: number; lo: number; positionPct: number }
interface Driver { symbol: string; label: string; value: number; changePct: number; correlation30d: number }
interface CbHolder { iso3: string; name: string; tonnes: number; pctOfReserves: number }
interface CbMover { iso3: string; name: string; deltaTonnes12m: number }
interface CbReserves {
  asOfMonth: string;
  totalTonnes: number;
  valueIsOunces?: boolean;
  topHolders: CbHolder[];
  topBuyers12m: CbMover[];
  topSellers12m: CbMover[];
}

interface EtfFlows {
  asOfDate: string;
  tonnes: number;
  aumUsd: number;
  nav: number;
  changeW1Tonnes: number;
  changeM1Tonnes: number;
  changeY1Tonnes: number;
  changeW1Pct: number;
  changeM1Pct: number;
  changeY1Pct: number;
  sparkline90d: number[];
}

interface GoldIntelligenceData {
  goldPrice: number;
  goldChangePct: number;
  goldSparkline: number[];
  goldSparklineIntervalSeconds?: number;
  goldSparklineStartAt?: number;
  silverPrice: number;
  platinumPrice: number;
  palladiumPrice: number;
  goldSilverRatio?: number;
  goldPlatinumPremiumPct?: number;
  crossCurrencyPrices: CrossCurrencyPrice[];
  cot?: CotData;
  session?: SessionRange;
  returns?: Returns;
  range52w?: Range52w;
  drivers: Driver[];
  etfFlows?: EtfFlows;
  cbReserves?: CbReserves;
  updatedAt: string;
  unavailable?: boolean;
}

function fmtPrice(v: number, decimals = 2): string {
  if (!Number.isFinite(v) || v <= 0) return '--';
  return v >= 10000 ? Math.round(v).toLocaleString(getLocale()) : v.toLocaleString(getLocale(), { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

function fmtInt(raw: string | number): string {
  const n = typeof raw === 'string' ? parseInt(raw, 10) : raw;
  if (!Number.isFinite(n)) return '--';
  return Math.round(n).toLocaleString(getLocale());
}

function fmtPct(v: number, decimals = 2): string {
  if (!Number.isFinite(v)) return '--';
  const sign = v >= 0 ? '+' : '';
  return `${sign}${v.toFixed(decimals)}%`;
}

function fmtSignedInt(raw: string | number): string {
  const n = typeof raw === 'string' ? parseInt(raw, 10) : raw;
  if (!Number.isFinite(n)) return '--';
  const sign = n >= 0 ? '+' : '';
  return `${sign}${Math.round(n).toLocaleString(getLocale())}`;
}

function freshnessLabel(iso: string): { text: string; dot: string } {
  if (!iso) return { text: 'Updated —', dot: 'var(--text-dim)' };
  const diffMs = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(diffMs) || diffMs < 0) return { text: 'Updated now', dot: 'var(--semantic-normal)' };
  const mins = Math.floor(diffMs / 60000);
  const dot = mins < 10 ? 'var(--semantic-normal)' : mins < 30 ? 'var(--semantic-elevated)' : 'var(--semantic-critical)';
  if (mins < 1) return { text: 'Updated just now', dot };
  if (mins < 60) return { text: `Updated ${mins}m ago`, dot };
  const hrs = Math.floor(mins / 60);
  return { text: `Updated ${hrs}h ago`, dot };
}

function renderRangeBar(lo: number, hi: number, current: number, positionPct: number): string {
  const clamped = Math.max(0, Math.min(100, positionPct));
  return `
    <div style="position:relative;height:8px;background:linear-gradient(90deg,color-mix(in srgb, var(--semantic-critical) var(--tint), transparent),color-mix(in srgb, var(--semantic-elevated) var(--tint), transparent),color-mix(in srgb, var(--semantic-positive) var(--tint), transparent));border-radius:0;margin:6px 0">
      <div style="position:absolute;top:-3px;bottom:-3px;left:${clamped.toFixed(1)}%;width:3px;background:var(--text);border-radius:1px;box-shadow:0 0 4px var(--overlay-heavy);transform:translateX(-50%)"></div>
    </div>
    <div style="display:flex;justify-content:space-between;font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">
      <span>Low $${escapeHtml(fmtPrice(lo))}</span>
      <span style="color:var(--text);font-weight:var(--fw-strong)">$${escapeHtml(fmtPrice(current))} • ${clamped.toFixed(0)}% of range</span>
      <span>High $${escapeHtml(fmtPrice(hi))}</span>
    </div>`;
}

function renderPositionBar(netPct: number, label: string, wow: string): string {
  const clamped = Math.max(-100, Math.min(100, netPct));
  const halfWidth = Math.abs(clamped) / 100 * 50;
  const color = clamped >= 0 ? 'var(--semantic-positive)' : 'var(--semantic-critical)';
  const textColor = clamped >= 0 ? 'var(--semantic-positive-text, var(--semantic-positive))' : 'var(--semantic-critical-text, var(--semantic-critical))';
  const leftPct = clamped >= 0 ? 50 : 50 - halfWidth;
  const sign = clamped >= 0 ? '+' : '';
  const wowN = parseInt(wow, 10);
  const wowStr = Number.isFinite(wowN) && wowN !== 0 ? ` <span style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:${semanticText(wowN >= 0 ? 'var(--semantic-positive)' : 'var(--semantic-critical)')};font-weight:var(--fw-strong)">Δ ${fmtSignedInt(wow)}</span>` : '';
  return `
    <div style="margin:4px 0">
      <div style="display:flex;justify-content:space-between;font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);margin-bottom:2px">
        <span>${escapeHtml(label)}${wowStr}</span>
        <span style="color:${semanticText(textColor)};font-weight:var(--fw-strong)">${sign}${clamped.toFixed(1)}%</span>
      </div>
      <div style="position:relative;height:8px;background:var(--overlay-light);border-radius:0">
        <div style="position:absolute;top:0;bottom:0;left:50%;width:1px;background:var(--overlay-heavy)"></div>
        <div style="position:absolute;top:0;bottom:0;left:${leftPct.toFixed(2)}%;width:${halfWidth.toFixed(2)}%;background:${color};border-radius:0"></div>
      </div>
    </div>`;
}

function ratioLabel(ratio: number): { text: string; color: string } {
  if (ratio > 80) return { text: 'Silver undervalued', color: 'var(--semantic-elevated-text, var(--semantic-elevated))' };
  if (ratio < 60) return { text: 'Gold undervalued', color: 'var(--semantic-elevated-text, var(--semantic-elevated))' };
  return { text: 'Neutral', color: 'var(--text-dim)' };
}

function returnChip(label: string, pct: number): string {
  const color = pct >= 0 ? 'var(--semantic-positive-text, var(--semantic-positive))' : 'var(--semantic-critical-text, var(--semantic-critical))';
  return `<div style="flex:1;text-align:center;padding:4px;background:var(--overlay-subtle);border-radius:var(--radius-sm)">
    <div style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">${escapeHtml(label)}</div>
    <div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-strong);color:${semanticText(color)}">${escapeHtml(fmtPct(pct, 1))}</div>
  </div>`;
}

export class GoldIntelligencePanel extends Panel {
  private _hasData = false;
  private _lastData: GoldIntelligenceData | null = null;

  constructor() {
    super({ id: 'gold-intelligence', title: t('panels.goldIntelligence'), infoTooltip: t('components.goldIntelligence.infoTooltip') });
  }

  public async fetchData(): Promise<boolean> {
    if (!this._hasData) this.showLoading();
    try {
      const url = toApiUrl('/api/market/v1/get-gold-intelligence');
      const resp = await fetch(url, { signal: createTimeoutSignal(15_000) });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data: GoldIntelligenceData = await resp.json();

      if (data.unavailable) {
        if (!this._hasData) this.showError('Gold data unavailable', () => void this.fetchData());
        else this.retainLastData();
        return false;
      }

      if (!this.element?.isConnected) return false;
      this._hasData = true;
      this._lastData = data;
      this.render(data);
      return true;
    } catch (e) {
      if (!this.element?.isConnected) return false;
      if (!this._hasData) this.showError(e instanceof Error ? e.message : 'Failed to load', () => void this.fetchData());
      else this.retainLastData();
      return false;
    }
  }

  /** Keep the last price visible but re-render so its freshness label shows its real age. */
  private retainLastData(): void {
    if (this._lastData && this.element?.isConnected) this.render(this._lastData);
  }

  private renderHeader(d: GoldIntelligenceData): string {
    const changePct = d.goldChangePct;
    const changeColor = changePct >= 0 ? 'var(--semantic-positive-text, var(--semantic-positive))' : 'var(--semantic-critical-text, var(--semantic-critical))';
    const changeFill = changePct >= 0 ? 'var(--semantic-positive)' : 'var(--semantic-critical)';
    const spark = miniSparkline(d.goldSparkline, changePct, 80, 20);
    const fresh = freshnessLabel(d.updatedAt);
    const span = sparklineSpanText({
      sparkline: d.goldSparkline,
      sparklineIntervalSeconds: d.goldSparklineIntervalSeconds,
      sparklineStartAt: d.goldSparklineStartAt,
    });

    const sessionLine = d.session && d.session.dayHigh > 0
      ? `<div style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);margin-top:2px">
          Session H $${escapeHtml(fmtPrice(d.session.dayHigh))} • L $${escapeHtml(fmtPrice(d.session.dayLow))} • Prev $${escapeHtml(fmtPrice(d.session.prevClose))}
        </div>`
      : '';

    return `
      <div class="energy-tape-section">
        <div class="energy-section-title">Price &amp; Performance</div>
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px">
          <span style="font-size:calc(var(--fs-xl) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-numeral)">$${escapeHtml(fmtPrice(d.goldPrice))}</span>
          <span style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-strong);color:${semanticText(changeColor)};padding:1px 6px;border-radius:var(--radius-sm);background:color-mix(in srgb, ${changeFill} var(--tint), transparent)">${fmtPct(changePct)}</span>
          ${spark}
        </div>
        <div style="display:flex;align-items:center;gap:6px;font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">
          <span style="width:6px;height:6px;border-radius:50%;background:${fresh.dot};display:inline-block"></span>
          <span>${escapeHtml(fresh.text)} • GC=F front-month${span ? ` • ${escapeHtml(span)}` : ''}</span>
        </div>
        ${sessionLine}
      </div>`;
  }

  private renderReturns(d: GoldIntelligenceData): string {
    if (!d.returns && !d.range52w) return '';
    const chips = d.returns
      ? `<div style="display:flex;gap:4px;margin-top:6px">
          ${returnChip('1W', d.returns.w1)}
          ${returnChip('1M', d.returns.m1)}
          ${returnChip('Year to date', d.returns.ytd)}
          ${returnChip('1Y', d.returns.y1)}
        </div>`
      : '';
    const range = d.range52w && d.range52w.hi > 0
      ? `<div style="margin-top:8px">
          <div style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">52-week range</div>
          ${renderRangeBar(d.range52w.lo, d.range52w.hi, d.goldPrice, d.range52w.positionPct)}
        </div>`
      : '';
    return `<div class="energy-tape-section" style="margin-top:10px">
      <div class="energy-section-title">Returns</div>
      ${chips}
      ${range}
    </div>`;
  }

  private renderMetals(d: GoldIntelligenceData): string {
    const ratioHtml = d.goldSilverRatio != null && Number.isFinite(d.goldSilverRatio)
      ? (() => {
        const rl = ratioLabel(d.goldSilverRatio!);
        return `<div style="display:flex;justify-content:space-between;align-items:center;margin-top:4px">
          <span style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">Gold/Silver Ratio</span>
          <span style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-strong)">${escapeHtml(d.goldSilverRatio!.toFixed(1))} <span style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:${semanticText(rl.color)};font-weight:400">${escapeHtml(rl.text)}</span></span>
        </div>`;
      })()
      : '';

    const premiumHtml = d.goldPlatinumPremiumPct != null && Number.isFinite(d.goldPlatinumPremiumPct)
      ? `<div style="display:flex;justify-content:space-between;align-items:center;margin-top:4px">
          <span style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">Gold vs Platinum</span>
          <span style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-strong)">${escapeHtml(fmtPct(d.goldPlatinumPremiumPct, 1))} premium</span>
        </div>`
      : '';

    const tiles = [
      { label: 'Silver', price: d.silverPrice },
      { label: 'Platinum', price: d.platinumPrice },
      { label: 'Palladium', price: d.palladiumPrice },
    ].map(m =>
      `<div style="flex:1;text-align:center;padding:4px;background:var(--overlay-subtle);border-radius:var(--radius-sm)">
        <div style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">${escapeHtml(m.label)}</div>
        <div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-strong)">$${escapeHtml(fmtPrice(m.price))}</div>
      </div>`).join('');

    return `<div class="energy-tape-section" style="margin-top:10px">
      <div class="energy-section-title">Metals Complex</div>
      ${ratioHtml}
      ${premiumHtml}
      <div style="display:flex;gap:6px;margin-top:8px">${tiles}</div>
    </div>`;
  }

  private renderFx(d: GoldIntelligenceData): string {
    if (!d.crossCurrencyPrices.length) return '';
    const rows = d.crossCurrencyPrices.map(c =>
      `<div style="text-align:center;padding:4px;background:var(--overlay-subtle);border-radius:var(--radius-sm)">
        <div style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">${escapeHtml(c.flag)} XAU/${escapeHtml(c.currency)}</div>
        <div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-strong)">${escapeHtml(fmtPrice(c.price, 0))}</div>
      </div>`).join('');
    return `<div class="energy-tape-section" style="margin-top:10px">
      <div class="energy-section-title">Gold in Major Currencies</div>
      <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:6px">${rows}</div>
    </div>`;
  }

  private renderPositioning(d: GoldIntelligenceData): string {
    const c = d.cot;
    if (!c) return '';
    const mm = c.managedMoney;
    const ps = c.producerSwap;
    const mmBar = mm ? renderPositionBar(mm.netPct, 'Managed Money (speculators)', mm.wowNetDelta) : '';
    const psBar = ps ? renderPositionBar(ps.netPct, 'Producer/Swap (commercials)', ps.wowNetDelta) : '';

    const detail = (cat: CotCategory | undefined, label: string) => cat
      ? `<div style="display:flex;justify-content:space-between;font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);padding:2px 0">
          <span>${escapeHtml(label)}</span>
          <span>L ${escapeHtml(fmtInt(cat.longPositions))} / S ${escapeHtml(fmtInt(cat.shortPositions))} • ${cat.oiSharePct.toFixed(1)}% OI</span>
        </div>`
      : '';

    const releaseLine = c.reportDate
      ? `<div style="display:flex;justify-content:space-between;font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);margin-top:6px">
          <span>As of ${escapeHtml(c.reportDate)}${c.nextReleaseDate ? ` • next release ${escapeHtml(c.nextReleaseDate)}` : ''}</span>
          <span>OI ${escapeHtml(fmtInt(c.openInterest))}</span>
        </div>`
      : '';

    return `<div class="energy-tape-section" style="margin-top:10px">
      <div class="energy-section-title">CFTC Positioning</div>
      ${mmBar}
      ${detail(mm, 'MM breakdown')}
      ${psBar}
      ${detail(ps, 'P/S breakdown')}
      ${releaseLine}
    </div>`;
  }

  private renderCbReserves(d: GoldIntelligenceData): string {
    const cb = d.cbReserves;
    if (!cb || !cb.topHolders.length) return '';

    const inTonnes = cb.valueIsOunces === true;
    const holderRow = (h: CbHolder, rank: number) => `<div style="display:flex;justify-content:space-between;font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));padding:1px 0">
      <span style="color:var(--text-dim)">${rank}. ${escapeHtml(h.name)}</span>
      ${inTonnes ? `<span style="font-weight:var(--fw-strong)">${Number.isFinite(h.tonnes) && h.tonnes >= 0 ? `${h.tonnes.toFixed(1)}t` : '—'}</span>` : ''}
    </div>`;
    const moverRow = (m: CbMover) => {
      const color = m.deltaTonnes12m >= 0 ? 'var(--semantic-positive-text, var(--semantic-positive))' : 'var(--semantic-critical-text, var(--semantic-critical))';
      const sign = m.deltaTonnes12m >= 0 ? '+' : '';
      return `<div style="display:flex;justify-content:space-between;font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));padding:1px 0">
        <span style="color:var(--text-dim)">${escapeHtml(m.name)}</span>
        <span style="color:${semanticText(color)};font-weight:var(--fw-strong)">${sign}${m.deltaTonnes12m.toFixed(1)}t</span>
      </div>`;
    };

    const holders = cb.topHolders.slice(0, 10).map((h, i) => holderRow(h, i + 1)).join('');
    const buyers = inTonnes ? cb.topBuyers12m.slice(0, 5).map(moverRow).join('') : '';
    const sellers = inTonnes ? cb.topSellers12m.slice(0, 5).map(moverRow).join('') : '';

    const moversHtml = (buyers || sellers)
      ? `<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:8px">
          <div>
            <div style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);text-transform:uppercase;margin-bottom:2px">Buyers 12M</div>
            ${buyers || '<div style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">—</div>'}
          </div>
          <div>
            <div style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);text-transform:uppercase;margin-bottom:2px">Sellers 12M</div>
            ${sellers || '<div style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">—</div>'}
          </div>
        </div>`
      : '';

    return `<div class="energy-tape-section" style="margin-top:10px">
      <div class="energy-section-title">Central-Bank Reserves</div>
      <div style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);margin-bottom:4px">${inTonnes ? 'Top holders (tonnes)' : cb.valueIsOunces === false ? 'Top holders by USD value (tonnes unavailable)' : 'Top holders'}</div>
      ${holders}
      ${moversHtml}
      <div style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);margin-top:6px;text-align:right">IMF IFS • as of ${escapeHtml(cb.asOfMonth)}</div>
    </div>`;
  }

  private renderEtfFlows(d: GoldIntelligenceData): string {
    const f = d.etfFlows;
    if (!f || !Number.isFinite(f.tonnes) || f.tonnes <= 0) return '';

    const chip = (label: string, deltaT: number, deltaPct: number) => {
      const color = deltaT >= 0 ? 'var(--semantic-positive-text, var(--semantic-positive))' : 'var(--semantic-critical-text, var(--semantic-critical))';
      const tSign = deltaT >= 0 ? '+' : '';
      const pSign = deltaPct >= 0 ? '+' : '';
      return `<div style="flex:1;text-align:center;padding:4px;background:var(--overlay-subtle);border-radius:var(--radius-sm)">
        <div style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">${escapeHtml(label)}</div>
        <div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-strong);color:${semanticText(color)}">${tSign}${deltaT.toFixed(1)}t</div>
        <div style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:${semanticText(color)}">${pSign}${deltaPct.toFixed(2)}%</div>
      </div>`;
    };

    const aumStr = f.aumUsd >= 1e9 ? `$${(f.aumUsd / 1e9).toFixed(1)}B` : f.aumUsd > 0 ? `$${(f.aumUsd / 1e6).toFixed(0)}M` : '--';
    const spark = f.sparkline90d.length > 1 ? miniSparkline(f.sparkline90d, f.changeM1Pct, 80, 20) : '';

    return `<div class="energy-tape-section" style="margin-top:10px">
      <div class="energy-section-title">Physical Flows (GLD)</div>
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px">
        <div>
          <span style="font-size:calc(var(--fs-lg) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-numeral)">${escapeHtml(f.tonnes.toFixed(1))} <span style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);font-weight:var(--fw-strong)">tonnes</span></span>
          <span style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);margin-left:6px">AUM ${escapeHtml(aumStr)}${f.nav > 0 ? ` • NAV $${f.nav.toFixed(2)}` : ''}</span>
        </div>
        ${spark}
      </div>
      <div style="display:flex;gap:4px;margin-top:4px">
        ${chip('1W', f.changeW1Tonnes, f.changeW1Pct)}
        ${chip('1M', f.changeM1Tonnes, f.changeM1Pct)}
        ${chip('1Y', f.changeY1Tonnes, f.changeY1Pct)}
      </div>
      <div style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);margin-top:4px;text-align:right">SPDR GLD • as of ${escapeHtml(f.asOfDate)}</div>
    </div>`;
  }

  private renderDrivers(d: GoldIntelligenceData): string {
    if (!d.drivers?.length) return '';
    const rows = d.drivers.map(dr => {
      const color = dr.changePct >= 0 ? 'var(--semantic-positive-text, var(--semantic-positive))' : 'var(--semantic-critical-text, var(--semantic-critical))';
      const corrColor = dr.correlation30d <= -0.3 ? 'var(--semantic-positive-text, var(--semantic-positive))' : dr.correlation30d >= 0.3 ? 'var(--semantic-critical-text, var(--semantic-critical))' : 'var(--text-dim)';
      return `<div style="display:flex;justify-content:space-between;align-items:center;padding:3px 0;font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1))">
        <span style="color:var(--text-dim)">${escapeHtml(dr.label)}</span>
        <span>
          <span style="font-weight:var(--fw-strong)">${escapeHtml(dr.value.toFixed(2))}</span>
          <span style="color:${semanticText(color)};margin-left:4px">${escapeHtml(fmtPct(dr.changePct, 2))}</span>
          <span style="color:${semanticText(corrColor)};margin-left:8px;font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1))">corr 30d ${dr.correlation30d >= 0 ? '+' : ''}${dr.correlation30d.toFixed(2)}</span>
        </span>
      </div>`;
    }).join('');
    return `<div class="energy-tape-section" style="margin-top:10px">
      <div class="energy-section-title">Drivers</div>
      ${rows}
    </div>`;
  }

  private render(d: GoldIntelligenceData): void {
    const html = [
      this.renderHeader(d),
      this.renderReturns(d),
      this.renderMetals(d),
      this.renderFx(d),
      this.renderPositioning(d),
      this.renderEtfFlows(d),
      this.renderCbReserves(d),
      this.renderDrivers(d),
    ].join('');
    this.setSafeContent(unsafeRawHtml(`<div style="padding:10px 0">${html}</div>`, 'legacy Panel.setContent() migration'));
  }
}

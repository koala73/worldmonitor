import { Panel } from './Panel';
import { createLazyClient, getRpcBaseUrl, rpcFetch } from '@/services/rpc-client';
import { MarketServiceClient } from '@/services/generated-rpc-clients';
import { t } from '@/services/i18n';
import { escapeHtml, unsafeRawHtml } from '@/utils/sanitize';
import { semanticText } from '@/utils/theme-colors';

const getMarketClient = createLazyClient(() => new MarketServiceClient(getRpcBaseUrl(), { fetch: rpcFetch }));

interface CotInstrumentData {
  name: string;
  code: string;
  reportDate: string;
  assetManagerLong: string;
  assetManagerShort: string;
  leveragedFundsLong: string;
  leveragedFundsShort: string;
  leveragedFundsAvailable: boolean;
  reportType: string;
  smallTraderLong: string;
  smallTraderShort: string;
  smallTraderAvailable: boolean;
  dealerLong: string;
  dealerShort: string;
  netPct: number;
}

function toNum(v: string | number): number {
  return typeof v === 'number' ? v : parseInt(String(v), 10) || 0;
}

function renderPositionBar(netPct: number, label: string): string {
  const clamped = Math.max(-100, Math.min(100, netPct));
  const halfWidth = Math.abs(clamped) / 100 * 50;
  const color = clamped >= 0 ? 'var(--semantic-positive)' : 'var(--semantic-critical)';
  const textColor = clamped >= 0 ? 'var(--semantic-positive-text, var(--semantic-positive))' : 'var(--semantic-critical-text, var(--semantic-critical))';
  const leftPct = clamped >= 0 ? 50 : 50 - halfWidth;
  const sign = clamped >= 0 ? '+' : '';
  return `
    <div style="margin:3px 0">
      <div style="display:flex;justify-content:space-between;font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);margin-bottom:2px">
        <span>${escapeHtml(label)}</span>
        <span style="color:${semanticText(textColor)};font-weight:var(--fw-strong)">${sign}${clamped.toFixed(1)}%</span>
      </div>
      <div style="position:relative;height:8px;background:var(--overlay-light);border-radius:0">
        <div style="position:absolute;top:0;bottom:0;left:50%;width:1px;background:var(--overlay-heavy)"></div>
        <div style="position:absolute;top:0;bottom:0;left:${leftPct.toFixed(2)}%;width:${halfWidth.toFixed(2)}%;background:${color};border-radius:0"></div>
      </div>
    </div>`;
}

function renderInstrument(item: CotInstrumentData): string {
  const levLong = toNum(item.leveragedFundsLong);
  const levShort = toNum(item.leveragedFundsShort);
  const smallLong = toNum(item.smallTraderLong);
  const smallShort = toNum(item.smallTraderShort);
  const amNetPct = item.netPct;
  const levNetPct = ((levLong - levShort) / Math.max(levLong + levShort, 1)) * 100;
  const smallNetPct = ((smallLong - smallShort) / Math.max(smallLong + smallShort, 1)) * 100;

  return `
    <div style="padding:8px 0;border-bottom:1px solid var(--overlay-light)">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
        <span style="font-size:calc(var(--fs-md) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-strong)">${escapeHtml(item.name)}</span>
        <span style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">${escapeHtml(item.code)}</span>
      </div>
      ${renderPositionBar(amNetPct, item.reportType === 'disaggregated' ? 'Managed Money' : 'Asset Managers')}
      ${item.leveragedFundsAvailable ? renderPositionBar(levNetPct, 'Leveraged Funds') : ''}
      ${item.smallTraderAvailable ? renderPositionBar(smallNetPct, 'Small Traders (non-reportable)') : ''}
    </div>`;
}

export class CotPositioningPanel extends Panel {
  private _hasData = false;

  constructor() {
    super({ id: 'cot-positioning', title: 'CFTC COT Positioning', showCount: false, infoTooltip: t('components.cotPositioning.infoTooltip') });
  }

  public async fetchData(): Promise<boolean> {
    this.showLoading();
    try {
      const client = getMarketClient();
      const resp = await client.getCotPositioning({});
      if (resp.unavailable || !resp.instruments || resp.instruments.length === 0) {
        if (!this._hasData) this.showError('COT data unavailable', () => void this.fetchData());
        return false;
      }
      this._hasData = true;
      this.render(resp.instruments as CotInstrumentData[], resp.reportDate ?? '');
      return true;
    } catch (e) {
      if (!this._hasData) this.showError(e instanceof Error ? e.message : 'Failed to load', () => void this.fetchData());
      return false;
    }
  }

  private render(instruments: CotInstrumentData[], reportDate: string): void {
    const rows = instruments.map(renderInstrument).join('');
    const hasSmallTraderData = instruments.some((item) => item.smallTraderAvailable);
    const smallTraderCaveat = hasSmallTraderData
      ? 'Small traders use the CFTC non-reportable residual category. This seed stores the latest weekly snapshot, not historical releases, so a retail trend line is not shown.'
      : 'Small-trader positioning is unavailable until the next CFTC seed refresh. No retail trend line is shown.';
    const dateFooter = reportDate
      ? `<div style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);margin-top:8px;text-align:right">Report date: ${escapeHtml(reportDate)}</div>`
      : '';
    const html = `
      <div style="padding:10px 0">
        ${rows}
        <div style="margin-top:8px;padding:7px 8px;border:1px solid var(--overlay-medium);border-radius:var(--radius-sm);color:var(--text-dim);font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));line-height:1.4">${escapeHtml(smallTraderCaveat)}</div>
        ${dateFooter}
      </div>`;
    this.setSafeContent(unsafeRawHtml(html, 'legacy Panel.setContent() migration'));
  }
}

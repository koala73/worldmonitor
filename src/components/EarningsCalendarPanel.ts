import { Panel } from './Panel';
import { createLazyClient, getRpcBaseUrl, rpcFetch } from '@/services/rpc-client';
import { MarketServiceClient } from '@/services/generated-rpc-clients';
import { addLocalDays, localCalendarDaysUntil, localYmd } from '@/utils/local-date';
import { t, getLocale } from '@/services/i18n';
import { escapeHtml, unsafeRawHtml } from '@/utils/sanitize';

const getMarketClient = createLazyClient(() => new MarketServiceClient(getRpcBaseUrl(), { fetch: rpcFetch }));

interface EarningsEntry {
  symbol: string;
  company: string;
  date: string;
  hour: string;
  epsEstimate: number | null;
  revenueEstimate: number | null;
  epsActual: number | null;
  revenueActual: number | null;
  hasActuals: boolean;
  surpriseDirection: string;
  revenueCurrency: string;
}

function fmtEps(v: number | null): string {
  if (v == null) return '';
  const sign = v >= 0 ? '+' : '';
  return `${sign}${v.toFixed(2)}`;
}

function fmtRevenue(v: number | null, currency: string): string {
  if (v == null || v <= 0) return '';
  let amount = String(v);
  if (v >= 1e12) amount = `${(v / 1e12).toFixed(1)}T`;
  else if (v >= 1e9) amount = `${(v / 1e9).toFixed(1)}B`;
  else if (v >= 1e6) amount = `${Math.round(v / 1e6)}M`;
  if (currency === 'USD') return `$${amount}`;
  return currency ? `${currency} ${amount}` : amount;
}

function surprisePct(actual: number | null, estimate: number | null): string {
  if (actual == null || estimate == null || estimate === 0) return '';
  const pct = ((actual - estimate) / Math.abs(estimate)) * 100;
  const sign = pct >= 0 ? '+' : '';
  return `${sign}${pct.toFixed(1)}%`;
}

function dateLabel(dateStr: string): string {
  const d = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(d.getTime())) return dateStr;
  const days = localCalendarDaysUntil(dateStr, new Date());
  const formatted = d.toLocaleDateString(getLocale(), { weekday: 'short', month: 'short', day: 'numeric' });
  if (days === 0) return t('components.earningsCalendar.today', { date: formatted });
  if (days === 1) return t('components.earningsCalendar.tomorrow', { date: formatted });
  return formatted.toLocaleUpperCase(getLocale()).replace(',', ' ·');
}

function renderEntry(e: EarningsEntry): string {
  const hourLabel = e.hour === 'bmo' ? 'BMO' : e.hour === 'amc' ? 'AMC' : e.hour ? e.hour.toUpperCase() : '';
  const hourStyle = e.hour === 'bmo'
    ? 'background:color-mix(in srgb, var(--semantic-positive) var(--tint), transparent);color:var(--semantic-positive-text, var(--semantic-positive))'
    : e.hour === 'amc'
      ? 'background:color-mix(in srgb, var(--semantic-info) var(--tint), transparent);color:var(--semantic-low-text, var(--semantic-info))'
      : 'background:var(--overlay-medium);color:var(--text-dim)';

  const revEstFmt = fmtRevenue(e.revenueEstimate, e.revenueCurrency);
  const revActFmt = fmtRevenue(e.revenueActual, e.revenueCurrency);
  const epsEstFmt = fmtEps(e.epsEstimate);
  const epsActFmt = fmtEps(e.epsActual);

  // EPS section: show actual+badge if reported, else estimate
  let epsHtml = '';
  if (e.hasActuals && epsActFmt) {
    const badgeStyle = e.surpriseDirection === 'beat'
      ? 'background:color-mix(in srgb, var(--semantic-positive) var(--tint), transparent);color:var(--semantic-positive-text, var(--semantic-positive))'
      : e.surpriseDirection === 'miss'
        ? 'background:color-mix(in srgb, var(--semantic-critical) var(--tint), transparent);color:var(--semantic-critical-text, var(--semantic-critical))'
        : 'background:var(--overlay-medium);color:var(--text-dim)';
    const badgeLabel = e.surpriseDirection === 'beat'
      ? t('components.earningsCalendar.surprise.beat')
      : e.surpriseDirection === 'miss'
        ? t('components.earningsCalendar.surprise.miss')
        : t('components.earningsCalendar.surprise.inLine');
    const pct = surprisePct(e.epsActual, e.epsEstimate);
    epsHtml = `
      <span style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-strong);color:var(--text)">${escapeHtml(t('components.earningsCalendar.epsActual', { value: epsActFmt }))}</span>
      <span style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-strong);padding:1px 4px;border-radius:var(--radius-sm);${badgeStyle}">${escapeHtml(badgeLabel)}${pct ? ` ${escapeHtml(pct)}` : ''}</span>`;
  } else if (epsEstFmt) {
    epsHtml = `<span style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">${escapeHtml(t('components.earningsCalendar.epsEstimate', { value: epsEstFmt }))}</span>`;
  }

  // Revenue section
  let revHtml = '';
  if (e.hasActuals && revActFmt) {
    revHtml = `<span style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">${escapeHtml(t('components.earningsCalendar.revenueActual', { value: revActFmt }))}</span>`;
  } else if (revEstFmt) {
    revHtml = `<span style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-muted)">${escapeHtml(t('components.earningsCalendar.revenueEstimate', { value: revEstFmt }))}</span>`;
  }

  return `
    <div style="display:flex;flex-direction:column;gap:3px;padding:6px 0;border-bottom:1px solid var(--overlay-light)">
      <div style="display:flex;align-items:center;gap:6px;min-width:0">
        ${hourLabel ? `<span style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-strong);padding:2px 5px;border-radius:var(--radius-sm);flex-shrink:0;${hourStyle};letter-spacing:0.04em">${escapeHtml(hourLabel)}</span>` : ''}
        <div style="flex:1;min-width:0;font-size:calc(var(--fs-md) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-strong);color:var(--text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis" title="${escapeHtml(e.company)}">${escapeHtml(e.company)}</div>
      </div>
      <div style="display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap;min-width:0">
        ${e.company === e.symbol ? '<span></span>' : `<span style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);letter-spacing:0.04em;flex-shrink:0">${escapeHtml(e.symbol)}</span>`}
        <div style="display:flex;align-items:center;justify-content:flex-end;gap:6px;flex-wrap:wrap;margin-left:auto">
          ${epsHtml ? `<span style="display:inline-flex;align-items:center;gap:5px">${epsHtml}</span>` : ''}
          ${revHtml ? `<span>${revHtml}</span>` : ''}
        </div>
      </div>
    </div>`;
}

function renderGroup(date: string, entries: EarningsEntry[], isFirst: boolean): string {
  const borderStyle = isFirst ? '' : 'border-top:1px solid var(--overlay-light);';
  return `
    <div style="${borderStyle}padding-top:${isFirst ? '0' : '10'}px;padding-bottom:2px">
      <div style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-strong);color:var(--text-dim);text-transform:uppercase;letter-spacing:var(--tracking-caps);padding:0 0 5px">${escapeHtml(dateLabel(date))}</div>
      ${entries.map(renderEntry).join('')}
    </div>`;
}

export class EarningsCalendarPanel extends Panel {
  private _hasData = false;

  constructor() {
    super({ id: 'earnings-calendar', title: t('components.earningsCalendar.title'), showCount: false, infoTooltip: t('components.earningsCalendar.infoTooltip') });
  }

  public async fetchData(): Promise<boolean> {
    this.showLoading();
    return this.refreshFromRpc();
  }

  private async refreshFromRpc(): Promise<boolean> {
    try {
      const client = getMarketClient();
      const today = new Date();
      const future = addLocalDays(today, 14);
      // Local-time day keys (see localYmd) — UTC slicing skewed the window.
      const fromDate = localYmd(today);
      const toDate = localYmd(future);
      const resp = await client.listEarningsCalendar({ fromDate, toDate });

      if (resp.unavailable || !resp.earnings?.length) {
        if (!this._hasData) this.showError(t('components.earningsCalendar.errors.noData'), () => void this.fetchData());
        return false;
      }

      this.render(resp.earnings as EarningsEntry[]);
      return true;
    } catch (e) {
      if (!this._hasData) this.showError(e instanceof Error ? e.message : t('components.earningsCalendar.errors.failedToLoad'), () => void this.fetchData());
      return false;
    }
  }

  private render(earnings: EarningsEntry[]): void {
    this._hasData = true;

    const grouped = new Map<string, EarningsEntry[]>();
    for (const e of earnings) {
      const key = e.date || 'Unknown';
      const arr = grouped.get(key);
      if (arr) arr.push(e);
      else grouped.set(key, [e]);
    }

    const sortedDates = [...grouped.keys()].sort();

    const html = `
      <div style="padding:0 14px 12px;">
        ${sortedDates.map((d, i) => renderGroup(d, grouped.get(d)!, i === 0)).join('')}
      </div>`;

    this.setSafeContent(unsafeRawHtml(html, 'legacy Panel.setContent() migration'));
  }
}

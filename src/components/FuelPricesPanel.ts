import { Panel } from './Panel';
import { getLocale, t } from '@/services/i18n';
import { escapeHtml, unsafeRawHtml } from '@/utils/sanitize';
import { ensureHydrated } from '@/services/bootstrap';
import { createLazyClient, getRpcBaseUrl, rpcFetch } from '@/services/rpc-client';

import type { ListFuelPricesResponse } from '@/generated/client/worldmonitor/economic/v1/service_client';
import { EconomicServiceClient } from '@/services/generated-rpc-clients';

const getEconomicClient = createLazyClient(() => new EconomicServiceClient(getRpcBaseUrl(), { fetch: rpcFetch }));

type Fuel = NonNullable<ListFuelPricesResponse['countries'][number]['gasoline']>;

const DAY_MS = 86_400_000;
const STALE_AFTER_DAYS = 31;

function observedLabel(fuel: Fuel, asOfMs: number): string {
  const observedMs = Date.parse(`${fuel.observedAt}T00:00:00Z`);
  if (!Number.isFinite(observedMs)) return '';
  const date = new Date(observedMs);
  const monthly = /monthly/i.test(fuel.grade);
  const periodEndMs = monthly ? Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0) : observedMs;
  const ageDays = Math.floor((asOfMs - periodEndMs) / DAY_MS);
  const stale = ageDays > STALE_AFTER_DAYS;
  const showYear = stale || date.getUTCFullYear() !== new Date(asOfMs).getUTCFullYear();
  const label = monthly
    ? t('components.fuelPrices.monthlyMean', { month: date.toLocaleDateString(getLocale(), { month: 'short', year: 'numeric', timeZone: 'UTC' }) })
    : date.toLocaleDateString(getLocale(), { month: 'short', day: 'numeric', year: showYear ? 'numeric' : undefined, timeZone: 'UTC' });
  if (!stale) return `<span class="gb-observed">${escapeHtml(label)}</span>`;
  return `<span class="gb-observed gb-observed-stale">${escapeHtml(t('components.fuelPrices.observedStale', { date: label, days: ageDays }))}</span>`;
}

export class FuelPricesPanel extends Panel {
  constructor() {
    super({ id: 'fuel-prices', title: t('panels.fuelPrices'), infoTooltip: t('components.fuelPrices.infoTooltip') });
  }

  public async fetchData(): Promise<void> {
    try {
      const hydrated = (await ensureHydrated('fuelPrices')) as ListFuelPricesResponse | undefined;
      if (hydrated?.countries?.length) {
        if (!this.element?.isConnected) return;
        this.renderIndex(hydrated);
        void getEconomicClient().listFuelPrices({}).then(data => {
          if (!this.element?.isConnected || !data.countries?.length) return;
          this.renderIndex(data);
        }).catch(() => {});
        return;
      }
      const data = await getEconomicClient().listFuelPrices({});
      if (!this.element?.isConnected) return;
      this.renderIndex(data);
    } catch (err) {
      if (this.isAbortError(err)) return;
      if (!this.element?.isConnected) return;
      this.showError(t('common.failedMarketData'), () => void this.fetchData());
    }
  }

  private renderIndex(data: ListFuelPricesResponse): void {
    if (!data.countries?.length) {
      this.showError(t('common.failedMarketData'), () => void this.fetchData());
      return;
    }

    const sorted = [...data.countries].sort((a, b) => {
      const aPrice = a.gasoline?.usdPrice ?? 0;
      const bPrice = b.gasoline?.usdPrice ?? 0;
      return bPrice - aPrice;
    });

    const cheapestGas = data.cheapestGasoline ?? '';
    const priceiestGas = data.mostExpensiveGasoline ?? '';
    const cheapestDsl = data.cheapestDiesel ?? '';
    const priciestDsl = data.mostExpensiveDiesel ?? '';

    const showWow = data.wowAvailable;
    const fetchedMs = Date.parse(data.fetchedAt);
    const asOfMs = Number.isFinite(fetchedMs) ? fetchedMs : Date.now();

    const rows = sorted.map(c => {
      const gas = c.gasoline;
      const dsl = c.diesel;

      function fuelCell(fuel: Fuel | undefined, cheapCode: string, priceyCode: string, code: string): string {
        if (!fuel?.usdPrice) return `<td class="gb-cell gb-na">N/A</td>`;
        const cls = code === cheapCode ? 'gb-cheapest' : code === priceyCode ? 'gb-priciest' : '';
        let wowStr = '';
        if (showWow && fuel.wowPct != null && fuel.wowPct !== 0) {
          const sign = fuel.wowPct >= 0 ? '▲' : '▼';
          const wowCls = fuel.wowPct >= 0 ? 'bm-wow-up' : 'bm-wow-down';
          wowStr = ` <span class="${wowCls}">${sign}${Math.abs(fuel.wowPct).toFixed(1)}%</span>`;
        }
        return `<td class="gb-cell ${cls}">$${fuel.usdPrice.toFixed(3)}${wowStr}${observedLabel(fuel, asOfMs)}</td>`;
      }

      return `<tr>
        <td class="gb-item-name">${escapeHtml(c.flag)} ${escapeHtml(c.name)}</td>
        ${fuelCell(gas, cheapestGas, priceiestGas, c.code)}
        ${fuelCell(dsl, cheapestDsl, priciestDsl, c.code)}
      </tr>`;
    }).join('');

    const updatedAt = data.fetchedAt ? new Date(data.fetchedAt).toLocaleDateString() : '';
    const countLabel = data.countryCount ? ` (${data.countryCount} ${t('components.fuelPrices.countries')})` : '';
    // English first paint has only en.shell.json, so English needs defaultValue.
    const unit = `<span class="gb-unit">${escapeHtml(t('components.fuelPrices.unit', { defaultValue: 'US$/L' }))}</span>`;

    const html = `
      <div class="gb-wrapper">
        <div class="gb-scroll table-scroll table-scroll-pinned-start" role="group" tabindex="0" aria-labelledby="${this.panelId}Title">
          <table class="wm-table gb-table">
            <thead><tr>
              <th scope="col" class="gb-item-col">${t('panels.fuelPricesCountry')}</th>
              <th scope="col" class="gb-cell">${t('panels.fuelPricesGasoline')}${unit}</th>
              <th scope="col" class="gb-cell">${t('panels.fuelPricesDiesel')}${unit}</th>
            </tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
        ${updatedAt ? `<div class="gb-updated">${t('components.status.updatedAt', { time: updatedAt })}${countLabel}</div>` : ''}
      </div>
    `;

    this.setSafeContent(unsafeRawHtml(html, 'legacy Panel.setContent() migration'));
  }
}

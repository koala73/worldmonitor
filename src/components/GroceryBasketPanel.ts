import { Panel } from './Panel';
import { t } from '@/services/i18n';
import { escapeHtml, unsafeRawHtml } from '@/utils/sanitize';
import { ensureHydrated } from '@/services/bootstrap';
import { createLazyClient, getRpcBaseUrl, rpcFetch } from '@/services/rpc-client';

import type { ListGroceryBasketPricesResponse } from '@/generated/client/worldmonitor/economic/v1/service_client';
import { EconomicServiceClient } from '@/services/generated-rpc-clients';

const getEconomicClient = createLazyClient(() => new EconomicServiceClient(getRpcBaseUrl(), { fetch: rpcFetch }));

// The seed includes its methodology version in both the bootstrap and RPC JSON.
type GroceryBasketSnapshot = ListGroceryBasketPricesResponse & { basketVersion?: number };

export class GroceryBasketPanel extends Panel {
  constructor() {
    super({ id: 'grocery-basket', title: t('panels.groceryBasket'), infoTooltip: t('components.groceryBasket.infoTooltip') });
  }

  public async fetchData(): Promise<void> {
    try {
      const hydrated = (await ensureHydrated('groceryBasket')) as GroceryBasketSnapshot | undefined;
      if (hydrated?.countries?.length) {
        if (!this.element?.isConnected) return;
        this.renderBasket(hydrated);
        void getEconomicClient().listGroceryBasketPrices({}).then(data => {
          if (!this.element?.isConnected || !data.countries?.length) return;
          this.renderBasket(data);
        }).catch(() => {});
        return;
      }
      const data = await getEconomicClient().listGroceryBasketPrices({});
      if (!this.element?.isConnected) return;
      this.renderBasket(data);
    } catch (err) {
      if (this.isAbortError(err)) return;
      if (!this.element?.isConnected) return;
      this.showError(t('common.failedMarketData'), () => void this.fetchData());
    }
  }

  private renderBasket(data: GroceryBasketSnapshot): void {
    if (!data.countries?.length) {
      this.showError(t('common.failedMarketData'), () => void this.fetchData());
      return;
    }

    const countries = data.countries;
    const itemIds = countries[0]?.items?.map(i => i.itemId) ?? [];
    const normalized = (data.basketVersion ?? 0) >= 3;

    const headerCells = countries.map(c =>
      `<th scope="col" class="gb-country-header" title="${escapeHtml(c.name)}">${escapeHtml(c.flag)}<br><span class="gb-country-name">${escapeHtml(c.name)}</span></th>`
    ).join('');

    const rows = itemIds.map(itemId => {
      const firstItem = countries[0]?.items?.find(i => i.itemId === itemId);
      // Per-item min/max USD: only countries with real data, type-safe filter
      const prices = countries
        .map(c => c.items?.find(i => i.itemId === itemId)?.usdPrice)
        .filter((p): p is number => p != null && p > 0);
      const rowMin = prices.length > 1 ? Math.min(...prices) : null;
      const rowMax = prices.length > 1 ? Math.max(...prices) : null;
      const eps = 0.001;

      const cells = countries.map(country => {
        const item = country.items?.find(i => i.itemId === itemId);
        if (!item?.available || !item.usdPrice || !item.localPrice) {
          return `<td class="gb-cell gb-na">—</td>`;
        }
        const isHigh = normalized && rowMax !== null && Math.abs(item.usdPrice - rowMax) < eps;
        const isLow = normalized && rowMin !== null && Math.abs(item.usdPrice - rowMin) < eps;
        const cls = isLow ? 'gb-cheapest' : isHigh ? 'gb-priciest' : '';
        return `<td class="gb-cell ${cls}">$${item.usdPrice.toFixed(2)}<span class="gb-local">${item.localPrice.toFixed(2)} ${escapeHtml(country.currency)}</span></td>`;
      }).join('');
      return `<tr><td class="gb-item-name">${escapeHtml(firstItem?.itemName ?? itemId)}<span class="gb-unit">${escapeHtml(firstItem?.unit ?? '')}</span></td>${cells}</tr>`;
    }).join('');

    const totalRow = `<tr class="gb-total-row"><td class="gb-item-name"><strong>Observed total</strong></td>${countries.map(c => {
      const found = c.items.filter(item => item.available && item.usdPrice > 0).length;
      const complete = normalized && found === itemIds.length && found > 0;
      const isLow = complete && c.code === data.cheapestCountry;
      const isHigh = complete && c.code === data.mostExpensiveCountry;
      const cls = isLow ? 'gb-cheapest' : isHigh ? 'gb-priciest' : '';
      let wowBadge = '';
      if (complete && data.wowAvailable && c.wowPct != null) {
        const sign = c.wowPct >= 0 ? '▲' : '▼';
        const wowCls = c.wowPct >= 0 ? 'bm-wow-up' : 'bm-wow-down';
        wowBadge = `<span class="gb-wow ${wowCls}">${sign}${Math.abs(c.wowPct).toFixed(1)}%</span>`;
      }
      const total = found > 0 ? `$${c.totalUsd.toFixed(2)}` : '—';
      return `<td class="gb-cell gb-total ${cls}"><strong>${total}</strong><span class="gb-local">${found}/${itemIds.length}</span>${wowBadge}</td>`;
    }).join('')}</tr>`;

    let wowSummary = '';
    if (normalized && data.wowAvailable && data.wowAvgPct !== undefined) {
      const avg = data.wowAvgPct;
      const sign = avg >= 0 ? '▲' : '▼';
      const cls = avg >= 0 ? 'bm-wow-up' : 'bm-wow-down';
      wowSummary = `<div class="bm-wow-summary">Basket avg: <span class="${cls}">${sign}${Math.abs(avg).toFixed(1)}% WoW</span></div>`;
    }

    const updatedAt = data.fetchedAt ? new Date(data.fetchedAt).toLocaleDateString() : '';
    const coverageNote = normalized
      ? 'Rankings and WoW use full baskets.'
      : 'Awaiting standardized basket prices.';

    const html = `
      <div class="gb-wrapper">
        <div class="bm-wow-summary">${coverageNote}</div>
        ${wowSummary}
        <div class="gb-scroll table-scroll table-scroll-pinned-start" role="group" tabindex="0" aria-labelledby="${this.panelId}Title">
          <table class="wm-table gb-table">
            <thead><tr><th scope="col" class="gb-item-col">${t('panels.groceryItem')}</th>${headerCells}</tr></thead>
            <tbody>${rows}${totalRow}</tbody>
          </table>
        </div>
        ${updatedAt ? `<div class="gb-updated">${t('components.status.updatedAt', { time: updatedAt })}</div>` : ''}
      </div>
    `;

    this.setSafeContent(unsafeRawHtml(html, 'legacy Panel.setContent() migration'));
  }
}

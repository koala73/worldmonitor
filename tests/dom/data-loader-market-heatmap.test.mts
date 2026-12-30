import { expect, it, vi } from 'vitest';
import type { AppContext } from '@/app/app-context';
import { DataLoaderManager } from '@/app/data-loader';
import * as bootstrap from '@/services/bootstrap';
import * as market from '@/services/market';

const partial = { sectors: [{ symbol: 'XLK', name: 'Technology', change: 1 }] };
const complete = { ...partial, valuations: {} };
const snapshots = { missing: undefined, partial, complete };
const live = {
  sectors: [{ ...partial.sectors[0]!, change: 2 }],
  valuations: { XLK: { pe: 25 } },
  valuationCoverage: { staleValuationSymbols: ['XLK'] },
};

it.each([
  { state: 'disabled', hydration: 'missing', fetch: false },
  { state: 'disabled', hydration: 'partial', fetch: false },
  { state: 'disabled', hydration: 'complete', fetch: false },
  { state: 'enabled before mount', hydration: 'missing', fetch: true },
  { state: 'mounted but hidden', hydration: 'missing', fetch: true },
  { state: 'mounted but hidden', hydration: 'partial', fetch: true },
  { state: 'mounted but hidden', hydration: 'complete', fetch: false },
] as const)('loads markets with the heatmap $state and $hydration hydration', async ({ state, hydration, fetch }) => {
  const heatmap = state === 'mounted but hidden'
    ? { isVisibleToUser: () => false, renderHeatmap: vi.fn(), updateValuations: vi.fn() }
    : undefined;
  const ctx = {
    panelSettings: { heatmap: { enabled: state === 'enabled before mount' } },
    panels: { heatmap, 'economic-correlation': {} },
  } as unknown as AppContext;
  const loader = new DataLoaderManager(ctx, { renderCriticalBanner: vi.fn(), refreshOpenCountryBrief: vi.fn() });
  vi.spyOn(bootstrap, 'getHydratedData').mockImplementation(key => key === 'sectors' ? snapshots[hydration] : undefined);
  const warm = vi.spyOn(market, 'warmSectorCache').mockImplementation(() => {});
  const requests: string[] = [];
  vi.spyOn(market, 'fetchMultipleStocks').mockImplementation(async () => {
    requests.push('stocks');
    return { data: [] };
  });
  const fetchSectors = vi.spyOn(market, 'fetchSectors').mockImplementation(async () => {
    requests.push('sectors');
    return live;
  });
  vi.spyOn(market, 'fetchCommodityQuotes').mockImplementation(async () => {
    requests.push('commodities');
    return { data: [] };
  });
  vi.spyOn(market, 'fetchCrypto').mockImplementation(async () => {
    requests.push('crypto');
    return [];
  });

  await loader.loadMarkets();

  expect(requests).toEqual(['stocks', ...(fetch ? ['sectors'] : []), 'commodities', 'crypto']);
  expect(warm.mock.calls).toEqual(hydration === 'complete' ? [[complete]] : []);
  if (heatmap) {
    if (hydration === 'partial') expect(heatmap.renderHeatmap).toHaveBeenCalledBefore(fetchSectors);
    const changes = heatmap.renderHeatmap.mock.calls.map(([items]) => items[0].change);
    expect(changes).toEqual({ complete: [1], partial: [1, 2], missing: [2] }[hydration]);
    expect(heatmap.updateValuations.mock.calls).toEqual(hydration === 'complete' ? [[{}, []]] : [[live.valuations, ['XLK']]]);
  }
});

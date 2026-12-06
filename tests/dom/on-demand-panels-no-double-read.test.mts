/**
 * Panels whose data moved to the on-demand bootstrap tier read it with
 * `ensureHydrated`, which is a network request of its own (the per-key public
 * bootstrap URL, cached at the CDN within the key's freshness budget). A
 * successful read must not be followed by the panel's RPC for the same
 * dataset: that doubled each panel open to two requests. The RPC remains the
 * fallback when nothing is published.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { initTestI18n } from './helpers/i18n.mts';

const { published, tierHydrated, rpcCalls } = vi.hoisted(() => ({
  published: { current: undefined as unknown },
  tierHydrated: new Map<string, unknown>(),
  rpcCalls: [] as string[],
}));

vi.mock('@/services/bootstrap', () => ({
  getHydratedData: (key: string) => tierHydrated.get(key),
  ensureHydrated: async () => published.current,
}));

vi.mock('@/services/generated-rpc-clients', () => {
  // Every client records each RPC it is asked to make and answers empty.
  // A plain constructor function, since `new` returns the object it returns.
  function recordingClient(): object {
    return new Proxy({}, {
      get: (_target, method) => (typeof method === 'string'
        ? async () => { rpcCalls.push(method); return {}; }
        : undefined),
    });
  }
  return {
    EconomicServiceClient: recordingClient,
    ClimateServiceClient: recordingClient,
    MarketServiceClient: recordingClient,
    NewsServiceClient: recordingClient,
  };
});

interface Case {
  name: string;
  rpc: string;
  data: unknown;
  load: () => Promise<{ getElement(): HTMLElement; fetchData(): Promise<unknown> }>;
}

const CASES: Case[] = [
  {
    name: 'BigMacPanel', rpc: 'listBigMacPrices',
    data: { countries: [{ code: 'US', name: 'United States', usdPrice: 5.69 }] },
    load: async () => new (await import('@/components/BigMacPanel')).BigMacPanel(),
  },
  {
    name: 'ClimateNewsPanel', rpc: 'listClimateNews',
    data: { items: [{ id: '1', title: 'Heat record', url: 'https://example.test/a', source: 'Test', publishedAt: 1 }] },
    load: async () => new (await import('@/components/ClimateNewsPanel')).ClimateNewsPanel(),
  },
  {
    name: 'FuelPricesPanel', rpc: 'listFuelPrices',
    data: { countries: [{ code: 'US', name: 'United States', currency: 'USD', flag: '', fxRate: 1 }] },
    load: async () => new (await import('@/components/FuelPricesPanel')).FuelPricesPanel(),
  },
  {
    name: 'GroceryBasketPanel', rpc: 'listGroceryBasketPrices',
    data: { countries: [{ code: 'US', name: 'United States', currency: 'USD', flag: '', items: [] }] },
    load: async () => new (await import('@/components/GroceryBasketPanel')).GroceryBasketPanel(),
  },
  {
    name: 'EnergyCrisisPanel', rpc: 'getEnergyCrisisPolicies',
    data: { policies: [{ country: 'DE', countryCode: 'DE', category: 'subsidy', measure: 'Cap', status: 'active' }] },
    load: async () => new (await import('@/components/EnergyCrisisPanel')).EnergyCrisisPanel(),
  },
  {
    name: 'FaoFoodPriceIndexPanel', rpc: 'getFaoFoodPriceIndex',
    data: {
      points: [
        { date: '2026-09', ffpi: 126.4, meat: 1, dairy: 1, cereals: 1, oils: 1, sugar: 1 },
        { date: '2026-10', ffpi: 127.1, meat: 1, dairy: 1, cereals: 1, oils: 1, sugar: 1 },
      ],
      currentFfpi: 127.1, momPct: 0.6, yoyPct: 2.1,
    },
    load: async () => new (await import('@/components/FaoFoodPriceIndexPanel')).FaoFoodPriceIndexPanel(),
  },
  {
    name: 'PositioningPanel', rpc: 'getHyperliquidFlow',
    data: {
      assets: [{ symbol: 'BTC', display: 'BTC', group: 'crypto', funding: 0.0001, composite: 10, sparkOi: [100, 105] }],
      warmup: false,
    },
    load: async () => new (await import('@/components/PositioningPanel')).PositioningPanel(),
  },
];

describe('on-demand panels read their published snapshot once', () => {
  beforeAll(async () => { await initTestI18n(); });
  beforeEach(() => {
    rpcCalls.length = 0;
    tierHydrated.clear();
  });
  afterEach(() => {
    published.current = undefined;
    tierHydrated.clear();
    document.body.innerHTML = '';
  });

  for (const { name, rpc, data, load } of CASES) {
    it(`${name} does not call ${rpc} after a successful on-demand read`, async () => {
      published.current = data;
      const panel = await load();
      document.body.appendChild(panel.getElement());
      await panel.fetchData();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(rpcCalls.filter((m) => m === rpc)).toEqual([]);
    });

    it(`${name} falls back to ${rpc} when nothing is published`, async () => {
      const panel = await load();
      document.body.appendChild(panel.getElement());
      await panel.fetchData();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(rpcCalls.filter((m) => m === rpc)).toEqual([rpc]);
    });
  }

  it('PositioningPanel also skips getHyperliquidFlow on scheduled refreshes when published data is available', async () => {
    published.current = {
      assets: [{ symbol: 'BTC', display: 'BTC', group: 'crypto', funding: 0.0001, composite: 10, sparkOi: [100, 105] }],
      warmup: false,
    };
    const panel = new (await import('@/components/PositioningPanel')).PositioningPanel();
    document.body.appendChild(panel.getElement());
    await panel.fetchData();
    await panel.fetchData();
    expect(rpcCalls.filter((m) => m === 'getHyperliquidFlow')).toEqual([]);
  });

  it('FSIPanel uses ensureHydrated(euFsi) without calling getEuFsi and falls back when absent', async () => {
    const usFsi = {
      unavailable: false,
      headerMetrics: {
        fsi: { value: 1.42, label: 'Low Stress', hygPrice: 80.1, tltPrice: 88.4, asOf: Date.UTC(2026, 10, 21) },
        vix: { value: 16.2 },
        hySpread: { value: 3.1 },
      },
    };
    tierHydrated.set('fearGreedIndex', usFsi);
    published.current = {
      unavailable: false,
      latestValue: 0.18,
      latestDate: '2026-11-20',
      series: [{ date: '2026-11-20', value: 0.18 }],
    };
    const { FSIPanel } = await import('@/components/FSIPanel');
    const panel = new FSIPanel();
    document.body.appendChild(panel.getElement());
    await panel.fetchData();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(rpcCalls.filter((m) => m === 'getEuFsi')).toEqual([]);
    expect(panel.getElement().textContent).toContain('0.18');

    published.current = undefined;
    tierHydrated.set('fearGreedIndex', usFsi);
    await panel.fetchData();
    expect(rpcCalls.filter((m) => m === 'getEuFsi')).toEqual(['getEuFsi']);
  });
});

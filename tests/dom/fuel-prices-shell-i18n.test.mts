import { beforeAll, describe, expect, it, vi } from 'vitest';

import { i18nEngine } from '@/services/i18n';
import enShell from '@/locales/en.shell.json';

const { fuelData } = vi.hoisted(() => ({ fuelData: { current: null as unknown } }));

vi.mock('@/services/bootstrap', () => ({
  getHydratedData: () => fuelData.current,
  ensureHydrated: async () => fuelData.current,
}));
vi.mock('@/services/generated-rpc-clients', () => ({
  EconomicServiceClient: class { listFuelPrices = async () => fuelData.current; },
}));

import { FuelPricesPanel } from '@/components/FuelPricesPanel';

// English first paint loads only en.shell.json; hydrated fuel data can render
// before the full catalogue arrives (#11877 review).
beforeAll(() => {
  i18nEngine.init({ lng: 'en', fallbackLng: 'en', resources: { en: enShell as Record<string, unknown> } });
});

describe('FuelPricesPanel before the full English catalogue loads', () => {
  it('labels the price columns US$/L, not with the raw key', async () => {
    const price = { usdPrice: 1.2, localPrice: 1.2, grade: 'Regular', source: 'test', available: true, wowPct: 0, observedAt: '2026-11-17' };
    fuelData.current = {
      fetchedAt: '2026-11-24T06:00:00.000Z',
      countries: [{ code: 'US', name: 'United States', currency: 'USD', flag: '', fxRate: 1, gasoline: price, diesel: price }],
      cheapestGasoline: 'US', mostExpensiveGasoline: 'US', cheapestDiesel: 'US', mostExpensiveDiesel: 'US',
      wowAvailable: false, prevFetchedAt: '', sourceCount: 1, countryCount: 1,
    };
    vi.useFakeTimers();
    const panel = new FuelPricesPanel();
    document.body.appendChild(panel.getElement());
    await panel.fetchData();
    await vi.runAllTimersAsync();
    vi.useRealTimers();
    const units = [...panel.getElement().querySelectorAll('thead .gb-unit')].map(el => el.textContent);
    expect(units).toEqual(['US$/L', 'US$/L']);
  });
});

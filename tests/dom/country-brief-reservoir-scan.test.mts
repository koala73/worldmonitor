import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { CountryDeepDivePanel } from '@/components/CountryDeepDivePanel';
import type { ReservoirLevel } from '@/services/climate';
import { initTestI18n } from './helpers/i18n.mts';

const { scan } = vi.hoisted(() => ({ scan: vi.fn(async () => null) }));
vi.mock('@/services/climate/reservoir-context-loader', () => ({ loadReservoirNextPasses: scan }));

beforeAll(async () => { await initTestI18n(); });
afterEach(() => {
  document.getElementById('deep-dive-close')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  document.getElementById('country-deep-dive-panel')?.remove();
});

const gerd: ReservoirLevel = {
  id: 'gerd', name: 'GERD', country: 'ET', riparians: ['ET'], river: 'Blue Nile', lat: 11.2, lon: 35.1, tags: [], why: '',
  latest: null, prevDate: null, changePrevM: null, change30dM: null, change90dM: null, change365dM: null,
  seasonalAnomalyM: null, seasonalZ: null, recordMinM: null, recordMaxM: null, recordStart: null,
  percentOfRange: null, recordLow: false, recordHigh: false, status: 'no_recent_data', series: [],
};

describe('country brief reservoir next-pass scan', () => {
  it('starts only for a country that has reservoirs, including one opened after a country without', async () => {
    const panel = new CountryDeepDivePanel();
    panel.show('Germany', 'DE', null, null);
    panel.updateReservoirContext('DE', []);
    // The loader is imported lazily; give a wrongly started scan time to reach it.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(scan).not.toHaveBeenCalled();

    panel.show('Ethiopia', 'ET', null, null);
    panel.updateReservoirContext('ET', [gerd]);
    await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(1));
  });
});

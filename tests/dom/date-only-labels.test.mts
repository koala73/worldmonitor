/**
 * Dates that name a day and no time ("2026-11-25") must show that day to every
 * viewer. `new Date('2026-11-25')` is midnight UTC, so a label formatted in the
 * viewer's zone read "Nov 24" everywhere west of UTC.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { initTestI18n } from './helpers/i18n.mts';

const { hydrated } = vi.hoisted(() => ({ hydrated: new Map<string, unknown>() }));

vi.mock('@/config', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/config')>(),
  SITE_VARIANT: 'tech',
}));
vi.mock('@/services/bootstrap', () => ({
  getHydratedData: (key: string) => hydrated.get(key),
  ensureHydrated: async (key: string) => hydrated.get(key),
}));
vi.mock('@/services/generated-rpc-clients', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/generated-rpc-clients')>(),
  MarketServiceClient: class { getFearGreedIndex = async () => ({ unavailable: true }); },
  EconomicServiceClient: class { getEuFsi = async () => ({ unavailable: true }); },
  MilitaryServiceClient: class {
    listDefensePatents = async () => ({
      patents: [{
        patentId: 'US20260197796A1', title: 'Satellite communication method', date: '2026-11-25',
        assignee: 'Raytheon Company', cpcCode: 'H04B', cpcDesc: '', abstract: '', url: '',
      }],
      total: 1,
      fetchedAt: '',
    });
  },
}));

import { SearchManager } from '@/app/search-manager';
import { DefensePatentsPanel } from '@/components/DefensePatentsPanel';
import { FSIPanel } from '@/components/FSIPanel';

const originalTz = process.env.TZ;
beforeAll(initTestI18n);
afterEach(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
  hydrated.clear();
  document.body.innerHTML = '';
});

/** The subtitle Cmd+K shows for one tech event. */
function techEventSubtitle(startDate: string): string {
  const sources = new Map<string, Array<{ subtitle: string }>>();
  SearchManager.prototype.updateSearchIndex.call({
    ctx: {
      searchModal: { registerSource: (type: string, items: Array<{ subtitle: string }>) => { sources.set(type, items); } },
      allNews: [],
      latestPredictions: [],
      latestTechEvents: [{ id: 'expo', title: 'Expo', location: 'San Francisco', startDate }],
    },
    headlineHistory: { onLoadedNewsChange: () => {} },
    syncPanelSearchIndex: () => {},
    buildCountrySearchItems: () => [],
    buildMarketSearchItems: () => [],
  } as unknown as SearchManager);
  return sources.get('techevent')![0]!.subtitle;
}

describe.each(['America/Los_Angeles', 'UTC', 'Asia/Tokyo'])('a date without a time, seen from %s', (timeZone) => {
  it('keeps its day on a tech event search result', () => {
    process.env.TZ = timeZone;
    expect(techEventSubtitle('2026-11-25')).toBe('San Francisco • Nov 25, 2026');
  });

  it('keeps its day on a defense patent', async () => {
    process.env.TZ = timeZone;
    const panel = new DefensePatentsPanel();
    document.body.append(panel.getElement());
    await vi.waitFor(() => {
      expect(panel.getElement().querySelector('.patent-date')?.textContent).toBe('Nov 25, 2026');
    });
    panel.destroy();
  });

  it('keeps its day on the euro area stress reading', async () => {
    process.env.TZ = timeZone;
    // The panel draws the euro area reading only below a US one.
    hydrated.set('fearGreedIndex', {
      unavailable: false,
      headerMetrics: { fsi: { value: 1.42, label: 'Low Stress', hygPrice: 80.1, tltPrice: 88.4, asOf: null }, vix: { value: 16.2 }, hySpread: { value: 3.1 } },
    });
    hydrated.set('euFsi', { latestValue: 0.0312, latestDate: '2026-11-25', label: 'Low', history: [], unavailable: false });
    const panel = new FSIPanel();
    document.body.append(panel.getElement());
    await panel.fetchData();
    await vi.waitFor(() => {
      expect(panel.getElement().textContent).toContain('Nov 25, 2026');
    });
    panel.destroy();
  });
});

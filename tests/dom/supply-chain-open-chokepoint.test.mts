import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GetChokepointStatusResponse } from '@/generated/client/worldmonitor/supply_chain/v1/service_client';

vi.mock('@/services/supply-chain', () => ({
  fetchBypassOptions: async () => ({ options: [] }),
  fetchChokepointHistory: async () => ({ history: [] }),
}));

import { SupplyChainPanel } from '@/components/SupplyChainPanel';
import { initTestI18n } from './helpers/i18n.mts';

function makeResponse(overrides?: {
  hormuzTodayAvailable?: boolean;
  hormuzTodayTotal?: number;
  hormuzOfficialLatestDate?: string;
}): GetChokepointStatusResponse {
  return {
    chokepoints: [
      {
        id: 'hormuz_strait',
        name: 'Strait of Hormuz',
        status: 'red',
        activeWarnings: 3,
        aisDisruptions: 4,
        navigationalWarningsAvailable: true,
        aisSnapshotAvailable: true,
        affectedRoutes: ['Gulf-Asia Oil'],
        description: 'Elevated maritime warnings',
        directions: ['inbound', 'outbound'],
        disruptionScore: 82,
        transitSummary: {
          dataAvailable: true,
          todayCountsAvailable: overrides?.hormuzTodayAvailable ?? false,
          todayTotal: overrides?.hormuzTodayTotal ?? 0,
          wowChangePct: -18.5,
          officialLatestDate: overrides?.hormuzOfficialLatestDate ?? '2026-11-22',
          officialLatestTotal: 28,
          officialAvg7d: 31,
          baselineAvgDaily: 52,
          baselineFrom: '2024-01-01',
          baselineTo: '2024-12-31',
        },
        flowEstimate: {
          currentMbd: 14.2,
          baselineMbd: 20.5,
          flowRatio: 0.693,
          disrupted: true,
          hazardAlertLevel: 'RED',
          hazardAlertName: 'Maritime security alert',
          latestDate: '2026-11-21',
        },
      },
      {
        id: 'suez',
        name: 'Suez Canal',
        status: 'yellow',
        activeWarnings: 1,
        aisDisruptions: 1,
        navigationalWarningsAvailable: true,
        aisSnapshotAvailable: true,
        affectedRoutes: ['Asia-Europe'],
        description: 'Moderate congestion',
        directions: ['northbound', 'southbound'],
        disruptionScore: 35,
        transitSummary: {
          dataAvailable: true,
          todayCountsAvailable: true,
          todayTotal: 42,
          wowChangePct: -4.0,
          officialLatestDate: '2026-11-22',
          officialLatestTotal: 42,
          baselineAvgDaily: 50,
          baselineFrom: '2024-01-01',
          baselineTo: '2024-12-31',
        },
        flowEstimate: {
          currentMbd: 6.8,
          baselineMbd: 7.5,
          flowRatio: 0.907,
          disrupted: false,
          hazardAlertLevel: '',
          hazardAlertName: '',
          latestDate: '2026-11-21',
        },
      },
    ],
    fetchedAt: '2026-11-25T04:19:10.309Z',
    upstreamUnavailable: false,
  } as unknown as GetChokepointStatusResponse;
}

beforeAll(async () => {
  await initTestI18n();
});

beforeEach(() => {
  document.body.replaceChildren();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-25T06:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('SupplyChainPanel.openChokepoint and id keying', () => {
  it('keys cards by chokepoint id and opens the matching card from another tab', async () => {
    const panel = new SupplyChainPanel();
    document.body.append(panel.getElement());
    panel.updateChokepointStatus(makeResponse());
    await vi.advanceTimersByTimeAsync(151);

    // Switch away to shipping tab first.
    panel.getElement().querySelector<HTMLButtonElement>('[data-tab="shipping"]')!.click();
    await vi.advanceTimersByTimeAsync(151);
    expect(panel.getElement().querySelector('[data-tab="shipping"]')?.classList.contains('active')).toBe(true);

    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;

    panel.openChokepoint('hormuz_strait');

    expect(panel.getElement().querySelector('[data-tab="chokepoints"]')?.classList.contains('active')).toBe(true);
    const card = panel.getElement().querySelector<HTMLElement>('.trade-restriction-card[data-cp-id="hormuz_strait"]');
    expect(card).not.toBeNull();
    expect(card?.classList.contains('expanded')).toBe(true);
    expect(card?.querySelector('.trade-restriction-header')?.getAttribute('aria-expanded')).toBe('true');
    expect(scrollSpy).toHaveBeenCalled();
    panel.destroy();
  });

  it('expands and scrolls when openChokepoint is called before data arrives', async () => {
    const panel = new SupplyChainPanel();
    document.body.append(panel.getElement());
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;

    panel.openChokepoint('suez');
    panel.updateChokepointStatus(makeResponse());
    await vi.advanceTimersByTimeAsync(151);

    const card = panel.getElement().querySelector<HTMLElement>('.trade-restriction-card[data-cp-id="suez"]');
    expect(card?.classList.contains('expanded')).toBe(true);
    expect(scrollSpy).toHaveBeenCalled();
    panel.destroy();
  });

  it('resolves a chokepoint name passed to openChokepoint to the canonical id', async () => {
    const panel = new SupplyChainPanel();
    document.body.append(panel.getElement());
    panel.updateChokepointStatus(makeResponse());
    await vi.advanceTimersByTimeAsync(151);

    panel.openChokepoint('Strait of Hormuz');
    const card = panel.getElement().querySelector<HTMLElement>('.trade-restriction-card[data-cp-id="hormuz_strait"]');
    expect(card?.classList.contains('expanded')).toBe(true);
    panel.destroy();
  });

  it('orders the three expanded facts, keeps warning dates off traffic dates, and distinguishes PortWatch, unavailable, and measured zero counts', async () => {
    const portwatchPanel = new SupplyChainPanel();
    document.body.append(portwatchPanel.getElement());
    portwatchPanel.updateChokepointStatus(makeResponse({ hormuzTodayAvailable: false, hormuzTodayTotal: 0 }));
    await vi.advanceTimersByTimeAsync(151);
    portwatchPanel.openChokepoint('hormuz_strait');

    const portwatchFacts = [...portwatchPanel.getElement().querySelectorAll<HTMLElement>('[data-cp-id="hormuz_strait"] [data-sc-fact]')];
    expect(portwatchFacts.map((el) => el.dataset.scFact)).toEqual(['warning', 'traffic', 'coverage']);
    expect(portwatchFacts[0]!.textContent).toContain('Maritime security alert');
    expect(portwatchFacts[0]!.textContent).toContain('Nov 25');
    expect(portwatchFacts[0]!.textContent).not.toContain('Nov 21');
    expect(portwatchFacts[1]!.textContent).toContain('28 vessels (Nov 22)');
    expect(portwatchFacts[1]!.textContent).not.toContain('Transit count unavailable');
    expect(portwatchFacts[1]!.textContent).toContain('14.2 mb/d');
    expect(portwatchFacts[2]!.textContent).toContain('Nov 22');
    portwatchPanel.destroy();

    const unavailablePanel = new SupplyChainPanel();
    document.body.append(unavailablePanel.getElement());
    unavailablePanel.updateChokepointStatus(makeResponse({
      hormuzTodayAvailable: false,
      hormuzTodayTotal: 0,
      hormuzOfficialLatestDate: '',
    }));
    await vi.advanceTimersByTimeAsync(151);
    unavailablePanel.openChokepoint('hormuz_strait');

    const unavailableFacts = [...unavailablePanel.getElement().querySelectorAll<HTMLElement>('[data-cp-id="hormuz_strait"] [data-sc-fact]')];
    expect(unavailableFacts[1]!.textContent).toContain('Transit count unavailable');
    expect(unavailableFacts[1]!.textContent).not.toContain('0 vessels');
    unavailablePanel.destroy();

    const measuredZeroPanel = new SupplyChainPanel();
    document.body.append(measuredZeroPanel.getElement());
    measuredZeroPanel.updateChokepointStatus(makeResponse({ hormuzTodayAvailable: true, hormuzTodayTotal: 0 }));
    await vi.advanceTimersByTimeAsync(151);
    measuredZeroPanel.openChokepoint('hormuz_strait');

    const zeroFacts = [...measuredZeroPanel.getElement().querySelectorAll<HTMLElement>('[data-cp-id="hormuz_strait"] [data-sc-fact]')];
    expect(zeroFacts[1]!.textContent).toContain('0 vessels');
    expect(zeroFacts[1]!.textContent).not.toContain('Transit count unavailable');
    measuredZeroPanel.destroy();
  });
});

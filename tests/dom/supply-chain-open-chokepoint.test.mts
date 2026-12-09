import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GetChokepointStatusResponse } from '@/generated/client/worldmonitor/supply_chain/v1/service_client';

vi.mock('@/services/supply-chain', () => ({
  fetchBypassOptions: async () => ({ options: [] }),
  fetchChokepointHistory: async () => ({ history: [] }),
}));

import { SupplyChainPanel } from '@/components/SupplyChainPanel';
import { i18nEngine } from '@/services/i18n';
import en from '@/locales/en.json';
import fr from '@/locales/fr.json';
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

const originalScrollIntoView = Element.prototype.scrollIntoView;

afterEach(() => {
  Element.prototype.scrollIntoView = originalScrollIntoView;
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function spyOnScrolls(): HTMLElement[] {
  const scrolled: HTMLElement[] = [];
  Element.prototype.scrollIntoView = function (this: HTMLElement) { scrolled.push(this); };
  return scrolled;
}

function hormuzHeader(panel: SupplyChainPanel): HTMLElement | null {
  return panel.getElement().querySelector<HTMLElement>('[data-cp-id="hormuz_strait"] .trade-restriction-header');
}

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

  it('renders the expanded-fact labels and fallbacks in the reader\'s language', async () => {
    // A non-English catalog, so a label hardcoded back to English cannot match by accident.
    i18nEngine.addResourceBundle('fr', fr as Record<string, unknown>, true, true);
    i18nEngine.changeLanguage('fr');
    const panel = new SupplyChainPanel();
    try {
      document.body.append(panel.getElement());
      const partial = makeResponse({ hormuzTodayAvailable: false, hormuzTodayTotal: 0, hormuzOfficialLatestDate: '' });
      const hormuz = partial.chokepoints[0]!;
      hormuz.navigationalWarningsAvailable = false;
      hormuz.flowEstimate = undefined;
      partial.fetchedAt = '' as never;
      panel.updateChokepointStatus(partial);
      await vi.advanceTimersByTimeAsync(151);
      panel.openChokepoint('hormuz_strait');

      const frSc = fr.components.supplyChain;
      const enSc = en.components.supplyChain;
      const keys = ['factWarning', 'factTraffic', 'factCoverage', 'warningsUnavailable', 'transitCountUnavailable', 'coverageTimeUnavailable', 'partialCoverage'] as const;
      for (const key of keys) expect(frSc[key], key).not.toBe(enSc[key]);

      const facts = [...panel.getElement().querySelectorAll<HTMLElement>('[data-cp-id="hormuz_strait"] [data-sc-fact]')];
      expect(facts.map((el) => el.querySelector('dt')?.textContent)).toEqual([frSc.factWarning, frSc.factTraffic, frSc.factCoverage]);
      expect(facts[0]!.querySelector('dd')?.textContent).toBe(frSc.warningsUnavailable);
      expect(facts[1]!.querySelector('dd')?.textContent).toContain(frSc.transitCountUnavailable);
      expect(facts[2]!.querySelector('dd')?.textContent).toBe(`${frSc.coverageTimeUnavailable} (${frSc.partialCoverage})`);
    } finally {
      panel.destroy();
      i18nEngine.changeLanguage('en');
    }
  });
});

describe('SupplyChainPanel queued open before data', () => {
  it('focuses and scrolls to the card when data lands while the reader is still waiting', async () => {
    const panel = new SupplyChainPanel();
    document.body.append(panel.getElement());
    const scrolled = spyOnScrolls();

    panel.openChokepoint('hormuz_strait');
    await vi.advanceTimersByTimeAsync(2_000);
    panel.updateChokepointStatus(makeResponse());
    await vi.advanceTimersByTimeAsync(151);

    expect(document.activeElement).toBe(hormuzHeader(panel));
    expect(scrolled.some((el) => el.dataset.cpId === 'hormuz_strait')).toBe(true);
    panel.destroy();
  });

  it('does not take focus or scroll once the reader has moved focus elsewhere', async () => {
    const panel = new SupplyChainPanel();
    const search = document.createElement('input');
    document.body.append(panel.getElement(), search);
    const scrolled = spyOnScrolls();

    panel.openChokepoint('hormuz_strait');
    search.focus();
    panel.updateChokepointStatus(makeResponse());
    await vi.advanceTimersByTimeAsync(151);

    expect(document.activeElement).toBe(search);
    expect(scrolled).toEqual([]);
    const card = panel.getElement().querySelector<HTMLElement>('.trade-restriction-card[data-cp-id="hormuz_strait"]');
    expect(card?.classList.contains('expanded')).toBe(true);
    panel.destroy();
  });

  it('does not take focus or scroll when data lands long after the request (failed fetch, later refresh)', async () => {
    const panel = new SupplyChainPanel();
    document.body.append(panel.getElement());
    const scrolled = spyOnScrolls();

    panel.openChokepoint('hormuz_strait');
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    panel.updateChokepointStatus(makeResponse());
    await vi.advanceTimersByTimeAsync(151);

    expect(document.activeElement).not.toBe(hormuzHeader(panel));
    expect(scrolled).toEqual([]);
    panel.destroy();
  });

  it('drops the queued focus when the reader switches tabs before data lands', async () => {
    const panel = new SupplyChainPanel();
    document.body.append(panel.getElement());
    const scrolled = spyOnScrolls();

    panel.openChokepoint('hormuz_strait');
    panel.getElement().querySelector<HTMLButtonElement>('[data-tab="shipping"]')!.click();
    panel.getElement().querySelector<HTMLButtonElement>('[data-tab="chokepoints"]')!.click();
    panel.updateChokepointStatus(makeResponse());
    await vi.advanceTimersByTimeAsync(151);

    expect(document.activeElement).not.toBe(hormuzHeader(panel));
    expect(scrolled).toEqual([]);
    panel.destroy();
  });
  it('treats an open whose focus never left the requesting element as still waiting', async () => {
    const panel = new SupplyChainPanel();
    const requester = document.createElement('button');
    document.body.append(panel.getElement(), requester);
    const scrolled = spyOnScrolls();

    requester.focus();
    panel.openChokepoint('hormuz_strait');
    panel.updateChokepointStatus(makeResponse());
    await vi.advanceTimersByTimeAsync(151);

    expect(document.activeElement).toBe(hormuzHeader(panel));
    expect(scrolled.some((el) => el.dataset.cpId === 'hormuz_strait')).toBe(true);
    panel.destroy();
  });

  it('treats focus that moved inside the panel as still waiting', async () => {
    const panel = new SupplyChainPanel();
    document.body.append(panel.getElement());
    const scrolled = spyOnScrolls();

    panel.openChokepoint('hormuz_strait');
    // A header control outside the re-rendered content, so focus survives the data render.
    panel.getElement().querySelector<HTMLButtonElement>('.panel-info-btn')!.focus();
    panel.updateChokepointStatus(makeResponse());
    await vi.advanceTimersByTimeAsync(151);

    expect(document.activeElement).toBe(hormuzHeader(panel));
    expect(scrolled.some((el) => el.dataset.cpId === 'hormuz_strait')).toBe(true);
    panel.destroy();
  });

  it('drops a queued scroll whose chokepoint is missing once cards render', async () => {
    const panel = new SupplyChainPanel();
    document.body.append(panel.getElement());
    const full = makeResponse();
    const withoutSuez = { ...full, chokepoints: full.chokepoints.filter((cp) => cp.id !== 'suez') } as GetChokepointStatusResponse;
    panel.updateChokepointStatus(withoutSuez);
    await vi.advanceTimersByTimeAsync(151);
    const scrolled = spyOnScrolls();

    panel.openChokepoint('suez');
    await vi.advanceTimersByTimeAsync(151);
    // Minutes later a refresh adds the chokepoint; the reader is long gone.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    panel.updateChokepointStatus(full);
    await vi.advanceTimersByTimeAsync(151);

    expect(scrolled).toEqual([]);
    panel.destroy();
  });
});

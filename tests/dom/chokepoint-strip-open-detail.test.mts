import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GetChokepointStatusResponse } from '@/generated/client/worldmonitor/supply_chain/v1/service_client';

vi.mock('@/services/supply-chain', () => ({
  fetchBypassOptions: async () => ({ options: [] }),
  fetchChokepointHistory: async () => ({ history: [] }),
  fetchChokepointStatus: async () => response,
  refreshChokepointStatusAfterHydration: async () => null,
}));

import { ChokepointStripPanel } from '@/components/ChokepointStripPanel';
import { SupplyChainPanel } from '@/components/SupplyChainPanel';
import { mountEmbedChokepointStrip } from '@/embed/panels/chokepoint-strip';
import { initTestI18n } from './helpers/i18n.mts';

const response = {
  chokepoints: [
    {
      id: 'hormuz_strait',
      name: 'Strait of Hormuz',
      status: 'red',
      activeWarnings: 2,
      aisDisruptions: 3,
      navigationalWarningsAvailable: true,
      aisSnapshotAvailable: true,
      affectedRoutes: ['Gulf-Asia Oil'],
      description: 'Active maritime warnings',
      directions: ['inbound', 'outbound'],
      disruptionScore: 80,
      flowEstimate: { currentMbd: 14.2, baselineMbd: 20.5, flowRatio: 0.693, disrupted: true, latestDate: '2026-11-21' },
      transitSummary: { dataAvailable: true, todayCountsAvailable: true, todayTotal: 34, officialLatestDate: '2026-11-22' },
    },
    {
      id: 'suez',
      name: 'Suez Canal',
      status: 'yellow',
      activeWarnings: 0,
      aisDisruptions: 1,
      navigationalWarningsAvailable: true,
      aisSnapshotAvailable: true,
      affectedRoutes: ['Asia-Europe'],
      description: 'Moderate congestion',
      directions: ['northbound', 'southbound'],
      disruptionScore: 30,
      flowEstimate: { currentMbd: 6.8, baselineMbd: 7.5, flowRatio: 0.907, disrupted: false, latestDate: '2026-11-21' },
      transitSummary: { dataAvailable: true, todayCountsAvailable: true, todayTotal: 42, officialLatestDate: '2026-11-22' },
    },
    {
      id: 'bosphorus',
      name: 'Bosporus Strait',
      status: 'green',
      activeWarnings: 0,
      aisDisruptions: 0,
      navigationalWarningsAvailable: true,
      aisSnapshotAvailable: true,
      affectedRoutes: ['Black Sea-Med'],
      description: 'Normal flow',
      directions: ['northbound', 'southbound'],
      disruptionScore: 10,
      flowEstimate: { currentMbd: 3.1, baselineMbd: 3.1, flowRatio: 1.0, disrupted: false, latestDate: '2026-11-21' },
      transitSummary: { dataAvailable: true, todayCountsAvailable: true, todayTotal: 25, officialLatestDate: '2026-11-22' },
    },
  ],
  fetchedAt: '2026-11-25T04:19:10.309Z',
  upstreamUnavailable: false,
} as unknown as GetChokepointStatusResponse;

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

describe('ChokepointStripPanel chip activation', () => {
  it('renders focusable button chips with accessible names and dispatches wm:open-supply-chain-chokepoint', async () => {
    const strip = new ChokepointStripPanel();
    document.body.append(strip.getElement());
    await strip.fetchData();
    await vi.advanceTimersByTimeAsync(151);

    const chip = strip.getElement().querySelector<HTMLButtonElement>('button.cp-chip[data-cp="hormuz_strait"]');
    expect(chip).not.toBeNull();
    expect(chip!.tagName).toBe('BUTTON');
    expect(chip!.type).toBe('button');
    expect(chip!.getAttribute('aria-label')).toContain('Strait of Hormuz');
    expect(chip!.getAttribute('aria-label')).toContain('red');
    expect(chip!.tabIndex).toBeGreaterThanOrEqual(0);

    const bosphorusChip = strip.getElement().querySelector<HTMLButtonElement>('button.cp-chip[data-cp="bosphorus"]');
    expect(bosphorusChip).not.toBeNull();
    expect(bosphorusChip!.getAttribute('aria-label')).toContain('Turkish Straits');
    expect(bosphorusChip!.getAttribute('aria-label')).toContain('Bosporus Strait');

    const events: string[] = [];
    const listener = (ev: Event) => {
      events.push((ev as CustomEvent<{ chokepointId: string }>).detail.chokepointId);
    };
    window.addEventListener('wm:open-supply-chain-chokepoint', listener);
    try {
      chip!.click();
      expect(events).toEqual(['hormuz_strait']);
    } finally {
      window.removeEventListener('wm:open-supply-chain-chokepoint', listener);
      strip.destroy();
    }
  });

  it('keeps the partner embed strip chips non-interactive without a detail target', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(response));
    const root = document.createElement('div');
    await mountEmbedChokepointStrip(root, { key: 'wm_test_key', origin: '' });

    const chip = root.querySelector<HTMLElement>('.wm-embed-cp-chip[data-cp="hormuz_strait"]');
    expect(chip).not.toBeNull();
    expect(chip!.tagName).toBe('DIV');
    expect(root.querySelector('button.wm-embed-cp-chip')).toBeNull();
  });

  it('opens and expands the matching card in SupplyChainPanel when the event is bridged', async () => {
    const strip = new ChokepointStripPanel();
    const supplyChain = new SupplyChainPanel();
    document.body.append(strip.getElement(), supplyChain.getElement());

    let panelEnabled = false;
    supplyChain.toggle(false);

    await strip.fetchData();
    supplyChain.updateChokepointStatus(response);
    await vi.advanceTimersByTimeAsync(151);

    const listener = (ev: Event) => {
      const id = (ev as CustomEvent<{ chokepointId?: string }>).detail?.chokepointId;
      if (!id) return;
      panelEnabled = true;
      supplyChain.toggle(true);
      supplyChain.setCollapsed(false);
      supplyChain.openChokepoint(id);
    };
    window.addEventListener('wm:open-supply-chain-chokepoint', listener);
    try {
      strip.getElement().querySelector<HTMLButtonElement>('button.cp-chip[data-cp="suez"]')!.click();
      expect(panelEnabled).toBe(true);
      const card = supplyChain.getElement().querySelector<HTMLElement>('.trade-restriction-card[data-cp-id="suez"]');
      expect(card?.classList.contains('expanded')).toBe(true);
      expect(card?.querySelector('.trade-restriction-header')?.getAttribute('aria-expanded')).toBe('true');
    } finally {
      window.removeEventListener('wm:open-supply-chain-chokepoint', listener);
      strip.destroy();
      supplyChain.destroy();
    }
  });
});

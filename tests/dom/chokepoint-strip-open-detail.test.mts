import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GetChokepointStatusResponse } from '@/generated/client/worldmonitor/supply_chain/v1/service_client';

vi.mock('@/services/supply-chain', () => ({
  fetchBypassOptions: async () => ({ options: [] }),
  fetchChokepointHistory: async () => ({ history: [] }),
  fetchChokepointStatus: async () => response,
  refreshChokepointStatusAfterHydration: async () => null,
}));

import { EventHandlerManager } from '@/app/event-handlers';
import { PanelLayoutManager } from '@/app/panel-layout';
import { ChokepointStripPanel } from '@/components/ChokepointStripPanel';
import type { Panel } from '@/components/Panel';
import type { PanelConfig } from '@/types';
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

  it('runs the production path: chip -> EventHandlerManager -> PanelLayoutManager -> deferred mount delivery', async () => {
    const strip = new ChokepointStripPanel();
    document.body.append(strip.getElement());
    await strip.fetchData();
    await vi.advanceTimersByTimeAsync(151);

    const panelSettings: Record<string, PanelConfig> = {
      'supply-chain': { name: 'Supply Chain', enabled: false, priority: 1 },
    };
    const ctx = { isDestroyed: false, container: document.createElement('div'), panels: {} as Record<string, Panel>, panelSettings };
    const primeVisiblePanelData = vi.fn();
    const layout = Object.create(PanelLayoutManager.prototype) as PanelLayoutManager;
    Reflect.set(layout, 'ctx', ctx);
    Reflect.set(layout, 'pendingSupplyChainChokepointId', null);
    Reflect.set(layout, 'callbacks', { primeVisiblePanelData });
    Reflect.set(layout, 'observePanelForHydration', () => {});
    Reflect.set(layout, 'scheduleHydrationForPanelElement', () => {});
    Reflect.set(layout, 'activeTab', () => null);

    const revealed: string[] = [];
    const onReveal = (ev: Event) => revealed.push((ev as CustomEvent<{ panelId?: string }>).detail?.panelId ?? '');
    window.addEventListener('wm:reveal-panel', onReveal);

    const exitMapFullscreen = vi.fn();
    // Same wiring as App.ts: the handler's focus callback is the layout's method.
    const manager = new EventHandlerManager(ctx as never, {
      focusSupplyChainChokepoint: (id: string) => layout.focusSupplyChainChokepoint(id),
    } as never);
    Reflect.set(manager, 'applyPanelSettings', () => {});
    (manager as unknown as { setupEventListeners(): void }).setupEventListeners();
    Reflect.set(manager, 'exitMapFullscreen', exitMapFullscreen);

    try {
      // The Supply Chain panel is disabled and not mounted yet.
      strip.getElement().querySelector<HTMLButtonElement>('button.cp-chip[data-cp="suez"]')!.click();
      expect(panelSettings['supply-chain']!.enabled).toBe(true);
      expect(exitMapFullscreen).toHaveBeenCalledOnce();
      expect(revealed).toEqual(['supply-chain']);
      expect(Reflect.get(layout, 'pendingSupplyChainChokepointId')).toBe('suez');

      // The deferred panel mounts with saved collapsed state; delivery happens in afterPanelMounted.
      const supplyChain = new SupplyChainPanel();
      document.body.append(supplyChain.getElement());
      supplyChain.updateChokepointStatus(response);
      await vi.advanceTimersByTimeAsync(151);
      supplyChain.setCollapsed(true);
      ctx.panels['supply-chain'] = supplyChain;
      (layout as unknown as { afterPanelMounted(key: string, panel: Panel): void }).afterPanelMounted('supply-chain', supplyChain);

      expect(Reflect.get(layout, 'pendingSupplyChainChokepointId')).toBeNull();
      expect(supplyChain.isCollapsed()).toBe(false);
      const card = supplyChain.getElement().querySelector<HTMLElement>('.trade-restriction-card[data-cp-id="suez"]');
      expect(card?.classList.contains('expanded')).toBe(true);
      expect(card?.querySelector('.trade-restriction-header')?.getAttribute('aria-expanded')).toBe('true');
      expect(primeVisiblePanelData).toHaveBeenCalled();

      // Once mounted, a second chip opens the other card immediately.
      strip.getElement().querySelector<HTMLButtonElement>('button.cp-chip[data-cp="hormuz_strait"]')!.click();
      expect(supplyChain.getElement().querySelector('.trade-restriction-card[data-cp-id="hormuz_strait"]')?.classList.contains('expanded')).toBe(true);
      expect(Reflect.get(layout, 'pendingSupplyChainChokepointId')).toBeNull();
      supplyChain.destroy();
    } finally {
      window.removeEventListener('wm:reveal-panel', onReveal);
      manager.destroy();
      strip.destroy();
    }
  });

  it('keeps the chip click as the reference when the panel mounts after the reader has moved on', async () => {
    const strip = new ChokepointStripPanel();
    const search = document.createElement('input');
    document.body.append(strip.getElement(), search);
    await strip.fetchData();
    await vi.advanceTimersByTimeAsync(151);

    const ctx = { isDestroyed: false, panels: {} as Record<string, Panel>, panelSettings: {} };
    const layout = Object.create(PanelLayoutManager.prototype) as PanelLayoutManager;
    Reflect.set(layout, 'ctx', ctx);
    Reflect.set(layout, 'pendingSupplyChainChokepointId', null);
    Reflect.set(layout, 'callbacks', { primeVisiblePanelData: () => {} });
    Reflect.set(layout, 'observePanelForHydration', () => {});
    Reflect.set(layout, 'scheduleHydrationForPanelElement', () => {});
    Reflect.set(layout, 'activeTab', () => null);

    const chip = strip.getElement().querySelector<HTMLButtonElement>('button.cp-chip[data-cp="suez"]')!;
    chip.focus();
    layout.focusSupplyChainChokepoint('suez');
    // The reader goes on to search while the deferred panel chunk loads.
    search.focus();

    const scrolled: Element[] = [];
    const originalScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this); };
    const supplyChain = new SupplyChainPanel();
    try {
      document.body.append(supplyChain.getElement());
      supplyChain.updateChokepointStatus(response);
      await vi.advanceTimersByTimeAsync(151);
      ctx.panels['supply-chain'] = supplyChain;
      (layout as unknown as { afterPanelMounted(key: string, panel: Panel): void }).afterPanelMounted('supply-chain', supplyChain);
      await vi.advanceTimersByTimeAsync(151);

      const card = supplyChain.getElement().querySelector<HTMLElement>('.trade-restriction-card[data-cp-id="suez"]');
      expect(card?.classList.contains('expanded')).toBe(true);
      expect(document.activeElement).toBe(search);
      expect(scrolled).toEqual([]);
    } finally {
      Element.prototype.scrollIntoView = originalScroll;
      supplyChain.destroy();
      strip.destroy();
    }
  });

  it('focuses and scrolls the card when the panel mounts while focus is still on the chip', async () => {
    const strip = new ChokepointStripPanel();
    document.body.append(strip.getElement());
    await strip.fetchData();
    await vi.advanceTimersByTimeAsync(151);

    const ctx = { isDestroyed: false, panels: {} as Record<string, Panel>, panelSettings: {} };
    const layout = Object.create(PanelLayoutManager.prototype) as PanelLayoutManager;
    Reflect.set(layout, 'ctx', ctx);
    Reflect.set(layout, 'pendingSupplyChainChokepointId', null);
    Reflect.set(layout, 'callbacks', { primeVisiblePanelData: () => {} });
    Reflect.set(layout, 'observePanelForHydration', () => {});
    Reflect.set(layout, 'scheduleHydrationForPanelElement', () => {});
    Reflect.set(layout, 'activeTab', () => null);

    const chip = strip.getElement().querySelector<HTMLButtonElement>('button.cp-chip[data-cp="suez"]')!;
    chip.focus();
    layout.focusSupplyChainChokepoint('suez');

    const scrolled: Element[] = [];
    const originalScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this); };
    const supplyChain = new SupplyChainPanel();
    try {
      document.body.append(supplyChain.getElement());
      supplyChain.updateChokepointStatus(response);
      await vi.advanceTimersByTimeAsync(151);
      ctx.panels['supply-chain'] = supplyChain;
      (layout as unknown as { afterPanelMounted(key: string, panel: Panel): void }).afterPanelMounted('supply-chain', supplyChain);
      await vi.advanceTimersByTimeAsync(151);

      const card = supplyChain.getElement().querySelector<HTMLElement>('.trade-restriction-card[data-cp-id="suez"]');
      expect(card?.classList.contains('expanded')).toBe(true);
      expect(document.activeElement).toBe(card?.querySelector('.trade-restriction-header'));
      expect(scrolled).toContain(card);
      expect(scrolled).toContain(supplyChain.getElement());
    } finally {
      Element.prototype.scrollIntoView = originalScroll;
      supplyChain.destroy();
      strip.destroy();
    }
  });

  it('keeps keyboard focus on the same chip when the strip re-renders', async () => {
    const strip = new ChokepointStripPanel();
    document.body.append(strip.getElement());
    await strip.fetchData();
    await vi.advanceTimersByTimeAsync(151);
    try {
      strip.getElement().querySelector<HTMLButtonElement>('button.cp-chip[data-cp="suez"]')!.focus();
      const refreshed = {
        ...response,
        chokepoints: response.chokepoints.map((cp) => (cp.id === 'suez' ? { ...cp, activeWarnings: 4 } : cp)),
      };
      Reflect.set(strip, 'data', refreshed);
      (strip as unknown as { render(): void }).render();
      await vi.advanceTimersByTimeAsync(151);

      const chip = strip.getElement().querySelector<HTMLButtonElement>('button.cp-chip[data-cp="suez"]');
      expect(chip?.getAttribute('aria-label')).toContain('4');
      expect(document.activeElement).toBe(chip);
    } finally {
      strip.destroy();
    }
  });

  it('still focuses the card when the strip refreshes between the chip click and the deferred mount', async () => {
    const strip = new ChokepointStripPanel();
    document.body.append(strip.getElement());
    await strip.fetchData();
    await vi.advanceTimersByTimeAsync(151);

    const ctx = { isDestroyed: false, panels: {} as Record<string, Panel>, panelSettings: {} };
    const layout = Object.create(PanelLayoutManager.prototype) as PanelLayoutManager;
    Reflect.set(layout, 'ctx', ctx);
    Reflect.set(layout, 'pendingSupplyChainChokepointId', null);
    Reflect.set(layout, 'callbacks', { primeVisiblePanelData: () => {} });
    Reflect.set(layout, 'observePanelForHydration', () => {});
    Reflect.set(layout, 'scheduleHydrationForPanelElement', () => {});
    Reflect.set(layout, 'activeTab', () => null);

    strip.getElement().querySelector<HTMLButtonElement>('button.cp-chip[data-cp="suez"]')!.focus();
    layout.focusSupplyChainChokepoint('suez');

    // The strip refreshes while the panel chunk loads; focus follows the replacement chip.
    Reflect.set(strip, 'data', {
      ...response,
      chokepoints: response.chokepoints.map((cp) => (cp.id === 'suez' ? { ...cp, activeWarnings: 4 } : cp)),
    });
    (strip as unknown as { render(): void }).render();
    await vi.advanceTimersByTimeAsync(151);
    expect(document.activeElement).toBe(strip.getElement().querySelector('button.cp-chip[data-cp="suez"]'));

    const scrolled: Element[] = [];
    const originalScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this); };
    const supplyChain = new SupplyChainPanel();
    try {
      document.body.append(supplyChain.getElement());
      supplyChain.updateChokepointStatus(response);
      await vi.advanceTimersByTimeAsync(151);
      ctx.panels['supply-chain'] = supplyChain;
      (layout as unknown as { afterPanelMounted(key: string, panel: Panel): void }).afterPanelMounted('supply-chain', supplyChain);
      await vi.advanceTimersByTimeAsync(151);

      const card = supplyChain.getElement().querySelector<HTMLElement>('.trade-restriction-card[data-cp-id="suez"]');
      expect(document.activeElement).toBe(card?.querySelector('.trade-restriction-header'));
      expect(scrolled).toContain(card);
    } finally {
      Element.prototype.scrollIntoView = originalScroll;
      supplyChain.destroy();
      strip.destroy();
    }
  });

  it('does nothing when the Supply Chain panel cannot be enabled', async () => {
    const strip = new ChokepointStripPanel();
    document.body.append(strip.getElement());
    await strip.fetchData();
    await vi.advanceTimersByTimeAsync(151);

    const focusSupplyChainChokepoint = vi.fn();
    const exitMapFullscreen = vi.fn();
    // A variant without the panel: enablePanelById finds no config and refuses.
    const manager = new EventHandlerManager({ isDestroyed: false, container: document.createElement('div'), panels: {}, panelSettings: {} } as never, {
      focusSupplyChainChokepoint,
    } as never);
    Reflect.set(manager, 'applyPanelSettings', () => {});
    (manager as unknown as { setupEventListeners(): void }).setupEventListeners();
    Reflect.set(manager, 'exitMapFullscreen', exitMapFullscreen);
    try {
      strip.getElement().querySelector<HTMLButtonElement>('button.cp-chip[data-cp="suez"]')!.click();
      expect(focusSupplyChainChokepoint).not.toHaveBeenCalled();
      expect(exitMapFullscreen).not.toHaveBeenCalled();
    } finally {
      manager.destroy();
      strip.destroy();
    }
  });
});

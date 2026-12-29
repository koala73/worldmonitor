/**
 * Two browser windows on one dashboard share localStorage but each keeps its
 * own tabs in memory and its own active tab. The layout needs the whole app to
 * construct, so each window is the real PanelLayoutManager prototype over a
 * minimal state, and `inWindow` hands it the storage events a browser would.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { PanelLayoutManager } from '@/app/panel-layout';
import type { TabsState } from '@/services/tab-store';
import type { PanelConfig } from '@/types';
import { initTestI18n } from './helpers/i18n.mts';

const TABS_KEY = 'worldmonitor-tabs-v1:full';
const PANELS_KEY = 'worldmonitor-panels';
const SIGNED_IN_KEY = 'worldmonitor-tabs-signed-in-v1:full';

type Panels = Record<string, PanelConfig>;
const panels = (on: string[]): Panels => Object.fromEntries(
  ['markets', 'insights', 'politics'].map((key) => [key, { name: key, enabled: on.includes(key), priority: 1 }]),
);
const shown = (settings: Panels): string[] => ['markets', 'insights', 'politics'].filter((key) => settings[key]?.enabled);
const read = <T,>(key: string): T => JSON.parse(localStorage.getItem(key)!) as T;
const storedTab = (name: string) => read<TabsState>(TABS_KEY).tabs.find((tab) => tab.name === name);

interface TestWindow {
  tabsState: TabsState;
  ctx: { panelSettings: Panels };
  order: string[];
  switchToTab(id: string): void;
  renameTab(id: string, name: string): void;
  deleteTab(id: string): void;
  createAndActivateTab(name: string): void;
  savePanelOrder(): void;
  toggle(key: string, enabled: boolean): void;
  handleTabsStorage?(event: { key: string; newValue: string | null }): void;
}

const windows: TestWindow[] = [];

/** Runs `act` in one window, then gives every other window its storage events. */
function inWindow(self: TestWindow, act: () => void): void {
  const before = { ...localStorage } as Record<string, string>;
  act();
  const after = { ...localStorage } as Record<string, string>;
  const changed = Object.keys(after).filter((key) => after[key] !== before[key]);
  for (const other of windows) {
    if (other === self) continue;
    for (const key of changed) other.handleTabsStorage?.({ key, newValue: localStorage.getItem(key) });
  }
}

async function openWindow(): Promise<TestWindow> {
  const { LiveLayout, saveLivePanels } = await import('@/app/live-layout')
    .catch(() => ({ LiveLayout: null, saveLivePanels: null })) as Partial<typeof import('@/app/live-layout')>;
  const self = Object.create(PanelLayoutManager.prototype) as TestWindow & Record<string, unknown>;
  const ctx: Record<string, unknown> = {
    panelSettings: read<Panels>(PANELS_KEY), PANEL_ORDER_KEY: 'panel-order', panels: {}, isDestroyed: false,
  };
  const stored = localStorage.getItem('panel-order');
  Object.assign(self, {
    ctx,
    callbacks: {},
    order: stored ? JSON.parse(stored) as string[] : ['markets', 'insights', 'politics'],
    resolvedPanelOrder: [],
    bottomSetMemory: new Set<string>(),
    appliedPanelFilters: new Set<string>(),
    livePanelOrder: () => self.order,
    applyPanelSettings: () => {},
    applySavedPanelOrder: (order?: string[]) => { self.order = order ?? read<string[]>('panel-order'); },
    mountLiveNewsIfReady: () => {},
    scheduleLoadAllData: () => {},
    updateTabCapLock: () => {},
    isProTierResolvedOrFallback: () => false,
    toggle(key: string, enabled: boolean) {
      self.ctx.panelSettings[key]!.enabled = enabled;
      if (saveLivePanels) saveLivePanels(ctx as never, self.ctx.panelSettings);
      else localStorage.setItem(PANELS_KEY, JSON.stringify(self.ctx.panelSettings));
    },
  });
  if (LiveLayout) ctx.liveLayout = new LiveLayout(() => self.tabsState?.activeTabId ?? null, () => self.savePanelOrder());
  self.tabsState = (self.loadInitialTabs as (() => TabsState) | undefined)?.call(self) ?? read<TabsState>(TABS_KEY);
  windows.push(self);
  return self;
}

beforeAll(initTestI18n);
beforeEach(() => {
  localStorage.setItem(PANELS_KEY, JSON.stringify(panels(['markets', 'insights', 'politics'])));
  localStorage.setItem('panel-order', JSON.stringify(['markets', 'insights', 'politics']));
  localStorage.setItem(TABS_KEY, JSON.stringify({
    activeTabId: 'tab-a1-main',
    tabs: [
      { id: 'tab-a1-main', name: 'Main', panelSettings: panels(['markets', 'insights', 'politics']), panelOrder: ['markets', 'insights', 'politics'], bottomSet: [] },
      { id: 'tab-a2-energy', name: 'Energy', panelSettings: panels(['markets']), panelOrder: ['politics', 'insights', 'markets'], bottomSet: [] },
    ],
  } satisfies TabsState));
});
afterEach(() => {
  windows.length = 0;
  localStorage.clear();
  document.querySelectorAll('.toast-notification').forEach((el) => el.remove());
});

describe('dashboard tabs in two windows', () => {
  it('keeps a tab made in one window when the other renames its own', async () => {
    const a = await openWindow();
    const b = await openWindow();
    inWindow(a, () => a.createAndActivateTab('Iran desk'));
    inWindow(b, () => b.renameTab('tab-a1-main', 'Home'));
    expect(read<TabsState>(TABS_KEY).tabs.map((tab) => tab.name)).toEqual(['Home', 'Energy', 'Iran desk']);
    expect(b.tabsState.activeTabId).toBe('tab-a1-main');
  });

  it('keeps it even when the other window never got the storage event', async () => {
    const a = await openWindow();
    const b = await openWindow();
    a.createAndActivateTab('Iran desk');
    b.renameTab('tab-a1-main', 'Home');
    expect(read<TabsState>(TABS_KEY).tabs.map((tab) => tab.name)).toEqual(['Home', 'Energy', 'Iran desk']);
  });

  it('does not bring back a tab the other window deleted', async () => {
    const a = await openWindow();
    const b = await openWindow();
    inWindow(a, () => a.deleteTab('tab-a2-energy'));
    inWindow(b, () => b.renameTab('tab-a1-main', 'Home'));
    expect(read<TabsState>(TABS_KEY).tabs.map((tab) => tab.name)).toEqual(['Home']);
  });

  it('moves to a neighbour when the tab on screen is deleted in the other window', async () => {
    const a = await openWindow();
    const b = await openWindow();
    inWindow(b, () => b.switchToTab('tab-a2-energy'));
    inWindow(a, () => a.deleteTab('tab-a2-energy'));
    expect(b.tabsState.activeTabId).toBe('tab-a1-main');
    expect(shown(b.ctx.panelSettings)).toEqual(['markets', 'insights', 'politics']);
  });

  it('never takes the layout of a tab the other window switched to', async () => {
    const a = await openWindow();
    const b = await openWindow();
    inWindow(a, () => a.switchToTab('tab-a2-energy'));
    inWindow(b, () => b.renameTab('tab-a1-main', 'Home'));
    inWindow(a, () => a.toggle('politics', true));
    expect(shown(b.ctx.panelSettings)).toEqual(['markets', 'insights', 'politics']);
    inWindow(b, () => b.switchToTab('tab-a2-energy'));
    expect(shown(storedTab('Home')!.panelSettings)).toEqual(['markets', 'insights', 'politics']);
    expect(storedTab('Home')!.panelOrder).toEqual(['markets', 'insights', 'politics']);
    // The other window's latest edit to Energy is what this window opens.
    expect(shown(b.ctx.panelSettings)).toEqual(['markets', 'politics']);
  });

  it('keeps both layouts when either window reloads', async () => {
    const a = await openWindow();
    const b = await openWindow();
    inWindow(a, () => a.switchToTab('tab-a2-energy'));
    inWindow(b, () => b.toggle('insights', false));
    windows.length = 0;
    const reloaded = await openWindow();
    inWindow(reloaded, () => reloaded.createAndActivateTab('Third'));
    expect(shown(storedTab('Main')!.panelSettings)).toEqual(['markets', 'politics']);
    expect(shown(storedTab('Energy')!.panelSettings)).toEqual(['markets']);
    expect(storedTab('Energy')!.panelOrder).toEqual(['politics', 'insights', 'markets']);
  });

  it('keeps an unsaved layout change when the other window takes the live keys', async () => {
    const a = await openWindow();
    const b = await openWindow();
    inWindow(b, () => b.toggle('insights', false));
    inWindow(a, () => a.switchToTab('tab-a2-energy'));
    inWindow(b, () => b.toggle('markets', false));
    inWindow(a, () => a.toggle('insights', true));
    // Both windows close without switching tabs.
    expect(shown(storedTab('Main')!.panelSettings)).toEqual(['politics']);
    expect(shown(read<Panels>(PANELS_KEY))).toEqual(['markets', 'insights']);
  });

  it('still shares panel toggles and order between windows on the same tab', async () => {
    const a = await openWindow();
    const b = await openWindow();
    inWindow(a, () => a.toggle('insights', false));
    expect(shown(b.ctx.panelSettings)).toEqual(['markets', 'politics']);
    inWindow(a, () => { a.order = ['politics', 'insights', 'markets']; a.savePanelOrder(); });
    expect(b.order).toEqual(['politics', 'insights', 'markets']);
    inWindow(b, () => b.createAndActivateTab('Third'));
    expect(storedTab('Main')!.panelOrder).toEqual(['politics', 'insights', 'markets']);
  });

  it('leaves signed-in tabs to account sync', async () => {
    const a = await openWindow();
    const b = await openWindow();
    localStorage.setItem(SIGNED_IN_KEY, 'user_1#abc');
    inWindow(a, () => a.deleteTab('tab-a2-energy'));
    expect(b.tabsState.tabs.map((tab) => tab.name)).toEqual(['Main', 'Energy']);
  });
});

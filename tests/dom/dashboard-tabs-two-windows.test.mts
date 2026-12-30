/**
 * Two browser windows on one dashboard share localStorage but each keeps its
 * own tabs in memory and its own active tab. The layout needs the whole app to
 * construct, so each window is the real PanelLayoutManager prototype over a
 * minimal state, and `inWindow` hands it the storage events a browser would.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { saveLivePanels } from '@/app/live-layout';
import { PanelLayoutManager } from '@/app/panel-layout';
import type { TabsState } from '@/services/tab-store';
import type { PanelConfig } from '@/types';
import { initTestI18n } from './helpers/i18n.mts';

vi.mock('@/services/team-dashboards', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/team-dashboards')>()),
  removeTeamDashboard: vi.fn(async () => {}),
}));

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
  ctx: {
    panelSettings: Panels;
    PANEL_ORDER_KEY: string;
    liveLayout: {
      save(values: { panels?: Panels }): boolean;
      claimApplied(orderApplied: boolean, bottomSetApplied?: boolean): void;
    };
  };
  order: string[];
  switchToTab(id: string): void;
  renameTab(id: string, name: string): void;
  deleteTab(id: string): void;
  createAndActivateTab(name: string): void;
  savePanelOrder(): void;
  toggle(key: string, enabled: boolean): void;
  handleTabsStorage?(event: { key: string; newValue: string | null; oldValue: string | null }): void;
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
    for (const key of changed) other.handleTabsStorage?.({ key, newValue: localStorage.getItem(key), oldValue: before[key] ?? null });
  }
}

async function openWindow(): Promise<TestWindow> {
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
      saveLivePanels(ctx as never, self.ctx.panelSettings);
    },
  });
  ctx.liveLayout = (self.createLiveLayout as () => unknown).call(self);
  self.tabsState = (self.loadInitialTabs as (() => TabsState) | undefined)?.call(self) ?? read<TabsState>(TABS_KEY);
  windows.push(self);
  return self;
}

const initialTabs = (): TabsState => ({
    activeTabId: 'tab-a1-main',
    tabs: [
      { id: 'tab-a1-main', name: 'Main', panelSettings: panels(['markets', 'insights', 'politics']), panelOrder: ['markets', 'insights', 'politics'], bottomSet: [] },
      { id: 'tab-a2-energy', name: 'Energy', panelSettings: panels(['markets']), panelOrder: ['politics', 'insights', 'markets'], bottomSet: [] },
    ],
});

beforeAll(initTestI18n);
beforeEach(() => {
  localStorage.setItem(PANELS_KEY, JSON.stringify(panels(['markets', 'insights', 'politics'])));
  localStorage.setItem('panel-order', JSON.stringify(['markets', 'insights', 'politics']));
  localStorage.setItem(TABS_KEY, JSON.stringify(initialTabs()));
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

  it('takes the newer layout when a suspended window comes back after the other one moved on', async () => {
    const a = await openWindow();
    const b = await openWindow();
    // Window B is suspended: its events arrive after all of this.
    a.toggle('insights', false);
    a.order = ['politics', 'insights', 'markets'];
    a.savePanelOrder();
    a.switchToTab('tab-a2-energy');
    for (const key of [PANELS_KEY, 'panel-order', TABS_KEY, PANELS_KEY]) {
      b.handleTabsStorage?.({ key, newValue: localStorage.getItem(key), oldValue: null });
    }
    expect(shown(storedTab('Main')!.panelSettings)).toEqual(['markets', 'politics']);
    expect(shown(b.ctx.panelSettings)).toEqual(['markets', 'politics']);
    expect(b.order).toEqual(['politics', 'insights', 'markets']);
    // Catching up must not take the live keys from the window that has them.
    expect(shown(read<Panels>(PANELS_KEY))).toEqual(['markets']);
    b.switchToTab('tab-a2-energy');
    expect(shown(storedTab('Main')!.panelSettings)).toEqual(['markets', 'politics']);
  });

  it('keeps the last layout of a tab whose window is suspended or closed', async () => {
    const a = await openWindow();
    const b = await openWindow();
    inWindow(a, () => a.switchToTab('tab-a2-energy'));
    inWindow(b, () => b.toggle('insights', false));
    windows.splice(windows.indexOf(b), 1);
    inWindow(a, () => a.toggle('politics', true));
    expect(shown(storedTab('Main')!.panelSettings)).toEqual(['markets', 'politics']);
    inWindow(a, () => a.createAndActivateTab('Third'));
    expect(shown(storedTab('Main')!.panelSettings)).toEqual(['markets', 'politics']);
  });

  describe.each([
    ['panels', (key: string) => key === PANELS_KEY],
    ['panel order', (key: string) => key === 'panel-order'],
    ['tab marker', (key: string) => key === 'worldmonitor-live-layout-tab'],
  ])('when the browser refuses the %s', (_name, refuses) => {
    it.each([
      ['a panel toggle', (w: TestWindow) => w.toggle('politics', true)],
      ['a panel move', (w: TestWindow) => w.savePanelOrder()],
    ])('%s leaves the live layout under the tab it belongs to', async (_change, change) => {
      const a = await openWindow();
      const b = await openWindow();
      inWindow(a, () => a.switchToTab('tab-a2-energy'));
      inWindow(b, () => b.toggle('insights', false));
      const before = localStorage.getItem(PANELS_KEY);
      const setItem = localStorage.setItem.bind(localStorage);
      let refused = 0;
      const spy = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
        // Only the new value is over the limit; putting the old one back fits.
        if (refuses(key) && refused++ === 0) throw new DOMException('full', 'QuotaExceededError');
        setItem(key, value);
      });
      change(a);
      spy.mockRestore();
      expect(refused).toBeGreaterThan(0);
      expect(localStorage.getItem(PANELS_KEY)).toBe(before);
      windows.length = 0;
      const reloaded = await openWindow();
      expect(reloaded.tabsState.activeTabId).toBe('tab-a1-main');
      expect(shown(reloaded.ctx.panelSettings)).toEqual(['markets', 'politics']);
      expect(reloaded.order).toEqual(['markets', 'insights', 'politics']);
    });
  });

  it('does not put an older live layout over the tab when the live save was refused', async () => {
    const a = await openWindow();
    a.toggle('markets', true);
    const setItem = localStorage.setItem.bind(localStorage);
    let full = true;
    const spy = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (full && key !== TABS_KEY) throw new DOMException('full', 'QuotaExceededError');
      full = key !== TABS_KEY && full;
      setItem(key, value);
    });
    a.toggle('insights', false);
    a.switchToTab('tab-a2-energy');
    spy.mockRestore();
    expect(shown(storedTab('Main')!.panelSettings)).toEqual(['markets', 'politics']);
  });

  it.each([
    ['panels', PANELS_KEY],
    ['order', 'panel-order'],
  ])('keeps the tab\'s newer layout when only its %s were refused', async (_part, refusedKey) => {
    const a = await openWindow();
    a.toggle('markets', true);
    a.savePanelOrder();
    const setItem = localStorage.setItem.bind(localStorage);
    const spy = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key === refusedKey) throw new DOMException('full', 'QuotaExceededError');
      setItem(key, value);
    });
    a.toggle('insights', false);
    a.order = ['politics', 'markets', 'insights'];
    a.savePanelOrder();
    a.toggle('markets', true);
    a.switchToTab('tab-a2-energy');
    spy.mockRestore();
    expect(shown(storedTab('Main')!.panelSettings)).toEqual(['markets', 'politics']);
    expect(storedTab('Main')!.panelOrder).toEqual(['politics', 'markets', 'insights']);
  });

  describe('switching away and back while a save is refused', () => {
    const TAB_KEYS: Record<string, string> = { panels: PANELS_KEY, order: 'panel-order' };
    async function changeTabWhileRefusing(part: string): Promise<{ w: TestWindow; accept: () => void }> {
      const w = await openWindow();
      w.toggle('markets', true);
      w.savePanelOrder();
      const setItem = localStorage.setItem.bind(localStorage);
      const spy = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
        if (key === TAB_KEYS[part]) throw new DOMException('full', 'QuotaExceededError');
        setItem(key, value);
      });
      w.toggle('insights', false);
      w.order = ['politics', 'markets', 'insights'];
      w.savePanelOrder();
      w.switchToTab('tab-a2-energy');
      return { w, accept: () => spy.mockRestore() };
    }

    it.each(['panels', 'order'])('keeps the change when the %s were refused', async (part) => {
      const { w, accept } = await changeTabWhileRefusing(part);
      w.switchToTab('tab-a1-main');
      accept();
      expect(shown(w.ctx.panelSettings)).toEqual(['markets', 'politics']);
      expect(shown(storedTab('Main')!.panelSettings)).toEqual(['markets', 'politics']);
      expect(storedTab('Main')!.panelOrder).toEqual(['politics', 'markets', 'insights']);
    });

    it('takes a newer layout another window saved since', async () => {
      const { w, accept } = await changeTabWhileRefusing('panels');
      accept();
      const live = JSON.parse(localStorage.getItem(PANELS_KEY)!);
      live.politics.enabled = false;
      live.insights.enabled = true;
      localStorage.setItem(PANELS_KEY, JSON.stringify(live));
      w.switchToTab('tab-a1-main');
      expect(shown(w.ctx.panelSettings)).toEqual(['markets', 'insights']);
    });

    it('takes an order another window changed and then put back', async () => {
      const { w, accept } = await changeTabWhileRefusing('order');
      accept();
      const original = localStorage.getItem('panel-order')!;
      for (const order of ['["insights","markets","politics"]', original]) {
        const oldValue = localStorage.getItem('panel-order');
        localStorage.setItem('panel-order', order);
        w.handleTabsStorage?.({ key: 'panel-order', newValue: order, oldValue });
      }
      w.switchToTab('tab-a1-main');
      expect(w.order).toEqual(JSON.parse(original));
    });

    it('is not confused by late events from before its refused save', async () => {
      const { w, accept } = await changeTabWhileRefusing('order');
      accept();
      const held = localStorage.getItem('panel-order');
      const [first, second] = ['["politics","insights","markets"]', '["insights","markets","politics"]'];
      w.handleTabsStorage?.({ key: 'panel-order', newValue: second, oldValue: first });
      w.handleTabsStorage?.({ key: 'panel-order', newValue: held, oldValue: second });
      w.switchToTab('tab-a1-main');
      expect(w.order).toEqual(['politics', 'markets', 'insights']);
    });

    it('keeps an order another window saved when this window then stores a different tab', async () => {
      const { w, accept } = await changeTabWhileRefusing('panels');
      accept();
      localStorage.setItem('panel-order', '["insights","markets","politics"]');
      w.toggle('politics', true);
      expect(localStorage.getItem('worldmonitor-live-layout-tab')).toBe('tab-a2-energy');
      expect(shown(storedTab('Main')!.panelSettings)).toEqual(['markets', 'politics']);
      expect(storedTab('Main')!.panelOrder).toEqual(['insights', 'markets', 'politics']);
    });

    it('keeps this window\'s newer change to the tab when its record was refused too', async () => {
      const w = await openWindow();
      w.toggle('markets', true);
      const setItem = localStorage.setItem.bind(localStorage);
      const spy = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
        if (key === PANELS_KEY || key === TABS_KEY) throw new DOMException('full', 'QuotaExceededError');
        setItem(key, value);
      });
      w.toggle('insights', false);
      w.switchToTab('tab-a2-energy');
      spy.mockRestore();
      w.toggle('politics', true);
      w.switchToTab('tab-a1-main');
      expect(shown(w.ctx.panelSettings)).toEqual(['markets', 'politics']);
    });
  });

  it('does not leave another tab\'s order under panels the account applied', async () => {
    const a = await openWindow();
    const b = await openWindow();
    inWindow(a, () => a.switchToTab('tab-a2-energy'));
    inWindow(b, () => { b.order = ['insights', 'markets', 'politics']; b.savePanelOrder(); });
    localStorage.setItem(PANELS_KEY, JSON.stringify(a.ctx.panelSettings));
    const setItem = localStorage.setItem.bind(localStorage);
    const spy = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key === 'panel-order') throw new DOMException('full', 'QuotaExceededError');
      setItem(key, value);
    });
    (a.ctx as unknown as { liveLayout: { claimApplied(order: boolean): void } }).liveLayout.claimApplied(false);
    spy.mockRestore();
    expect(localStorage.getItem('panel-order')).toBeNull();
  });

  it('keeps a filter choice made here when the other window had changed it', async () => {
    const a = await openWindow();
    const b = await openWindow() as TestWindow & { onPanelFilterChanged(key: string, value: string | null): void };
    const choice = { forecast: '' };
    const panel = { setFilterChoice: (value: string | null) => { choice.forecast = value ?? ''; } };
    (b.ctx as unknown as { panels: Record<string, unknown> }).panels = { forecast: panel };
    (a as unknown as typeof b).onPanelFilterChanged('forecast', 'EU');
    choice.forecast = 'ASIA';
    b.onPanelFilterChanged('forecast', 'ASIA');
    expect(choice.forecast).toBe('ASIA');
    expect(storedTab('Main')!.panelFilters).toEqual({ forecast: 'ASIA' });
  });

  it('keeps the filter just picked when another window changed another panel\'s filter', async () => {
    type FilterWindow = TestWindow & { onPanelFilterChanged(key: string, value: string | null): void };
    const a = await openWindow() as FilterWindow;
    a.onPanelFilterChanged('forecast', 'EU');
    const b = await openWindow() as FilterWindow;
    const choice = { forecast: 'EU' };
    const panel = { setFilterChoice: (value: string | null) => { choice.forecast = value ?? ''; } };
    (b.ctx as unknown as { panels: Record<string, unknown> }).panels = { forecast: panel };
    a.onPanelFilterChanged('live-webcams', 'europe');
    choice.forecast = 'ASIA';
    b.onPanelFilterChanged('forecast', 'ASIA');
    expect(choice.forecast).toBe('ASIA');
    expect(storedTab('Main')!.panelFilters).toEqual({ forecast: 'ASIA', 'live-webcams': 'europe' });
  });

  it('keeps both windows\' tabs when an account is signed in with sync turned off', async () => {
    const { startTabSyncForUser } = await import('@/services/tab-cloud-sync-lazy');
    const a = await openWindow();
    const b = await openWindow();
    await startTabSyncForUser({
      userId: 'user_1',
      cloudSyncEnabled: false,
      host: (a as unknown as { getTabSyncHost(): never }).getTabSyncHost(),
      onSyncReady: () => {},
      onSyncDisabledOrStopped: () => {},
      isCurrent: () => true,
    });
    expect(localStorage.getItem(SIGNED_IN_KEY)).toMatch(/^user_1#/);
    inWindow(a, () => a.createAndActivateTab('Iran desk'));
    inWindow(b, () => b.renameTab('tab-a1-main', 'Home'));
    expect(read<TabsState>(TABS_KEY).tabs.map((tab) => tab.name)).toEqual(['Home', 'Energy', 'Iran desk']);
    // A delete stays recorded for the account's next sync, whichever window adopts it.
    localStorage.setItem('worldmonitor-tabs-sync-v1:full', JSON.stringify({
      userId: 'user_1', base: { 'tab-a2-energy': { version: 1, hash: 'x' } }, tombstones: [], carried: {},
    }));
    inWindow(a, () => a.deleteTab('tab-a2-energy'));
    inWindow(b, () => b.renameTab('tab-a1-main', 'Base'));
    expect(read<TabsState>(TABS_KEY).tabs.map((tab) => tab.name)).toEqual(['Base', 'Iran desk']);
    expect(read<{ tombstones: string[] }>('worldmonitor-tabs-sync-v1:full').tombstones).toEqual(['tab-a2-energy']);
  });

  it('keeps the other window\'s new tab when a team dashboard stops being shared', async () => {
    vi.stubGlobal('confirm', () => true);
    const a = await openWindow();
    const b = await openWindow() as TestWindow & { team: unknown; stopSharingTeamDashboard(id: string): Promise<void> };
    b.tabsState.tabs[0]!.team = { id: 'dash1', version: 1 };
    localStorage.setItem(TABS_KEY, JSON.stringify(b.tabsState));
    a.createAndActivateTab('Iran desk');
    b.team = { userId: 'user_1', dashboards: { dashboards: [{ id: 'dash1', name: 'Shared' }] }, reload: async () => {} };
    await b.stopSharingTeamDashboard('dash1');
    vi.unstubAllGlobals();
    expect(read<TabsState>(TABS_KEY).tabs.map((tab) => [tab.name, tab.team])).toEqual([
      ['Main', undefined], ['Energy', undefined], ['Iran desk', undefined],
    ]);
  });

  it('leaves signed-in tabs to account sync', async () => {
    const a = await openWindow();
    const b = await openWindow();
    localStorage.setItem(SIGNED_IN_KEY, 'user_2#abc');
    inWindow(a, () => a.deleteTab('tab-a2-energy'));
    expect(b.tabsState.tabs.map((tab) => tab.name)).toEqual(['Main', 'Energy']);
  });
});

describe('dashboard tabs when the browser refuses to save them', () => {
  type TabWindow = TestWindow & Record<string, unknown> & {
    initPanelTabs(): void;
    panelTabBar: { callbacks: { onAdd(): void; onRename(id: string, name: string): void; onDelete(id: string): void } };
    openTeamDashboard(id: string): void;
  };
  const notices = (): string => [...document.querySelectorAll('.toast-notification')].map((el) => el.textContent).join('|');

  it.each<[string, (w: TabWindow) => void]>([
    ['adding a tab', (w) => w.panelTabBar.callbacks.onAdd()],
    ['renaming a tab', (w) => w.panelTabBar.callbacks.onRename('tab-a1-main', 'Home')],
    ['deleting a tab', (w) => w.panelTabBar.callbacks.onDelete('tab-a2-energy')],
    ['opening a team dashboard', (w) => w.openTeamDashboard('dash1')],
  ])('says so after %s, and not otherwise', async (_name, act) => {
    document.body.insertAdjacentHTML('beforeend', '<div id="panelTabsMount"></div>');
    const open = async (): Promise<TabWindow> => {
      const w = await openWindow() as TabWindow;
      Object.assign(w, {
        healStoredTabSnapshots: () => {},
        updateTabCapLock: () => ({ allowed: true }),
        applyTeamPanelSizes: () => {}, applyTeamMap: () => {},
      });
      w.team = { userId: 'user_1', dashboards: { dashboards: [{ id: 'dash1', name: 'Shared', version: 1, layout: { panels: [{ key: 'markets', enabled: true }] } }] }, reload: async () => {} };
      w.initPanelTabs();
      return w;
    };
    act(await open());
    expect(notices()).not.toContain("Couldn't save");

    localStorage.setItem(TABS_KEY, JSON.stringify({ ...read<TabsState>(TABS_KEY), activeTabId: 'tab-a1-main', tabs: initialTabs().tabs }));
    const w = await open();
    const setItem = localStorage.setItem.bind(localStorage);
    const spy = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key === TABS_KEY) throw new DOMException('full', 'QuotaExceededError');
      setItem(key, value);
    });
    act(w);
    spy.mockRestore();
    expect(notices()).toContain("Couldn't save");
    expect(notices()).not.toContain('New tab');
    expect(notices()).not.toContain('deleted');
    document.getElementById('panelTabsMount')!.remove();
    w.renameTab('tab-a1-main', 'Main'); // a save that works, so later tests start from stored tabs
  });

  it('aborts foreign-tab takeover without removing unreadable keys when getItem throws', async () => {
    const a = await openWindow();
    const b = await openWindow();
    inWindow(a, () => a.switchToTab('tab-a2-energy'));
    const removeSpy = vi.spyOn(localStorage, 'removeItem');
    const getItem = localStorage.getItem.bind(localStorage);
    let failNext = false;
    const getSpy = vi.spyOn(localStorage, 'getItem').mockImplementation((key) => {
      if (failNext && key === PANELS_KEY) throw new DOMException('read blocked', 'SecurityError');
      return getItem(key);
    });
    failNext = true;
    let ok = true;
    inWindow(b, () => { ok = b.ctx.liveLayout.save({ panels: b.ctx.panelSettings }); });
    getSpy.mockRestore();
    expect(ok).toBe(false);
    expect(removeSpy).not.toHaveBeenCalledWith(PANELS_KEY);
    removeSpy.mockRestore();
  });

  it('preserves cloud-synced panel-order-bottom-set in claimApplied when panel-order is unchanged', async () => {
    const a = await openWindow();
    const b = await openWindow();
    inWindow(a, () => a.switchToTab('tab-a2-energy'));
    const bottomKey = `${b.ctx.PANEL_ORDER_KEY}-bottom-set`;
    localStorage.setItem(bottomKey, JSON.stringify(['synced-bottom']));
    inWindow(b, () => b.ctx.liveLayout.claimApplied(false, true));
    expect(JSON.parse(localStorage.getItem(bottomKey)!)).toEqual(['synced-bottom']);
  });
});

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const publishMock = vi.hoisted(() => vi.fn());
const openOrbitalWatchMock = vi.hoisted(() => vi.fn());
const openOrbitalShareLinkMock = vi.hoisted(() => vi.fn());
const openOrbitalEventCompareMock = vi.hoisted(() => vi.fn());

vi.mock('@/services/team-dashboards', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/team-dashboards')>();
  return {
    ...actual,
    publishTeamDashboard: (...args: unknown[]) => publishMock(...args),
  };
});

vi.mock('@/app/orbital-watch', () => ({
  openOrbitalWatch: (...args: unknown[]) => openOrbitalWatchMock(...args),
  openOrbitalShareLink: (...args: unknown[]) => openOrbitalShareLinkMock(...args),
  openOrbitalEventCompare: (...args: unknown[]) => openOrbitalEventCompareMock(...args),
}));

import { applyVisibleMapDimension } from '@/app/map-dimension-control';
import { watchOrbitalEvidence, watchOrbitalRoute } from '@/app/orbital-route';
import { PanelLayoutManager } from '@/app/panel-layout';
import { STORAGE_KEYS } from '@/config';
import { ORBITAL_EVENT_COMPARE_EVENT, ORBITAL_EVIDENCE_EVENT } from '@/services/orbital/evidence-event';
import type { TabsState } from '@/services/tab-store';
import { initTestI18n } from './helpers/i18n.mts';

const TABS_KEY = 'worldmonitor-tabs-v1:full';
const NOT_SAVED = "Couldn't save";
const notices = (): string => [...document.querySelectorAll('.toast-notification')].map((el) => el.textContent).join('|');

beforeAll(() => initTestI18n());

beforeEach(() => {
  publishMock.mockReset();
  openOrbitalWatchMock.mockReset();
  openOrbitalShareLinkMock.mockReset();
  openOrbitalEventCompareMock.mockReset();
  localStorage.clear();
  document.body.replaceChildren();
  window.location.hash = '';
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  document.body.replaceChildren();
  window.location.hash = '';
});

describe('shareActiveTabWithTeam in two windows', () => {
  it('adopts a tab created in another window while publish is in flight before saving the team link', async () => {
    const initial: TabsState = {
      activeTabId: 'tab-1',
      tabs: [{ id: 'tab-1', name: 'Main', panelSettings: {}, panelOrder: ['markets'], bottomSet: [] }],
    };
    localStorage.setItem(TABS_KEY, JSON.stringify(initial));

    let resolvePublish!: (value: { id: string; version: number }) => void;
    publishMock.mockImplementation(() => new Promise((resolve) => { resolvePublish = resolve; }));

    const layout = Object.assign(Object.create(PanelLayoutManager.prototype), {
      ctx: { isDestroyed: false, panelSettings: {}, PANEL_ORDER_KEY: 'panel-order', map: null },
      tabsState: structuredClone(initial),
      team: {
        userId: 'user-1',
        dashboards: { team: { id: 'team-1', name: 'Ops', tier: 'pro_business' }, dashboards: [] },
        reload: vi.fn(async () => {}),
      },
      teamBusy: false,
      resolvedPanelOrder: ['markets'],
      bottomSetMemory: new Set<string>(),
      livePanelOrder: () => ['markets'],
      savePanelOrder: () => ({ persisted: true }),
      updateTabCapLock: () => ({ allowed: true }),
      panelTabBar: { refresh: vi.fn() },
    }) as { shareActiveTabWithTeam(): Promise<void>; tabsState: TabsState };

    const sharePromise = layout.shareActiveTabWithTeam();

    // Another window adds a second tab while publishTeamDashboard is in flight
    const fromOtherWindow: TabsState = {
      activeTabId: 'tab-1',
      tabs: [
        ...initial.tabs,
        { id: 'tab-2', name: 'Energy', panelSettings: {}, panelOrder: ['energy'], bottomSet: [] },
      ],
    };
    localStorage.setItem(TABS_KEY, JSON.stringify(fromOtherWindow));

    resolvePublish({ id: 'dash-1', version: 1 });
    await sharePromise;

    const stored = JSON.parse(localStorage.getItem(TABS_KEY)!) as TabsState;
    expect(stored.tabs.map((tab) => tab.name)).toEqual(['Main', 'Energy']);
    expect(stored.tabs[0]!.team).toEqual({ id: 'dash-1', version: 1 });
    expect(notices()).not.toContain(NOT_SAVED);
  });

  it('reports not saved when persisting the team link is refused', async () => {
    const initial: TabsState = {
      activeTabId: 'tab-1',
      tabs: [{ id: 'tab-1', name: 'Main', panelSettings: {}, panelOrder: ['markets'], bottomSet: [] }],
    };
    localStorage.setItem(TABS_KEY, JSON.stringify(initial));
    publishMock.mockResolvedValue({ id: 'dash-1', version: 1 });

    const layout = Object.assign(Object.create(PanelLayoutManager.prototype), {
      ctx: { isDestroyed: false, panelSettings: {}, PANEL_ORDER_KEY: 'panel-order', map: null },
      tabsState: structuredClone(initial),
      team: {
        userId: 'user-1',
        dashboards: { team: { id: 'team-1', name: 'Ops', tier: 'pro_business' }, dashboards: [] },
        reload: vi.fn(async () => {}),
      },
      teamBusy: false,
      resolvedPanelOrder: ['markets'],
      bottomSetMemory: new Set<string>(),
      livePanelOrder: () => ['markets'],
      savePanelOrder: () => ({ persisted: true }),
      updateTabCapLock: () => ({ allowed: true }),
      panelTabBar: { refresh: vi.fn() },
    }) as { shareActiveTabWithTeam(): Promise<void> };

    const setItem = localStorage.setItem.bind(localStorage);
    const spy = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key === TABS_KEY) throw new DOMException('full', 'QuotaExceededError');
      setItem(key, value);
    });
    await layout.shareActiveTabWithTeam();
    spy.mockRestore();

    expect(notices()).toContain(NOT_SAVED);
  });
});

describe('orbital route and evidence watcher disposal', () => {
  it('does not open orbital share link after watchOrbitalRoute is disposed mid-import', async () => {
    const unsub = watchOrbitalRoute(() => null);
    window.location.hash = '#orbital=48.86,2.29';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    unsub();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(openOrbitalShareLinkMock).not.toHaveBeenCalled();
    expect(openOrbitalWatchMock).not.toHaveBeenCalled();
  });

  it('keeps a share link open when a queued empty hashchange fires, but cancels on a non-orbital hash', async () => {
    const unsub = watchOrbitalRoute(() => null);
    try {
      window.location.hash = '#orbital=48.86,2.29';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
      // Queued follow-up event after takeOrbitalShareLink() already cleared the hash
      window.dispatchEvent(new HashChangeEvent('hashchange'));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(openOrbitalShareLinkMock).toHaveBeenCalledTimes(1);

      openOrbitalShareLinkMock.mockReset();
      window.location.hash = '#orbital=48.86,2.29';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
      // Genuinely newer navigation to a non-orbital hash before the import settles
      window.location.hash = '#other-section';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(openOrbitalShareLinkMock).not.toHaveBeenCalled();
    } finally {
      unsub();
    }
  });

  it('does not open orbital watch for a non-share route after watchOrbitalRoute is disposed mid-import', async () => {
    const unsub = watchOrbitalRoute(() => null);
    window.location.hash = '#orbital=48.8612,2.2945&view=full';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    unsub();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(openOrbitalWatchMock).not.toHaveBeenCalled();
    expect(openOrbitalShareLinkMock).not.toHaveBeenCalled();
  });

  it('does not open orbital watch or compare after watchOrbitalEvidence is disposed mid-import', async () => {
    const unsub = watchOrbitalEvidence(() => null);
    window.dispatchEvent(new CustomEvent(ORBITAL_EVIDENCE_EVENT, { detail: { lat: 48.86, lon: 2.29 } }));
    window.dispatchEvent(new CustomEvent(ORBITAL_EVENT_COMPARE_EVENT, { detail: { pair: { before: 'a', after: 'b' } } }));
    unsub();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(openOrbitalWatchMock).not.toHaveBeenCalled();
    expect(openOrbitalEventCompareMock).not.toHaveBeenCalled();
  });

  it('passes a live disposal predicate into openOrbitalEventCompare so viewer import cancels after teardown', async () => {
    const unsub = watchOrbitalEvidence(() => null);
    window.dispatchEvent(new CustomEvent(ORBITAL_EVENT_COMPARE_EVENT, { detail: { pair: { before: 'a', after: 'b' } } }));
    await vi.waitFor(() => expect(openOrbitalEventCompareMock).toHaveBeenCalledTimes(1));
    const shouldOpen = openOrbitalEventCompareMock.mock.calls[0]![1] as () => boolean;
    expect(shouldOpen()).toBe(true);
    unsub();
    expect(shouldOpen()).toBe(false);
  });
});

describe('applyVisibleMapDimension after ctx.isDestroyed', () => {
  it('skips DOM toggle sync, storage persistence, and layer mutation when destroyed during switchToGlobe', async () => {
    const toggle = document.createElement('div');
    toggle.id = 'mapDimensionToggle';
    const flatBtn = document.createElement('button');
    flatBtn.className = 'map-dim-btn';
    flatBtn.dataset.mode = 'flat';
    const globeBtn = document.createElement('button');
    globeBtn.className = 'map-dim-btn active';
    globeBtn.dataset.mode = 'globe';
    toggle.append(flatBtn, globeBtn);
    document.body.append(toggle);

    let rejectSwitch!: (err: Error) => void;
    const setLayers = vi.fn();
    const ctx = {
      isDestroyed: false,
      mapLayers: { resilienceScore: true } as never,
      map: {
        isGlobeMode: () => false,
        getActiveRenderer: () => 'flat' as const,
        switchToGlobe: () => new Promise<never>((_res, rej) => { rejectSwitch = rej; }),
        setLayers,
      },
    } as never;

    const promise = applyVisibleMapDimension(ctx, '3d');
    (ctx as { isDestroyed: boolean }).isDestroyed = true;
    rejectSwitch(new Error('Map renderer is no longer available.'));
    const result = await promise;

    expect(result.rendererFailed).toBe(true);
    expect(result.persisted).toBe(false);
    expect(flatBtn.classList.contains('active')).toBe(false);
    expect(globeBtn.classList.contains('active')).toBe(true);
    expect(localStorage.getItem(STORAGE_KEYS.mapMode)).toBeNull();
    expect(setLayers).not.toHaveBeenCalled();
  });
});

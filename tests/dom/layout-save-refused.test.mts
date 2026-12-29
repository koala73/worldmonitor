/** Actions that replace or change the panel layout say so when the browser refuses to save it. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { EventHandlerManager } from '@/app/event-handlers';
import { saveLiveLayout } from '@/app/live-layout';
import { PanelLayoutManager } from '@/app/panel-layout';
import { STORAGE_KEYS } from '@/config';
import type { PanelConfig } from '@/types';
import { initTestI18n } from './helpers/i18n.mts';

const ORDER_KEY = 'panel-order';
const NOT_SAVED = "Couldn't save";
type Panels = Record<string, PanelConfig>;
type Manager = Pick<EventHandlerManager, 'setupUnifiedSettings' | 'destroy'> & { resetMissionPreset(): void; setupEventListeners(): void };

let manager: Manager;
let ctx: { panelSettings: Panels; isDestroyed: boolean; unifiedSettings?: { config: { resetLayout(): void } } };
let accept: () => void;

const notices = (): string => [...document.querySelectorAll('.toast-notification')].map((el) => el.textContent).join('|');

function refuse(refused: (key: string) => boolean): void {
  const setItem = localStorage.setItem.bind(localStorage);
  const spy = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
    if (refused(key)) throw new DOMException('full', 'QuotaExceededError');
    setItem(key, value);
  });
  accept = () => spy.mockRestore();
}

beforeAll(initTestI18n);
beforeEach(() => {
  const container = document.createElement('div');
  document.body.append(container);
  accept = () => {};
  ctx = {
    container, isDesktopApp: false, isMobile: false, isDestroyed: false, panels: {}, mapLayers: {}, map: null,
    PANEL_ORDER_KEY: ORDER_KEY,
    panelSettings: {
      map: { name: 'Map', enabled: true, priority: 1 },
      'investigation-war-room': { name: 'War room', enabled: false, priority: 1 },
    },
  } as never;
  manager = new EventHandlerManager(ctx as never, {
    loadAllData: vi.fn(), syncDataFreshnessWithLayers: vi.fn(), loadDataForLayer: vi.fn(), clearLayerData: vi.fn(),
  } as never) as unknown as Manager;
  for (const name of ['applyPanelSettings', 'syncUrlState', 'renderMissionPresetControl', 'scheduleMissionDataRefresh']) {
    Object.assign(manager, { [name]: () => {} });
  }
});
afterEach(() => {
  accept();
  ctx.isDestroyed = true;
  manager.destroy();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  localStorage.clear();
});

describe.each<[string, (key: string) => boolean]>([
  ['panels', (key) => key === STORAGE_KEYS.panels],
  ['order', (key) => key === ORDER_KEY],
])('missions, when the %s are refused', (_part, refused) => {
  it('says so after a reset', () => {
    refuse(refused);
    manager.resetMissionPreset();
    expect(notices()).toContain(NOT_SAVED);
  });

  it('says so after Undo, instead of "restored"', () => {
    manager.resetMissionPreset();
    refuse(refused);
    document.querySelector<HTMLButtonElement>('.toast-notification button')!.click();
    expect(notices()).toContain(NOT_SAVED);
    expect(notices()).not.toContain('restored');
  });
});

it('Undo still says the layout was restored when it was saved', () => {
  manager.resetMissionPreset();
  document.querySelector<HTMLButtonElement>('.toast-notification button')!.click();
  expect(notices()).toBe('Previous layout restored');
});

describe('Reset layout in Settings', () => {
  const reset = (): ReturnType<typeof vi.spyOn> => {
    const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {});
    manager.setupUnifiedSettings();
    ctx.unifiedSettings!.config.resetLayout();
    return reload;
  };

  it('changes nothing and says so when the panels are refused', () => {
    localStorage.setItem(ORDER_KEY, '["a"]');
    localStorage.setItem('map-height', '400');
    const before = ctx.panelSettings;
    refuse((key) => key === STORAGE_KEYS.panels);
    const reload = reset();
    expect(notices()).toContain(NOT_SAVED);
    expect(reload).not.toHaveBeenCalled();
    expect(ctx.panelSettings).toBe(before);
    expect(localStorage.getItem(ORDER_KEY)).toBe('["a"]');
    expect(localStorage.getItem('map-height')).toBe('400');
  });

  it('preserves another window order keys when liveLayout is foreign', () => {
    localStorage.setItem(ORDER_KEY, '["foreign-a"]');
    localStorage.setItem(`${ORDER_KEY}-bottom`, '["foreign-b"]');
    localStorage.setItem(`${ORDER_KEY}-bottom-set`, '["foreign-c"]');
    Object.assign(ctx, {
      liveLayout: {
        isForeign: () => true,
        save: () => true,
      },
    });
    const reload = reset();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(ORDER_KEY)).toBe('["foreign-a"]');
    expect(localStorage.getItem(`${ORDER_KEY}-bottom`)).toBe('["foreign-b"]');
    expect(localStorage.getItem(`${ORDER_KEY}-bottom-set`)).toBe('["foreign-c"]');
  });

  it('resets and reloads when they are saved', () => {
    localStorage.setItem(ORDER_KEY, '["a"]');
    const reload = reset();
    expect(reload).toHaveBeenCalledOnce();
    expect(localStorage.getItem(ORDER_KEY)).toBeNull();
    expect(notices()).toBe('');
  });
});

it('says so when pinning an investigation cannot save its panel', () => {
  manager.setupEventListeners();
  refuse((key) => key === STORAGE_KEYS.panels);
  window.dispatchEvent(new CustomEvent('wm:investigation-pinned', { detail: { investigationId: 'i1', pinned: true } }));
  expect(ctx.panelSettings['investigation-war-room']!.enabled).toBe(true);
  expect(notices()).toContain(NOT_SAVED);
  manager.destroy();
});

describe('updating a tab from its team dashboard', () => {
  const update = (): void => {
    const tab = { id: 't1', name: 'Main', panelSettings: {}, panelOrder: [], team: { id: 'd1', version: 1 } };
    const layout = Object.assign(Object.create(PanelLayoutManager.prototype), {
      ctx: { panelSettings: ctx.panelSettings, PANEL_ORDER_KEY: ORDER_KEY, panels: {} },
      tabsState: { activeTabId: 't1', tabs: [tab] },
      team: { userId: 'u1', dashboards: { dashboards: [{ id: 'd1', name: 'Shared', version: 2, layout: { panels: [{ key: 'map', enabled: true }] } }] } },
      appliedPanelFilters: new Set<string>(),
      bottomSetMemory: new Set<string>(),
      livePanelOrder: () => ['a'],
      adoptStoredTabs: () => {},
      applyTabPanelState: (panels: Panels, order: string[], bottomSet?: string[]) =>
        saveLiveLayout({ PANEL_ORDER_KEY: ORDER_KEY }, { panels, order, bottomSet }),
      applyTeamPanelSizes: () => {},
      applyTeamMap: () => {},
    });
    layout.updateActiveTabFromTeam();
  };

  it.each([
    ['the tab record', (key: string) => key.startsWith('worldmonitor-tabs-v1')],
    ['the panels key', (key: string) => key === STORAGE_KEYS.panels],
    ['the panel order', (key: string) => key === ORDER_KEY],
  ])('says it was not saved when %s is refused', (_label, pred) => {
    refuse(pred);
    update();
    expect(notices()).toContain(NOT_SAVED);
  });

  it('says it was updated when it was saved', () => {
    update();
    expect(notices()).not.toBe('');
    expect(notices()).not.toContain(NOT_SAVED);
  });
});

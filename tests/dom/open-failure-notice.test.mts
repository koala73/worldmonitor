/**
 * Some of the dashboard's code is downloaded by the click that needs it. When
 * the download fails (connection dropped, chunk blocked), the click has to say
 * so: a button that does nothing reads as broken and gets pressed again.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { initTestI18n } from './helpers/i18n.mts';

const { cut, cutError } = vi.hoisted(() => {
  const cutError = new TypeError('Failed to fetch dynamically imported module');
  // Throwing from the factory would reach the app wrapped in vitest's own message.
  const cut = () => new Proxy({}, {
    has: (_module, name) => name !== 'then',
    get: (_module, name) => { if (name !== 'then') throw cutError; },
  });
  return { cut, cutError };
});
vi.mock('@/components/AnalystFloatingHud', cut);
vi.mock('@/services/webcams', cut);
vi.mock('@/components/UnifiedSettings', cut);
vi.mock('@/components/mission-picker-popover', cut);
vi.mock('@/components/McpConnectModal', cut);
vi.mock('@/components/FocusEditor', cut);
vi.mock('@/components/focus-ui', cut);
vi.mock('@/components/OrbitalImageViewer', cut);
vi.mock('@/components/RouteExplorer/RouteExplorer', cut);
vi.mock('@/app/orbital-watch', cut);
vi.mock('@/live-channels-window', cut);
vi.mock('@/services/mcp-store', async (original) => ({
  ...await original<typeof import('@/services/mcp-store')>(),
  getMcpPanel: () => ({ id: 'mcp-1' }),
}));

import type { AppContext } from '@/app/app-context';
import { CountryIntelManager } from '@/app/country-intel';
import { CountryIntelLazyManager } from '@/app/country-intel-lazy';
import { EventHandlerManager } from '@/app/event-handlers';
import { watchOrbitalEvidence, watchOrbitalRoute } from '@/app/orbital-route';
import { scheduleOrbitalShareLink } from '@/app/orbital-share-link';
import { PanelLayoutManager } from '@/app/panel-layout';
import { SearchSelectionDispatcher } from '@/app/search-selection-dispatcher';
import { MapComponent } from '@/components/Map';
import { LiveNewsPanel } from '@/components/LiveNewsPanel';
import { dismissMapContextMenu } from '@/components/MapContextMenu';
import { OrbitalWatchPage } from '@/components/OrbitalWatchPage';
import { reportOpenFailure } from '@/services/open-failure';
import { ORBITAL_EVENT_COMPARE_EVENT, ORBITAL_EVIDENCE_EVENT } from '@/services/orbital/evidence-event';

const NOTICE = "Couldn't open this. Check your connection and try again.";

const toast = (): string | null => document.querySelector('.toast-notification')?.textContent ?? null;
const expectNotice = (): Promise<void> => vi.waitFor(() => expect(toast()).toBe(NOTICE));

function handlers(ctx: Record<string, unknown> = {}): Record<string, (...args: unknown[]) => unknown> {
  const container = document.createElement('div');
  document.body.append(container);
  return new EventHandlerManager(
    { container, isDestroyed: false, panels: {}, panelSettings: {}, ...ctx } as unknown as AppContext,
    {} as never,
  ) as never;
}

beforeAll(() => initTestI18n());

afterEach(() => {
  dismissMapContextMenu();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('a click whose code cannot be downloaded', () => {
  it('Settings', async () => {
    const ctx: Record<string, unknown> = {};
    const manager = handlers(ctx) as never as { ctx: AppContext; setupUnifiedSettings(): void };
    manager.setupUnifiedSettings();
    void manager.ctx.unifiedSettings!.open();
    await expectNotice();
  });

  it('Missions, when the visitor pressed the button', async () => {
    void handlers().openMissionPresetPopover!(null, false);
    await expectNotice();
  });

  it('Missions stays quiet when the prompt opened by itself', async () => {
    await handlers().openMissionPresetPopover!(null, false, 'auto');
    expect(toast()).toBeNull();
  });

  describe('the 3D map', () => {
    const press = (map: Record<string, unknown>, ...modes: string[]): void => {
      const toggle = document.createElement('div');
      toggle.id = 'mapDimensionToggle';
      toggle.innerHTML = '<button class="map-dim-btn active" data-mode="flat"></button><button class="map-dim-btn" data-mode="globe"></button>';
      document.body.append(toggle);
      handlers({ map, mapLayers: {} }).setupMapDimensionToggle!();
      for (const mode of modes) toggle.querySelector<HTMLElement>(`[data-mode="${mode}"]`)!.click();
    };

    it('says so when the map stays flat', async () => {
      press({ isGlobeMode: () => false, isDeckGLActive: () => true, switchToGlobe: async () => ({ fallback: true, error: cutError }) }, 'globe');
      await expectNotice();
    });

    it('does not blame the connection when the device cannot draw a globe', async () => {
      press({ isGlobeMode: () => false, isDeckGLActive: () => true, switchToGlobe: async () => ({ fallback: true, error: new Error('no WebGL') }) }, 'globe');
      await vi.waitFor(() => expect(toast()).toBe("Couldn't open this."));
    });

    it('says nothing when the globe opens', async () => {
      let globe = false;
      const switchToGlobe = vi.fn(async () => { globe = true; return { fallback: false }; });
      press({ isGlobeMode: () => globe, isDeckGLActive: () => !globe, switchToGlobe }, 'globe');
      await vi.waitFor(() => expect(localStorage.getItem('worldmonitor-map-mode')).toContain('globe'));
      await Promise.resolve();
      expect(toast()).toBeNull();
    });

    it('says nothing about a switch the visitor already took back', async () => {
      let globe = false;
      let settleGlobe!: () => void;
      const pending = new Promise<void>((resolve) => { settleGlobe = resolve; });
      press({
        isGlobeMode: () => globe,
        isDeckGLActive: () => !globe,
        switchToGlobe: async () => { globe = true; await pending; return { fallback: true }; },
        switchToFlat: async () => { globe = false; return { fallback: false }; },
      }, 'globe', 'flat');
      settleGlobe();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(toast()).toBeNull();
    });
  });

  it('editing a connected data panel', async () => {
    const manager = handlers() as never as { ctx: AppContext; setupEventListeners(): void };
    manager.setupEventListeners();
    manager.ctx.container.dispatchEvent(new CustomEvent('wm:mcp-configure', { detail: { panelId: 'mcp-1' } }));
    await expectNotice();
  });

  describe('dashboard focus', () => {
    const layout = (focusAllowed: boolean): Record<string, (...args: unknown[]) => unknown> =>
      Object.assign(Object.create(PanelLayoutManager.prototype), {
        ctx: { isDestroyed: false },
        tabsState: { activeTabId: 'a', tabs: [] },
        focusEditor: null,
        focusAllowed: () => focusAllowed,
      });

    it('the editor', async () => {
      layout(true).openFocusEditor!('tabs');
      await expectNotice();
    });

    it('the notice that a focus needs a plan', async () => {
      layout(false).openFocusEditor!('tabs');
      await expectNotice();
    });
  });

  it.each([
    ['Route Explorer', 'view:route-explorer'],
    ['Satellite passes', 'orbital:search'],
  ])('%s from search', async (_name, id) => {
    const dispatcher = new SearchSelectionDispatcher({
      ctx: { isDestroyed: false, mapLayers: {}, map: { isGlobeMode: () => false, isDeckGLActive: () => true } },
      trackSearchResultSelected: vi.fn(),
      trackCountrySelected: vi.fn(),
      hasPremiumAccess: () => true,
    } as never);
    void dispatcher.handleCommand({ id, keywords: [], label: '', icon: '', category: 'actions' });
    await expectNotice();
  });

  it.each([
    ['the first map menu', (ctx: AppContext) => { const m = new CountryIntelLazyManager(ctx); return Reflect.get(m, 'setupMapHandlers').call(m); }],
    ['the full map menu', (ctx: AppContext) => { const m = new CountryIntelManager(ctx); return Reflect.get(m, 'setupCountryIntel').call(m); }],
  ])('Satellite passes from %s', async (_name, setup) => {
    let show!: (payload: unknown) => void;
    const map = { onCountryClicked: () => {}, onMapContextMenu: (cb: typeof show) => { show = cb; }, addMapControl: () => {} };
    await setup({ map, isDestroyed: false } as unknown as AppContext);
    show({ lat: 25.2, lon: 55.27, screenX: 10, screenY: 10 });
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent === 'Satellite passes here')!.click();
    await expectNotice();
  });

  it.each([
    ['Open evidence', ORBITAL_EVIDENCE_EVENT, { lat: 25.2, lon: 55.27 }],
    ['Before / after', ORBITAL_EVENT_COMPARE_EVENT, { pair: {} }],
  ])('%s in a map popup', async (_name, type, detail) => {
    const stop = watchOrbitalEvidence();
    try {
      window.dispatchEvent(new CustomEvent(type, { detail }));
      await expectNotice();
    } finally {
      stop();
    }
  });

  it('a shared satellite-pass link pasted into the open dashboard', async () => {
    const stop = watchOrbitalRoute();
    try {
      history.replaceState(null, '', '#orbital=25.20,55.27');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
      await expectNotice();
    } finally {
      stop();
    }
  });

  it('a shared satellite-pass link opened on load', async () => {
    scheduleOrbitalShareLink({ point: { lat: 25.2, lon: 55.27 } } as never, 0, () => false);
    await expectNotice();
  });

  it('channel management, without leaving an empty window open', async () => {
    const panel = Object.create(LiveNewsPanel.prototype) as { openChannelManagementModal(): void };
    panel.openChannelManagementModal();
    await expectNotice();
    expect(document.querySelector('.live-channels-modal-overlay')).toBeNull();
  });

  it('a satellite image', async () => {
    const page = Object.assign(Object.create(OrbitalWatchPage.prototype), {
      state: { kind: 'passes', lookup: {} },
      evidenceOf: () => ({}),
    }) as { openImageViewer(trigger: HTMLElement, compareKey: string | null): void };
    page.openImageViewer(document.createElement('button'), null);
    await expectNotice();
  });

  it('the analyst from search', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const layout = Object.assign(Object.create(PanelLayoutManager.prototype), {
      ctx: { isDestroyed: false, container, panelSettings: {}, panels: {} },
      analystFloatingHud: null,
      analystHudReadyPromise: null,
      analystHudInitGeneration: 0,
      analystHudOpenEpoch: 0,
    }) as {
      setupAnalystFloatingHud(): void;
      boundOpenAnalystHandler: EventListener;
      analystHudReadyPromise: Promise<unknown> | null;
    };
    layout.setupAnalystFloatingHud();
    try {
      await layout.analystHudReadyPromise;
      expect(toast()).toBeNull();
      window.dispatchEvent(new CustomEvent('wm:open-analyst', { detail: { surface: 'command-palette' }, cancelable: true }));
      await expectNotice();
    } finally {
      window.removeEventListener('wm:open-analyst', layout.boundOpenAnalystHandler);
    }
  });

  it.each([
    ['one webcam', 'showWebcamTooltip', { webcamId: 'w1', title: 'Cam', lat: 0, lng: 0 }, 'Preview unavailable'],
    ['a webcam group', 'showWebcamClusterPopup', { lat: 0, lng: 0, count: 3 }, 'Failed to load webcam list'],
  ])('%s on the map stops saying it is loading', async (_name, method, cam, text) => {
    const tooltip = document.createElement('div');
    document.body.append(tooltip);
    const map = Object.assign(Object.create(MapComponent.prototype), {
      state: { zoom: 3 },
      makeWebcamTooltipShell: () => ({ tooltip }),
      placeWebcamTooltip: () => {},
    }) as Record<string, (...args: unknown[]) => void>;
    map[method]!(cam, 10, 10);
    await vi.waitFor(() => expect(tooltip.textContent).toContain(text));
  });
});

describe('a failure that is not the connection', () => {
  it('is not blamed on it, and still reaches error monitoring', () => {
    const monitored = vi.fn();
    vi.stubGlobal('reportError', monitored);
    const bug = new Error('x is not a function');
    reportOpenFailure('test')(bug);
    expect(toast()).toBe("Couldn't open this.");
    expect(monitored).toHaveBeenCalledWith(bug);

    monitored.mockClear();
    reportOpenFailure('test')(cutError);
    expect(toast()).toBe(NOTICE);
    expect(monitored).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

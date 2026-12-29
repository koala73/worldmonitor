import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initTestI18n } from './helpers/i18n.mts';
import { PanelLayoutManager } from '@/app/panel-layout';
import { CHUNK_RELOAD_STORAGE_KEY, installChunkReloadGuard, restoreFailedStylesheets } from '@/bootstrap/chunk-reload';
import { Panel } from '@/components/Panel';

/**
 * The dashboard scrolls inside `.main-content` or `.panels-grid`, which clips
 * a shell before `rootMargin` applies. Only `scrollMargin` lets it load before
 * it is on screen, and only after the first scroll: start-up must not mount or
 * request more panels (#13039).
 */
type FakeObserver = { options: IntersectionObserverInit; target: Element | null; connected: boolean; fire: () => void };
let observers: FakeObserver[] = [];
const live = () => observers.filter((o) => o.connected);

beforeAll(initTestI18n);
beforeEach(() => {
  observers = [];
  vi.stubGlobal('IntersectionObserver', class {
    record: FakeObserver;
    constructor(callback: IntersectionObserverCallback, options: IntersectionObserverInit = {}) {
      this.record = {
        options,
        target: null,
        connected: true,
        fire: () => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver),
      };
      observers.push(this.record);
    }
    observe(target: Element) { this.record.target = target; }
    disconnect() { this.record.connected = false; }
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.replaceChildren();
});

function setup(keys: string[], load: () => Promise<Panel | null> = () => new Promise(() => {})) {
  document.body.innerHTML = '<main class="main-content"><div class="panels-grid" id="panelsGrid"></div></main>';
  const grid = document.getElementById('panelsGrid')!;
  const manager = Object.create(PanelLayoutManager.prototype);
  manager.ctx = { isMobile: false, isDestroyed: false, panels: {}, panelSettings: {} };
  manager.deferredPanelMounts = new Map();
  manager.lazyPanelRegistrations = new Map();
  manager.staticallyLockedPanels = new Set();
  manager.dashboardScrolled = false;
  manager.loadsAhead = false;
  manager.insertByOrder = (g: HTMLElement, el: HTMLElement) => g.append(el);
  manager.getPanelMountGrid = () => grid;
  const loadPanel = vi.fn(load);
  manager.loadRegisteredPanel = loadPanel;
  for (const key of keys) {
    manager.lazyPanelRegistrations.set(key, {});
    manager.deferPanelMount(key, null, grid, true);
  }
  return { manager, loadPanel };
}

describe('deferred panel lookahead', () => {
  it('starts nothing extra before the first scroll', () => {
    const { loadPanel } = setup(['a', 'b']);
    expect(live().map((o) => o.options.scrollMargin)).toEqual([undefined, undefined]);
    expect(loadPanel).not.toHaveBeenCalled();
  });

  it('looks 450px past the scroller once the dashboard scrolls', () => {
    const { manager, loadPanel } = setup(['a', 'b']);
    manager.updatePanelLookahead(true);
    expect(live().map((o) => o.options.scrollMargin)).toEqual(['450px 0px', '450px 0px']);
    expect(loadPanel).not.toHaveBeenCalled();
    live()[0]!.fire();
    expect(loadPanel.mock.calls).toEqual([['a']]);
  });

  it('re-observes only once across a stream of scroll events', () => {
    const { manager } = setup(['a']);
    manager.updatePanelLookahead(true);
    manager.updatePanelLookahead(true);
    expect(observers).toHaveLength(2);
  });

  // Offline an import cannot succeed, so only a panel on screen tries one.
  describe('without a connection', () => {
    const margins = () => live().map((o) => o.options.scrollMargin);
    let onLine: ReturnType<typeof vi.spyOn>;
    beforeEach(() => { onLine = vi.spyOn(navigator, 'onLine', 'get'); });
    afterEach(() => onLine.mockRestore());
    const setOnline = (manager: ReturnType<typeof setup>['manager'], value: boolean) => {
      onLine.mockReturnValue(value);
      manager.updatePanelLookahead();
    };

    it('does not start on an offline scroll, and starts once back online', () => {
      const { manager } = setup(['a']);
      setOnline(manager, false);
      manager.updatePanelLookahead(true);
      expect(margins()).toEqual([undefined]);
      setOnline(manager, true);
      expect(margins()).toEqual(['450px 0px']);
    });

    it('drops the margin when the connection goes and restores it when it returns', () => {
      const { manager } = setup(['a', 'b']);
      manager.updatePanelLookahead(true);
      setOnline(manager, false);
      expect(margins()).toEqual([undefined, undefined]);
      setOnline(manager, true);
      expect(margins()).toEqual(['450px 0px', '450px 0px']);
    });

    it('does not start on a connection change before the first scroll', () => {
      const { manager } = setup(['a']);
      setOnline(manager, false);
      setOnline(manager, true);
      expect(margins()).toEqual([undefined]);
    });

    it('retries a failed panel without the margin while offline', async () => {
      vi.useFakeTimers();
      const { manager, loadPanel } = setup(['a'], async () => { throw new Error('offline'); });
      manager.updatePanelLookahead(true);
      live()[0]!.fire();
      setOnline(manager, false);
      expect(live()).toEqual([]);
      await vi.advanceTimersByTimeAsync(5000);
      expect(margins()).toEqual([undefined]);
      expect(loadPanel).toHaveBeenCalledTimes(1);
      setOnline(manager, true);
      expect(margins()).toEqual(['450px 0px']);
    });
  });

  it('leaves a loading panel alone and keeps the margin on its retry', async () => {
    vi.useFakeTimers();
    const { manager, loadPanel } = setup(['a', 'b'], async () => { throw new Error('offline'); });
    live()[0]!.fire();
    manager.updatePanelLookahead(true);
    expect(live()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5000);
    const retry = live().find((o) => (o.target as HTMLElement).dataset.panel === 'a');
    expect(retry?.options.scrollMargin).toBe('450px 0px');
    expect(loadPanel).toHaveBeenCalledTimes(1);
  });
});

// #13058: a failed panel keeps its place, says so, and tries again by itself.
describe('deferred panel whose code cannot be downloaded', () => {
  const countdown = () => document.querySelector('.panel-error-state .panel-error-countdown')?.textContent;

  /** Reports every observed shell as on screen, so retries run without scrolling. */
  async function failUntilGivenUp(load: () => Promise<Panel | null>) {
    vi.useFakeTimers();
    const context = setup(['a'], load);
    for (let i = 0; i < 4; i += 1) {
      live()[0]!.fire();
      await vi.advanceTimersByTimeAsync(1_000);
    }
    return context;
  }
  const fail = async () => { throw new Error('offline'); };
  const noNetwork = async (): Promise<Response> => { throw new TypeError('Failed to fetch'); };
  const answer = async () => new Response('');
  /** What the server says to the guard and to a panel that asks before it loads. */
  const server = (respond: () => Promise<Response>, options: { storages?: Storage[]; reload?: () => void } = {}) =>
    installChunkReloadGuard('build-A', { storages: [localStorage], reload: () => {}, ...options, fetch: respond });
  beforeEach(() => { server(noNetwork); });
  afterEach(() => localStorage.clear());

  it('shows the panel error, and tries again after a growing countdown', async () => {
    const { loadPanel } = await failUntilGivenUp(fail);
    expect(loadPanel).toHaveBeenCalledTimes(4);
    expect(countdown()).toBe('Retrying... (14s)');
    await vi.advanceTimersByTimeAsync(14_000);
    for (let i = 0; i < 4; i += 1) {
      live()[0]!.fire();
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(loadPanel).toHaveBeenCalledTimes(8);
    expect(countdown()).toBe('Retrying... (29s)');
  });

  // Older Chromium never requests a module again once its import failed.
  it('imports nothing while offline, and loads when the connection returns', async () => {
    vi.useFakeTimers();
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    try {
      const { loadPanel } = setup(['a']);
      live()[0]!.fire();
      await vi.advanceTimersByTimeAsync(0);
      expect(countdown()).toBe('Retrying... (15s)');
      await vi.advanceTimersByTimeAsync(15_000);
      live()[0]!.fire();
      await vi.advanceTimersByTimeAsync(0);
      expect(countdown()).toBe('Retrying... (30s)');
      expect(loadPanel).not.toHaveBeenCalled();

      onLine.mockReturnValue(true);
      window.dispatchEvent(new Event('online'));
      live().slice(-1)[0]!.fire();
      expect(loadPanel).toHaveBeenCalledTimes(1);
    } finally {
      onLine.mockRestore();
    }
  });

  it('loads when the server answers a browser that wrongly reports offline', async () => {
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    vi.useFakeTimers();
    try {
      server(answer);
      const { loadPanel } = setup(['a']);
      live()[0]!.fire();
      await vi.advanceTimersByTimeAsync(0);
      expect(loadPanel).toHaveBeenCalledTimes(1);
      expect(countdown()).toBeUndefined();
    } finally {
      onLine.mockRestore();
    }
  });

  it('loads when the connection returns while the server is still being asked', async () => {
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    vi.useFakeTimers();
    let drop!: () => void;
    try {
      server(() => new Promise((_resolve, reject) => { drop = () => reject(new TypeError('Failed to fetch')); }));
      const { loadPanel } = setup(['a']);
      live()[0]!.fire();
      onLine.mockReturnValue(true);
      window.dispatchEvent(new Event('online'));
      drop();
      await vi.advanceTimersByTimeAsync(0);
      expect(loadPanel).toHaveBeenCalledTimes(1);
    } finally {
      onLine.mockRestore();
    }
  });

  // Older Chromium cannot request the file again until the page reloads, and the
  // automatic reload runs once per build.
  describe('once the one automatic reload is used', () => {
    const button = () => document.querySelector<HTMLButtonElement>('.panel-error-state button');

    it('offers a reload while the server answers', async () => {
      const reload = vi.fn();
      server(answer, { reload });
      localStorage.setItem(CHUNK_RELOAD_STORAGE_KEY, 'build-A');
      await failUntilGivenUp(fail);
      expect(button()?.textContent).toBe('Reload now');
      expect(countdown()).toBe('Retrying... (14s)');
      expect(document.querySelector('.panel-error-radar')).toBeNull();
      button()!.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('keeps the page when the server stops answering before the click', async () => {
      const reload = vi.fn();
      server(answer, { reload });
      localStorage.setItem(CHUNK_RELOAD_STORAGE_KEY, 'build-A');
      await failUntilGivenUp(fail);
      server(noNetwork, { reload });
      button()!.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(reload).not.toHaveBeenCalled();
      expect(button()).toBeNull();
    });

    it.each([
      ['the server cannot be reached', noNetwork, 'build-A'],
      ['the automatic reload is still available', answer, 'build-older'],
    ])('offers none while %s', async (_case, respond, spent) => {
      server(respond);
      localStorage.setItem(CHUNK_RELOAD_STORAGE_KEY, spent);
      await failUntilGivenUp(fail);
      expect(countdown()).toBe('Retrying... (14s)');
      expect(button()).toBeNull();
    });
  });

  it('leaves a dropped download to the retry loop, but reloads for a panel added once', async () => {
    let reloads = 0;
    installChunkReloadGuard('build-A', {
      storages: [localStorage],
      reload: () => { reloads += 1; },
      fetch: async () => new Response('', { headers: { 'content-type': 'text/javascript' } }),
    });
    const { manager } = setup(['a']);
    const load = (key: string) => manager.importPanel(
      key,
      async () => { throw new TypeError(`Failed to fetch dynamically imported module: /assets/${key}-AbC12345.js`); },
      'Panel',
      () => null,
    );
    try {
      await load('a');
      // On, without a shell yet: a failure gives it one, so it retries too.
      manager.deferPanelMount('turned-on', null, null, false);
      manager.ctx.panelSettings['turned-on'] = { name: 'On', enabled: true, priority: 1 };
      await load('turned-on');
      expect(reloads).toBe(0);
      await load('added-widget');
      expect(reloads).toBe(1);
    } finally {
      localStorage.clear();
    }
  });

  // A panel that was off at start-up has no shell until it is turned on.
  describe('turned on after start-up', () => {
    function turnOn(load?: () => Promise<Panel | null>, locked = false) {
      const context = setup([], load);
      const { manager } = context;
      if (locked) manager.staticallyLockedPanels.add('a');
      manager.updateAddPanelBlockLabel = manager.syncAllMissionPreviews = () => {};
      manager.lazyPanelRegistrations.set('a', {});
      manager.deferPanelMount('a', null, document.getElementById('panelsGrid'), false);
      manager.ctx.panelSettings.a = { name: 'A', enabled: true, priority: 1 };
      manager.applyPanelSettings();
      return context;
    }

    it('says so offline, and loads when the connection returns', async () => {
      vi.useFakeTimers();
      const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      try {
        const { loadPanel } = turnOn();
        await vi.advanceTimersByTimeAsync(0);
        expect(countdown()).toBe('Retrying... (15s)');
        expect(loadPanel).not.toHaveBeenCalled();

        onLine.mockReturnValue(true);
        window.dispatchEvent(new Event('online'));
        live().slice(-1)[0]!.fire();
        expect(loadPanel).toHaveBeenCalledTimes(1);
      } finally {
        onLine.mockRestore();
      }
    });

    it('tries again after a failed download', async () => {
      vi.useFakeTimers();
      const { loadPanel } = turnOn(fail);
      await vi.advanceTimersByTimeAsync(1_000);
      live()[0]!.fire();
      expect(loadPanel).toHaveBeenCalledTimes(2);
    });

    /** Turns the panel off and on again before it loaded, then fails its download. */
    async function turnOffAndOn(manager: ReturnType<typeof setup>['manager']) {
      manager.updateAddPanelBlockLabel = manager.syncAllMissionPreviews = () => {};
      manager.ctx.panelSettings.a = { name: 'A', enabled: false, priority: 1 };
      manager.applyPanelSettings();
      expect(document.querySelector('[data-panel="a"]')?.classList.contains('hidden')).toBe(true);
      manager.ctx.panelSettings.a.enabled = true;
      manager.applyPanelSettings();
      await vi.advanceTimersByTimeAsync(0);
    }

    it('stays on the dashboard when its download fails after it was turned off and on', async () => {
      vi.useFakeTimers();
      const { manager, loadPanel } = setup(['a'], fail);
      await turnOffAndOn(manager);
      expect(loadPanel).toHaveBeenCalledTimes(1);
      expect(document.querySelector('[data-panel="a"]')?.classList.contains('hidden')).toBe(false);
    });

    it('stays hidden when it is turned off while its download fails', async () => {
      vi.useFakeTimers();
      const { manager } = setup(['a'], fail);
      manager.updateAddPanelBlockLabel = manager.syncAllMissionPreviews = () => {};
      manager.ctx.panelSettings.a = { name: 'A', enabled: false, priority: 1 };
      live()[0]!.fire();
      manager.applyPanelSettings();
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('[data-panel="a"]')?.classList.contains('hidden')).toBe(true);
    });

    it('shows the War Room again for an open investigation although the panel is off', async () => {
      vi.useFakeTimers();
      const key = 'investigation-war-room';
      const { manager } = setup([key], fail);
      manager.updateAddPanelBlockLabel = manager.syncAllMissionPreviews = () => {};
      manager.ctx.panelSettings[key] = { name: 'War Room', enabled: false, priority: 1 };
      manager.applyPanelSettings();
      manager.ctx.activeInvestigationOverlayId = 'investigation-1';
      manager.applyPanelSettings();
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector(`[data-panel="${key}"]`)?.classList.contains('hidden')).toBe(false);
    });

    it('retries Live News when a channel change is what asked for it', async () => {
      vi.useFakeTimers();
      const { manager, loadPanel } = setup([], fail);
      manager.lazyPanelRegistrations.set('live-news', {});
      manager.deferPanelMount('live-news', null, document.getElementById('panelsGrid'), false);
      manager.ctx.panelSettings['live-news'] = { name: 'Live News', enabled: true, priority: 1 };
      manager.mountLiveNewsIfReady();
      expect(loadPanel).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      live()[0]?.fire();
      expect(loadPanel).toHaveBeenCalledTimes(2);
    });

    it('shows no error for a panel whose code decides there is nothing to show', async () => {
      vi.useFakeTimers();
      const { manager, loadPanel } = setup([]);
      let channels = false;
      loadPanel.mockImplementation(() => manager.importPanel(
        'live-news', async () => ({ LiveNewsPanel: Panel }), 'LiveNewsPanel',
        () => (channels ? new Panel({ id: 'live-news', title: 'Live News' }) : null),
      ));
      manager.mountPanelElement = manager.afterPanelMounted = vi.fn();
      manager.ctx.panelSettings['live-news'] = { name: 'Live News', enabled: true, priority: 1 };
      manager.lazyPanelRegistrations.set('live-news', {});
      manager.deferPanelMount('live-news', null, document.getElementById('panelsGrid'), true);
      live()[0]!.fire();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(document.querySelector('[data-panel="live-news"]')).toBeNull();
      expect(loadPanel).toHaveBeenCalledTimes(1);

      channels = true;
      manager.mountLiveNewsIfReady();
      await vi.advanceTimersByTimeAsync(0);
      expect(manager.mountPanelElement).toHaveBeenCalledTimes(1);
    });

    it('loads Live News at once when channels arrive after it gave up', async () => {
      const { manager, loadPanel } = await failUntilGivenUp(fail);
      const deferred = manager.deferredPanelMounts.get('a');
      manager.deferredPanelMounts.set('live-news', deferred);
      manager.lazyPanelRegistrations.set('live-news', {});
      expect(countdown()).toBe('Retrying... (14s)');
      manager.mountLiveNewsIfReady();
      expect(loadPanel).toHaveBeenLastCalledWith('live-news');
    });

    it('reserves the locked size for a locked panel', async () => {
      vi.useFakeTimers();
      turnOn(fail, true);
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('[data-panel="a"]')?.classList.contains('panel-is-locked')).toBe(true);
    });

    it('leaves no shell behind for a panel that is turned off again', async () => {
      vi.useFakeTimers();
      const { manager } = turnOn(fail);
      manager.ctx.panelSettings.a.enabled = false;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(document.querySelector('[data-panel="a"]')).toBeNull();
    });
  });

  it('imports nothing when the connection drops while a stylesheet is restored', async () => {
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/assets/grid-disruption-clock-AbC12345.css';
    const hanging = document.createElement('link');
    link.cloneNode = () => hanging;
    vi.useFakeTimers();
    try {
      installChunkReloadGuard('build-A', { storages: [], reload: () => {}, fetch: async () => new Response('', { status: 503 }) });
      document.head.append(link);
      link.dispatchEvent(new Event('error'));
      const { manager } = setup([]);
      delete manager.loadRegisteredPanel;
      const load = vi.fn(async () => null);
      manager.lazyPanelRegistrations.set('a', { load, loading: null });
      const loading = manager.loadRegisteredPanel('a');
      onLine.mockReturnValue(false);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await loading).toBeNull();
      expect(load).not.toHaveBeenCalled();

      onLine.mockReturnValue(true);
      hanging.dispatchEvent(new Event('load'));
      await manager.loadRegisteredPanel('a');
      expect(load).toHaveBeenCalledTimes(1);
    } finally {
      onLine.mockRestore();
      // The retry timer is module state that the next test would inherit.
      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
      hanging.remove();
    }
  });

  it('tries at once when the connection returns', async () => {
    const { loadPanel } = await failUntilGivenUp(fail);
    window.dispatchEvent(new Event('online'));
    live().slice(-1)[0]!.fire();
    await vi.advanceTimersByTimeAsync(0);
    expect(loadPanel).toHaveBeenCalledTimes(5);
  });

  it('stops counting when the dashboard is destroyed', async () => {
    const { manager, loadPanel } = await failUntilGivenUp(fail);
    // Fields the constructor sets and this stub skips.
    Object.assign(manager, {
      checkoutReturnFocusController: new AbortController(),
      applyTimeRangeFilterDebounced: { cancel: () => {} },
      panelDragCleanupHandlers: [],
      missionPreviews: new Map(),
      proActivationController: { destroy: () => {} },
      passkeyOfferController: { destroy: () => {} },
    });
    Object.assign(manager.ctx, { newsPanels: {}, newsCategoryPanelKeys: new Map() });
    manager.destroy();
    expect(countdown()).toBe('Retrying... (14s)');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(countdown()).toBe('Retrying... (14s)');
    window.dispatchEvent(new Event('online'));
    expect(live()).toEqual([]);
    expect(loadPanel).toHaveBeenCalledTimes(4);
  });
});

describe('lazy stylesheet that failed to download', () => {
  it('is requested again until it loads, without blocking the import on another failure', async () => {
    vi.useFakeTimers();
    const { settings } = (window as unknown as { happyDOM: { settings: { handleDisabledFileLoadingAsSuccess: boolean } } }).happyDOM;
    const loadsSucceed = (value: boolean) => { settings.handleDisabledFileLoadingAsSuccess = value; };
    const current = () => document.head.querySelector('link[href*="grid-disruption-clock"]');
    installChunkReloadGuard('build-A', { storages: [], reload: () => {}, fetch: async () => new Response('', { status: 503 }) });
    try {
      expect(restoreFailedStylesheets()).toBeNull();
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = '/assets/grid-disruption-clock-AbC12345.css';
      loadsSucceed(false);
      document.head.append(link);

      await restoreFailedStylesheets();
      const second = current();
      expect(second).not.toBe(link);

      loadsSucceed(true);
      await restoreFailedStylesheets();
      expect(current()).not.toBe(second);
      expect(restoreFailedStylesheets()).toBeNull();
    } finally {
      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
      loadsSucceed(false);
      current()?.remove();
    }
  });

  // The panel is already mounted then, so no import asks for the stylesheet again.
  it('is requested again after its panel mounted, without an online event', async () => {
    const { settings } = (window as unknown as { happyDOM: { settings: { handleDisabledFileLoadingAsSuccess: boolean } } }).happyDOM;
    const current = () => document.head.querySelector('link[href*="grid-disruption-clock"]');
    vi.useFakeTimers();
    try {
      installChunkReloadGuard('build-A', { storages: [], reload: () => {}, fetch: async () => new Response('', { status: 503 }) });
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = '/assets/grid-disruption-clock-AbC12345.css';
      settings.handleDisabledFileLoadingAsSuccess = false;
      document.head.append(link);
      void restoreFailedStylesheets();
      const unstyled = current();
      await vi.advanceTimersByTimeAsync(14_000);
      expect(current()).toBe(unstyled);

      await vi.advanceTimersByTimeAsync(1_500);
      const second = current();
      expect(second).not.toBe(unstyled);

      settings.handleDisabledFileLoadingAsSuccess = true;
      await vi.advanceTimersByTimeAsync(30_000);
      const loaded = current();
      expect(loaded).not.toBe(second);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(current()).toBe(loaded);
    } finally {
      settings.handleDisabledFileLoadingAsSuccess = false;
      current()?.remove();
      vi.useRealTimers();
    }
  });

  // The Happy theme is a stylesheet of its own, with no panel to ask for it again.
  it('is requested again when nothing else asks for it', async () => {
    const { settings } = (window as unknown as { happyDOM: { settings: { handleDisabledFileLoadingAsSuccess: boolean } } }).happyDOM;
    const current = () => document.head.querySelector('link[href*="happy-theme"]');
    vi.useFakeTimers();
    try {
      installChunkReloadGuard('build-A', { storages: [], reload: () => {}, fetch: async () => new Response('', { status: 503 }) });
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = '/assets/happy-theme-AbC12345.css';
      settings.handleDisabledFileLoadingAsSuccess = false;
      document.head.append(link);
      settings.handleDisabledFileLoadingAsSuccess = true;
      await vi.advanceTimersByTimeAsync(180_000);
      expect(current()).not.toBe(link);
    } finally {
      settings.handleDisabledFileLoadingAsSuccess = false;
      current()?.remove();
      vi.useRealTimers();
    }
  });

  it.each([
    ['still there keeps the page', new Response('', { headers: { 'content-type': 'text/css' } }), 0],
    ['gone reloads once', new Response('', { status: 404 }), 1],
  ])('that is %s after a failed retry', async (_case, response, expected) => {
    const { settings } = (window as unknown as { happyDOM: { settings: { handleDisabledFileLoadingAsSuccess: boolean } } }).happyDOM;
    const reload = vi.fn();
    vi.useFakeTimers();
    try {
      installChunkReloadGuard('build-A', { storages: [localStorage], reload, fetch: async () => response });
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = `/assets/retry-${expected}-AbC12345.css`;
      settings.handleDisabledFileLoadingAsSuccess = false;
      document.head.append(link);
      await restoreFailedStylesheets();
      await vi.advanceTimersByTimeAsync(0);
      expect(reload).toHaveBeenCalledTimes(expected);
    } finally {
      settings.handleDisabledFileLoadingAsSuccess = true;
      await restoreFailedStylesheets();
      settings.handleDisabledFileLoadingAsSuccess = false;
      document.head.querySelector('link[href*="/assets/retry-"]')?.remove();
      vi.useRealTimers();
      localStorage.clear();
    }
  });

  it('holds back panels for five seconds at most when its request hangs', async () => {
    vi.useFakeTimers();
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/assets/grid-disruption-clock-AbC12345.css';
    const hanging = document.createElement('link');
    link.cloneNode = () => hanging;
    try {
      installChunkReloadGuard('build-A', { storages: [], reload: () => {}, fetch: async () => new Response('', { status: 503 }) });
      document.head.append(link);
      link.dispatchEvent(new Event('error'));
      let settled = false;
      void restoreFailedStylesheets()?.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(4_900);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
      hanging.remove();
    }
  });
});

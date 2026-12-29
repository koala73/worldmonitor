import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  bannerReady: null as { resolve: () => void; reject: (err: Error) => void; promise: Promise<void> } | null,
  deliveredAlerts: [] as Array<{ id: string }>,
  bannerDestroys: 0,
  hudReady: null as { resolve: () => void; promise: Promise<void> } | null,
  hudOpens: 0,
  hudCloses: 0,
  pizzintStatusCalls: [] as unknown[],
  pizzintTensionCalls: [] as unknown[],
  pizzintShowCalls: 0,
  pizzintHideCalls: 0,
  failWildfires: false,
  failUnrest: false,
  failClimate: false,
  failNo2: false,
  failGeoConvergence: false,
  geoAlertsNear: vi.fn(() => ({ cellId: 'c1', count: 2 })),
  geoDetectConvergence: vi.fn(() => [{ id: 'g1' }]),
}));

function makeDeferred() {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

vi.mock('@/components/BreakingNewsBanner', async () => {
  if (mocks.bannerReady) await mocks.bannerReady.promise;
  return {
    BreakingNewsBanner: class {
      deliverAlert(alert: { id: string }): void { mocks.deliveredAlerts.push(alert); }
      destroy(): void { mocks.bannerDestroys += 1; }
    },
  };
});

vi.mock('@/components/PizzIntIndicator', () => ({
  PizzIntIndicator: class {
    getElement(): HTMLElement { return document.createElement('div'); }
    show(): void { mocks.pizzintShowCalls += 1; }
    hide(): void { mocks.pizzintHideCalls += 1; }
    updateStatus(s: unknown): void { mocks.pizzintStatusCalls.push(s); }
    updateTensions(t: unknown): void { mocks.pizzintTensionCalls.push(t); }
  },
}));

vi.mock('@/components/AnalystFloatingHud', async () => {
  if (mocks.hudReady) await mocks.hudReady.promise;
  return {
    AnalystFloatingHud: class {
      getMobileStripElement(): HTMLElement { return document.createElement('div'); }
      getDockElement(): HTMLElement { return document.createElement('div'); }
      getBackdropElement(): HTMLElement { return document.createElement('div'); }
      getWindowElement(): HTMLElement { return document.createElement('div'); }
      open(): Promise<boolean> { mocks.hudOpens += 1; return Promise.resolve(true); }
      close(): void { mocks.hudCloses += 1; }
      destroy(): void {}
    },
  };
});

vi.mock('@/services/wildfires', () => {
  if (mocks.failWildfires) throw new Error('wildfires chunk 404');
  return {
    fetchAllFires: vi.fn(async () => ({ skipped: false, regions: {}, totalCount: 0 })),
    flattenFires: vi.fn(() => []),
    summarizeFires: vi.fn(() => ({})),
    toMapFires: vi.fn(() => []),
  };
});

vi.mock('@/services/unrest', () => {
  if (mocks.failUnrest) throw new Error('unrest chunk 404');
  return {
    fetchProtestEvents: vi.fn(async () => ({ events: [], sources: { acled: 0, gdelt: 0 } })),
    getProtestStatus: vi.fn(() => ({ acledConfigured: true })),
  };
});

vi.mock('@/services/climate', () => {
  if (mocks.failClimate) throw new Error('climate chunk 404');
  return {
    fetchReservoirLevels: vi.fn(async () => ({ ok: true, snapshot: { reservoirs: [] } })),
  };
});

vi.mock('@/services/no2-activity', () => {
  if (mocks.failNo2) throw new Error('no2 chunk 404');
  return {
    getNo2ActivityData: vi.fn(async () => null),
  };
});

vi.mock('@/services/earthquakes', () => ({
  fetchEarthquakes: vi.fn(async () => [{ id: 'eq1', place: 'Test', magnitude: 5.5, lat: 10, lon: 20, depth: 10, time: new Date() }]),
}));

vi.mock('@/services/eonet', () => ({
  fetchNaturalEvents: vi.fn(async () => [{ id: 'ev1', title: 'Storm', category: 'storms', lat: 12, lon: 22, date: new Date() }]),
}));

vi.mock('@/services/geo-convergence', () => {
  if (mocks.failGeoConvergence) throw new Error('geo-convergence chunk 404');
  return {
    ingestEarthquakes: vi.fn(),
    ingestProtests: vi.fn(),
    ingestFlights: vi.fn(),
    ingestVessels: vi.fn(),
    detectGeoConvergence: vi.fn(() => []),
    geoConvergenceToSignal: vi.fn(),
    getAlertsNearLocation: mocks.geoAlertsNear,
    detectConvergence: mocks.geoDetectConvergence,
  };
});

import type { AppContext } from '@/app/app-context';
import { EventHandlerManager } from '@/app/event-handlers';

beforeEach(() => {
  mocks.bannerReady = null;
  mocks.deliveredAlerts = [];
  mocks.bannerDestroys = 0;
  mocks.hudReady = null;
  mocks.hudOpens = 0;
  mocks.hudCloses = 0;
  mocks.pizzintStatusCalls = [];
  mocks.pizzintTensionCalls = [];
  mocks.pizzintShowCalls = 0;
  mocks.pizzintHideCalls = 0;
  mocks.failWildfires = false;
  mocks.failUnrest = false;
  mocks.failClimate = false;
  mocks.failNo2 = false;
  mocks.failGeoConvergence = false;
  mocks.geoAlertsNear.mockClear();
  mocks.geoDetectConvergence.mockClear();
  document.body.innerHTML = '<div id="app"><div class="header"><div class="header-left"></div></div><div id="panelsGrid"></div></div>';
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('App early wm:breaking-news buffer and replay', () => {
  it('buffers up to 10 early alerts while BreakingNewsBanner loads and replays them on mount', async () => {
    vi.resetModules();
    mocks.bannerReady = makeDeferred();
    const { App: FreshApp } = await import('@/App');
    const app = new FreshApp('app') as unknown as {
      initBreakingAlerts: () => Promise<void>;
      destroy: () => void;
    };

    const initPromise = app.initBreakingAlerts();
    for (let i = 1; i <= 12; i += 1) {
      document.dispatchEvent(new CustomEvent('wm:breaking-news', { detail: { id: `alert-${i}` } }));
    }
    mocks.bannerReady.resolve();
    await initPromise;

    expect(mocks.deliveredAlerts.map((a) => a.id)).toEqual([
      'alert-3', 'alert-4', 'alert-5', 'alert-6', 'alert-7',
      'alert-8', 'alert-9', 'alert-10', 'alert-11', 'alert-12',
    ]);
    app.destroy();
  });

  it('detaches buffer and skips replay if App is destroyed before banner import resolves', async () => {
    vi.resetModules();
    mocks.bannerReady = makeDeferred();
    const { App: FreshApp } = await import('@/App');
    const app = new FreshApp('app') as unknown as {
      initBreakingAlerts: () => Promise<void>;
      destroy: () => void;
    };

    const initPromise = app.initBreakingAlerts();
    document.dispatchEvent(new CustomEvent('wm:breaking-news', { detail: { id: 'early-1' } }));
    app.destroy();
    mocks.bannerReady.resolve();
    await initPromise;

    expect(mocks.deliveredAlerts).toHaveLength(0);
  });

  it('detaches early buffer cleanly when BreakingNewsBanner import rejects', async () => {
    vi.resetModules();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.doMock('@/components/BreakingNewsBanner', () => {
      throw new Error('banner chunk 404');
    });
    try {
      const { App: FreshApp } = await import('@/App');
      const app = new FreshApp('app') as unknown as {
        initBreakingAlerts: () => Promise<void>;
        earlyBreakingAlertListener: ((e: Event) => void) | null;
        destroy: () => void;
      };

      const initPromise = app.initBreakingAlerts();
      document.dispatchEvent(new CustomEvent('wm:breaking-news', { detail: { id: 'early-err' } }));
      await initPromise;

      expect(app.earlyBreakingAlertListener).toBeNull();
      expect(mocks.deliveredAlerts).toHaveLength(0);
      expect(warnSpy).toHaveBeenCalled();
      app.destroy();
    } finally {
      vi.doUnmock('@/components/BreakingNewsBanner');
    }
  });
});

describe('PizzIntIndicator first-reading replay', () => {
  it('replays cached data reading when indicator chunk finishes mounting after loadPizzInt', async () => {
    const container = document.getElementById('app')!;
    const status = { defconLevel: 3, locationsMonitored: 5 } as never;
    const tensions = [{ pair: 'US-CN', score: 0.7 }] as never;
    const ctx = {
      container,
      isDestroyed: false,
      pizzintIndicator: null,
      pizzintLatest: { kind: 'data', status, tensions },
    } as unknown as AppContext;

    const mgr = new EventHandlerManager(ctx, {} as never);
    mgr.setupPizzIntIndicator();
    await vi.waitFor(() => {
      expect(mocks.pizzintShowCalls).toBe(1);
    });
    expect(mocks.pizzintStatusCalls).toEqual([status]);
    expect(mocks.pizzintTensionCalls).toEqual([tensions]);
  });

  it('replays error hide state when initial PizzINT fetch failed before indicator mounted', async () => {
    const container = document.getElementById('app')!;
    const ctx = {
      container,
      isDestroyed: false,
      pizzintIndicator: null,
      pizzintLatest: { kind: 'error' },
    } as unknown as AppContext;

    const mgr = new EventHandlerManager(ctx, {} as never);
    mgr.setupPizzIntIndicator();
    await vi.waitFor(() => {
      expect(mocks.pizzintHideCalls).toBe(1);
    });
    expect(mocks.pizzintShowCalls).toBe(0);
  });
});

describe('AnalystFloatingHud open-epoch cancellation', () => {
  it('cancels a pending wm:open-analyst presentation when the dashboard tab changes mid-import', async () => {
    vi.resetModules();
    mocks.hudReady = makeDeferred();
    const { PanelLayoutManager: FreshPanelLayoutManager } = await import('@/app/panel-layout');
    const container = document.getElementById('app')!;
    const ctx = {
      container,
      isDestroyed: false,
      panelSettings: {},
      panels: {},
      newsPanels: {},
      newsCategoryPanelKeys: new Map(),
      map: null,
    } as unknown as AppContext;
    const layout = new FreshPanelLayoutManager(ctx, {} as never) as unknown as {
      setupAnalystFloatingHud: () => void;
      analystHudOpenEpoch: number;
      destroy: () => void;
    };

    layout.setupAnalystFloatingHud();
    const detail: { surface: string; presentation?: Promise<boolean> } = { surface: 'command-palette' };
    window.dispatchEvent(new CustomEvent('wm:open-analyst', { detail, cancelable: true }));

    // Simulate tab switch invalidating the open epoch before HUD chunk resolves.
    layout.analystHudOpenEpoch += 1;
    mocks.hudReady.resolve();
    const presented = await detail.presentation;

    expect(presented).toBe(false);
    expect(mocks.hudOpens).toBe(0);
    layout.destroy();
  });
});

describe('geo-convergence-lazy helper', () => {
  it('returns empty results before load, retries after rejection, and delegates once loaded', async () => {
    vi.resetModules();
    mocks.failGeoConvergence = true;
    const lazy = await import('@/services/geo-convergence-lazy');

    expect(lazy.getLoadedAlertsNearLocation(10, 20, 100)).toBeNull();
    expect(lazy.detectLoadedConvergence()).toEqual([]);

    await expect(lazy.getGeoConvergenceModule()).rejects.toThrow();

    // Retry succeeds after failure reset loadingPromise.
    mocks.failGeoConvergence = false;
    await lazy.getGeoConvergenceModule();
    expect(lazy.getLoadedAlertsNearLocation(10, 20, 100)).toEqual({ cellId: 'c1', count: 2 });
    expect(lazy.detectLoadedConvergence()).toEqual([{ id: 'g1' }]);
  });
});

describe('DataLoaderManager dynamic chunk failure resilience', () => {
  it('routes wildfires chunk rejection through loadFirmsData error handler', async () => {
    vi.resetModules();
    mocks.failWildfires = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { DataLoaderManager: FreshLoader } = await import('@/app/data-loader');
    const statusPanel = { updateApi: vi.fn(), updateFeed: vi.fn() };
    const satelliteFiresPanel = { showError: vi.fn(), showConfigError: vi.fn(), update: vi.fn() };
    const loader = new FreshLoader({
      isDestroyed: false,
      map: { setFires: vi.fn() },
      statusPanel,
      intelligenceCache: {},
      panels: { 'satellite-fires': satelliteFiresPanel },
    } as unknown as AppContext, {
      renderCriticalBanner: () => {},
      refreshOpenCountryBrief: () => {},
    });

    await expect(loader.loadFirmsData()).resolves.toBeUndefined();
    expect(satelliteFiresPanel.showError).toHaveBeenCalled();
    expect(statusPanel.updateApi).toHaveBeenCalledWith('FIRMS', { status: 'error' });
  });

  it('routes unrest chunk rejection through loadProtests error handler', async () => {
    vi.resetModules();
    mocks.failUnrest = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { DataLoaderManager: FreshLoader } = await import('@/app/data-loader');
    const statusPanel = { updateApi: vi.fn(), updateFeed: vi.fn() };
    const map = { setProtests: vi.fn(), setLayerReady: vi.fn() };
    const loader = new FreshLoader({
      isDestroyed: false,
      map,
      statusPanel,
      intelligenceCache: {},
      panels: {},
    } as unknown as AppContext, {
      renderCriticalBanner: () => {},
      refreshOpenCountryBrief: () => {},
    });

    await expect(loader.loadProtests()).resolves.toBeUndefined();
    expect(statusPanel.updateFeed).toHaveBeenCalledWith('Protests', expect.objectContaining({ status: 'error' }));
  });

  it('routes climate and no2-activity chunk rejections to clean error/layerReady states', async () => {
    vi.resetModules();
    mocks.failClimate = true;
    mocks.failNo2 = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { DataLoaderManager: FreshLoader } = await import('@/app/data-loader');
    const map = { setReservoirLevels: vi.fn(), setNo2Activity: vi.fn(), setLayerReady: vi.fn(), isDeckGLActive: () => true };
    const reservoirPanel = { setResult: vi.fn() };
    const loader = new FreshLoader({
      isDestroyed: false,
      map,
      statusPanel: { updateApi: vi.fn(), updateFeed: vi.fn() },
      intelligenceCache: {},
      panels: { 'reservoir-levels': reservoirPanel },
    } as unknown as AppContext, {
      renderCriticalBanner: () => {},
      refreshOpenCountryBrief: () => {},
    });

    await expect(loader.loadReservoirLevels()).resolves.toBeUndefined();
    expect(reservoirPanel.setResult).toHaveBeenCalledWith({ ok: false, snapshot: null });
    expect(map.setLayerReady).toHaveBeenCalledWith('reservoirLevels', false);

    await expect(loader.loadNo2Activity()).resolves.toBeUndefined();
    expect(map.setLayerReady).toHaveBeenCalledWith('no2Activity', false);
  });

  it('completes loadNatural (USGS, EONET, layerReady) even when optional geo-convergence chunk fails', async () => {
    vi.resetModules();
    mocks.failGeoConvergence = true;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { DataLoaderManager: FreshLoader } = await import('@/app/data-loader');
    const statusPanel = { updateApi: vi.fn(), updateFeed: vi.fn() };
    const map = { setEarthquakes: vi.fn(), setNaturalEvents: vi.fn(), setLayerReady: vi.fn() };
    const loader = new FreshLoader({
      isDestroyed: false,
      map,
      statusPanel,
      intelligenceCache: {},
      panels: {},
    } as unknown as AppContext, {
      renderCriticalBanner: () => {},
      refreshOpenCountryBrief: () => {},
      refreshOpenCountryTimeline: () => {},
    });
    vi.spyOn(loader as unknown as { loadImdCycloneMarine: () => Promise<unknown> }, 'loadImdCycloneMarine')
      .mockResolvedValue({ cycloneEvents: [], coverageState: 'disabled' });

    await expect(loader.loadNatural()).resolves.toBeUndefined();
    expect(map.setEarthquakes).toHaveBeenCalledTimes(1);
    expect(map.setNaturalEvents).toHaveBeenCalledTimes(1);
    expect(statusPanel.updateApi).toHaveBeenCalledWith('USGS', { status: 'ok' });
    expect(statusPanel.updateApi).toHaveBeenCalledWith('NASA EONET', { status: 'ok' });
    expect(map.setLayerReady).toHaveBeenCalledWith('natural', true);
  });

  it('swallows imagery chunk rejection cleanly in loadImageryFootprints without unhandled rejection', async () => {
    vi.resetModules();
    vi.doMock('@/services/imagery', () => {
      throw new Error('imagery chunk 404');
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const { DataLoaderManager: FreshLoader } = await import('@/app/data-loader');
      const loader = new FreshLoader({
        isDestroyed: false,
        mapLayers: { satellites: true },
        map: { isGlobeMode: () => false, getBbox: () => '-10,-10,10,10', setImageryScenes: vi.fn() },
        statusPanel: { updateApi: vi.fn(), updateFeed: vi.fn() },
        intelligenceCache: {},
        panels: {},
      } as unknown as AppContext, {
        renderCriticalBanner: () => {},
        refreshOpenCountryBrief: () => {},
      }) as unknown as { loadImageryFootprints: () => void };

      loader.loadImageryFootprints();
      await new Promise((r) => setTimeout(r, 30));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      vi.doUnmock('@/services/imagery');
    }
  });

  it('exits learning mode via lazy cached-risk-scores localStorage prime before running gated analyses', async () => {
    vi.resetModules();
    localStorage.setItem('wm:risk-scores', JSON.stringify({
      savedAt: Date.now(),
      data: {
        cii: [{
          code: 'UA',
          name: 'Ukraine',
          score: 80,
          level: 'high',
          trend: 'stable',
          change24h: 2,
          components: { unrest: 20, conflict: 30, security: 20, information: 10 },
          lastUpdated: new Date().toISOString(),
        }],
        strategicRisk: {
          score: 70,
          level: 'high',
          trend: 'stable',
          lastUpdated: new Date().toISOString(),
          contributors: [],
        },
        protestCount: 10,
        computedAt: Date.now(),
        cached: true,
      },
    }));
    try {
      const { isInLearningMode } = await import('@/services/country-instability');
      const { DataLoaderManager: FreshLoader } = await import('@/app/data-loader');
      // Before cached-risk-scores is imported, learning mode starts true.
      expect(isInLearningMode()).toBe(true);

      const loader = new FreshLoader({
        isDestroyed: false,
        map: null,
        statusPanel: null,
        intelligenceCache: {},
        panels: {},
      } as unknown as AppContext, {
        renderCriticalBanner: () => {},
        refreshOpenCountryBrief: () => {},
      }) as unknown as { isStillInLearningMode: () => Promise<boolean> };

      await expect(loader.isStillInLearningMode()).resolves.toBe(false);
      expect(isInLearningMode()).toBe(false);
    } finally {
      localStorage.removeItem('wm:risk-scores');
    }
  });
});

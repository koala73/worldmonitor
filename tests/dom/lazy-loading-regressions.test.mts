import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppContext } from '@/app/app-context';
import { BILLING_BANNER_DISMISS_KEYS } from '@/services/billing-state';

function makeDeferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  document.body.innerHTML = '<div id="app"><div class="header"><div class="header-left"></div></div><div id="panelsGrid"></div></div>';
  sessionStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('@/services/clerk');
  vi.doUnmock('@/services/widget-store');
  vi.doUnmock('@/components/AnalystFloatingHud');
  vi.doUnmock('@/components/payment-failure-banner');
  vi.doUnmock('@/services/billing');
  vi.doUnmock('@/services/entitlements');
  vi.doUnmock('@/services/satellites');
  vi.doUnmock('@/services/kindness-data');
  vi.doUnmock('@/services/ukmto-incidents');
  vi.doUnmock('@/utils/corroboration-flag');
  vi.doUnmock('@/services/clustering');
  vi.doUnmock('@/services/analysis-worker');
  vi.doUnmock('@/services/renewable-energy-data');
  vi.doUnmock('@/services/celebration');
  vi.doUnmock('@/config/variant');
  delete (window as unknown as Record<string, unknown>).__wmWebRedirectPatched;
});

describe('runtime.ts premium auth registry', () => {
  it('uses registered Clerk token provider without hitting dynamic import when chunk import would fail', async () => {
    vi.resetModules();
    vi.doMock('@/services/clerk', () => {
      throw new Error('clerk chunk 404');
    });
    vi.doMock('@/services/widget-store', () => {
      throw new Error('widget-store chunk 404');
    });

    const nativeCalls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
    const originalFetch = window.fetch;
    window.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      nativeCalls.push({ input, init });
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    try {
      const {
        installWebApiRedirect,
        registerBrowserTesterKeyProvider,
        registerClerkTokenProvider,
      } = await import('@/services/runtime');
      registerBrowserTesterKeyProvider(() => '');
      registerClerkTokenProvider(async () => 'jwt_registered_token');

      installWebApiRedirect();
      await window.fetch('/api/chat-analyst', { method: 'POST', body: '{}' });

      expect(nativeCalls).toHaveLength(1);
      const headers = new Headers(nativeCalls[0]!.init?.headers);
      expect(headers.get('Authorization')).toBe('Bearer jwt_registered_token');

      registerBrowserTesterKeyProvider(null);
      registerClerkTokenProvider(null);
    } finally {
      window.fetch = originalFetch;
    }
  });
});

describe('PanelLayoutManager lazy billing banner and analyst HUD regressions', () => {
  it('clears BILLING_BANNER_DISMISS_KEYS on healthy billing state without importing the banner chunk', async () => {
    vi.resetModules();
    const future = Date.now() + 86_400_000;
    const subListeners: Array<() => void> = [];
    let currentSub: Record<string, unknown> | null = { status: 'active', currentPeriodEnd: future };
    const bannerInit = vi.fn(() => () => {});

    vi.doMock('@/services/billing', () => ({
      getSubscription: () => currentSub,
      onSubscriptionChange: (fn: () => void) => {
        subListeners.push(fn);
        fn();
        return () => {
          const idx = subListeners.indexOf(fn);
          if (idx >= 0) subListeners.splice(idx, 1);
        };
      },
    }));
    vi.doMock('@/services/entitlements', () => ({
      getEntitlementState: () => ({ status: 'active', planKey: 'pro', validUntil: future }),
      onEntitlementChange: () => () => {},
    }));
    vi.doMock('@/components/payment-failure-banner', () => ({
      initPaymentFailureBanner: bannerInit,
    }));

    for (const key of BILLING_BANNER_DISMISS_KEYS) {
      sessionStorage.setItem(key, '1');
    }

    const { PanelLayoutManager } = await import('@/app/panel-layout');
    const mgr = Object.create(PanelLayoutManager.prototype) as {
      ctx: { isDestroyed: boolean };
      installLazyPaymentFailureBanner: () => () => void;
    };
    mgr.ctx = { isDestroyed: false };

    const cleanup = mgr.installLazyPaymentFailureBanner();
    try {
      // Healthy state cleared every dismissal key without loading the banner chunk.
      expect(bannerInit).not.toHaveBeenCalled();
      for (const key of BILLING_BANNER_DISMISS_KEYS) {
        expect(sessionStorage.getItem(key)).toBeNull();
      }

      // A later on_hold episode in the same tab now loads and renders the banner.
      currentSub = { status: 'on_hold', currentPeriodEnd: future };
      for (const fn of [...subListeners]) fn();
      await vi.waitFor(() => {
        expect(bannerInit).toHaveBeenCalledTimes(1);
      });
    } finally {
      cleanup();
    }
  });

  it('revealAnalystPanel awaits an in-flight lazy HUD load instead of scrolling the grid', async () => {
    vi.resetModules();
    const deferred = makeDeferred<void>();
    const hudOpens: Array<{ surface?: string; angle?: string }> = [];

    vi.doMock('@/components/AnalystFloatingHud', async () => {
      await deferred.promise;
      return {
        AnalystFloatingHud: class {
          getMobileStripElement() { return document.createElement('div'); }
          getDockElement() { return document.createElement('div'); }
          getBackdropElement() { return document.createElement('div'); }
          getWindowElement() { return document.createElement('div'); }
          open(opts: { surface?: string; angle?: string }) {
            hudOpens.push(opts);
            return Promise.resolve(true);
          }
          close() {}
          destroy() {}
        },
      };
    });

    const { PanelLayoutManager } = await import('@/app/panel-layout');
    const container = document.getElementById('app')!;
    const mgr = Object.create(PanelLayoutManager.prototype) as {
      ctx: AppContext;
      analystFloatingHud: unknown;
      analystMobileStripPlaceholder: HTMLElement | null;
      analystHudInitGeneration: number;
      analystHudOpenEpoch: number;
      analystHudReadyPromise: Promise<unknown> | null;
      loadAnalystFloatingHud: (() => Promise<unknown>) | null;
      boundOpenAnalystHandler: ((e: Event) => void) | null;
      setupAnalystFloatingHud: () => void;
      revealAnalystPanel: (attemptsLeft?: number, surface?: string) => void;
    };
    mgr.ctx = {
      isDestroyed: false,
      container,
      panels: {},
      panelSettings: {},
    } as unknown as AppContext;
    mgr.analystFloatingHud = null;
    mgr.analystMobileStripPlaceholder = null;
    mgr.analystHudInitGeneration = 0;
    mgr.analystHudOpenEpoch = 0;
    mgr.analystHudReadyPromise = null;
    mgr.loadAnalystFloatingHud = null;
    mgr.boundOpenAnalystHandler = null;

    const scrollIntoView = vi.fn();
    const gridSlot = document.createElement('div');
    gridSlot.dataset.panel = 'chat-analyst';
    gridSlot.scrollIntoView = scrollIntoView;
    container.appendChild(gridSlot);

    mgr.setupAnalystFloatingHud();
    mgr.revealAnalystPanel(12, 'activation');
    expect(scrollIntoView).not.toHaveBeenCalled();

    deferred.resolve();
    await vi.waitFor(() => {
      expect(hudOpens).toHaveLength(1);
    });
    expect(hudOpens[0]).toEqual({ surface: 'activation', angle: 'open' });
    expect(scrollIntoView).not.toHaveBeenCalled();

    if (mgr.boundOpenAnalystHandler) {
      window.removeEventListener('wm:open-analyst', mgr.boundOpenAnalystHandler);
    }
  });

  it('revealAnalystPanel retries loadHud() after an initial boot chunk failure', async () => {
    vi.resetModules();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let attempts = 0;
    const hudOpens: Array<{ surface?: string; angle?: string }> = [];

    vi.doMock('@/components/AnalystFloatingHud', () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('hud chunk 404');
      }
      return {
        AnalystFloatingHud: class {
          getMobileStripElement() { return document.createElement('div'); }
          getDockElement() { return document.createElement('div'); }
          getBackdropElement() { return document.createElement('div'); }
          getWindowElement() { return document.createElement('div'); }
          open(opts: { surface?: string; angle?: string }) {
            hudOpens.push(opts);
            return Promise.resolve(true);
          }
          close() {}
          destroy() {}
        },
      };
    });

    const { PanelLayoutManager } = await import('@/app/panel-layout');
    const container = document.getElementById('app')!;
    const mgr = Object.create(PanelLayoutManager.prototype) as {
      ctx: AppContext;
      analystFloatingHud: unknown;
      analystMobileStripPlaceholder: HTMLElement | null;
      analystHudInitGeneration: number;
      analystHudOpenEpoch: number;
      analystHudReadyPromise: Promise<unknown> | null;
      loadAnalystFloatingHud: (() => Promise<unknown>) | null;
      boundOpenAnalystHandler: ((e: Event) => void) | null;
      setupAnalystFloatingHud: () => void;
      revealAnalystPanel: (attemptsLeft?: number, surface?: string) => void;
    };
    mgr.ctx = {
      isDestroyed: false,
      container,
      panels: {},
      panelSettings: {},
    } as unknown as AppContext;
    mgr.analystFloatingHud = null;
    mgr.analystMobileStripPlaceholder = null;
    mgr.analystHudInitGeneration = 0;
    mgr.analystHudOpenEpoch = 0;
    mgr.analystHudReadyPromise = null;
    mgr.loadAnalystFloatingHud = null;
    mgr.boundOpenAnalystHandler = null;

    mgr.setupAnalystFloatingHud();
    await vi.waitFor(() => {
      expect(mgr.analystHudReadyPromise).toBeNull();
    });
    expect(attempts).toBe(1);

    mgr.revealAnalystPanel(12, 'activation');
    await vi.waitFor(() => {
      expect(hudOpens).toHaveLength(1);
    });
    expect(attempts).toBe(2);
    expect(hudOpens[0]).toEqual({ surface: 'activation', angle: 'open' });

    if (mgr.boundOpenAnalystHandler) {
      window.removeEventListener('wm:open-analyst', mgr.boundOpenAnalystHandler);
    }
  });
});

describe('DataLoaderManager lazy-loading regressions', () => {
  it('guards loadSatellites against chunk failure and cancels propagation when layer is disabled mid-load', async () => {
    vi.resetModules();
    vi.spyOn(console, 'error').mockImplementation(() => {});

    // Case A: chunk failure must not reject loadDataForLayer('satellites') and must still run loadImageryFootprints.
    vi.doMock('@/services/satellites', () => {
      throw new Error('satellites chunk 404');
    });

    const { DataLoaderManager } = await import('@/app/data-loader');
    const loadImageryFootprints = vi.fn();
    const setLayerLoading = vi.fn();
    const setSatellites = vi.fn();
    const loaderA = new DataLoaderManager({
      isDestroyed: false,
      inFlight: new Set(),
      mapLayers: { satellites: true },
      map: { setLayerLoading, setSatellites },
      panels: {},
      panelSettings: {},
      intelligenceCache: {},
    } as unknown as AppContext, {
      renderCriticalBanner: () => {},
      refreshOpenCountryBrief: () => {},
    }) as unknown as {
      loadDataForLayer: (layer: string) => Promise<void>;
      loadImageryFootprints: () => void;
    };
    loaderA.loadImageryFootprints = loadImageryFootprints;

    await expect(loaderA.loadDataForLayer('satellites')).resolves.toBeUndefined();
    expect(loadImageryFootprints).toHaveBeenCalledTimes(1);
    expect(setLayerLoading).toHaveBeenCalledWith('satellites', false);

    // Case B: disabling the layer while fetchSatelliteTLEs is in flight must not start propagation loop.
    vi.resetModules();
    const fetchGate = makeDeferred<Array<{ noradId: string }>>();
    const startPropagationLoop = vi.fn(() => () => {});
    vi.doMock('@/services/satellites', () => ({
      fetchSatelliteTLEs: () => fetchGate.promise,
      initSatRecs: vi.fn(async () => [{ id: 'sat1' }]),
      propagatePositions: vi.fn(() => [{ id: 'sat1', lat: 0, lon: 0 }]),
      setTrackedSatelliteTles: vi.fn(),
      startPropagationLoop,
    }));

    const { DataLoaderManager: FreshLoader } = await import('@/app/data-loader');
    const ctxB = {
      isDestroyed: false,
      inFlight: new Set(),
      mapLayers: { satellites: true },
      map: { setLayerLoading: vi.fn(), setSatellites: vi.fn() },
      panels: {},
      panelSettings: {},
      intelligenceCache: {},
    };
    const loaderB = new FreshLoader(ctxB as unknown as AppContext, {
      renderCriticalBanner: () => {},
      refreshOpenCountryBrief: () => {},
    });

    const pending = loaderB.loadSatellites();
    ctxB.mapLayers.satellites = false;
    loaderB.stopLayerActivity('satellites');
    fetchGate.resolve([{ noradId: '25544' }]);
    await pending;

    expect(ctxB.map.setSatellites).not.toHaveBeenCalled();
    expect(startPropagationLoop).not.toHaveBeenCalled();
  });

  it('does not reject loadDataForLayer when kindness or ukmto-incidents chunks fail', async () => {
    vi.resetModules();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.doMock('@/services/kindness-data', () => {
      throw new Error('kindness chunk 404');
    });
    vi.doMock('@/services/ukmto-incidents', () => {
      throw new Error('ukmto chunk 404');
    });

    const { DataLoaderManager } = await import('@/app/data-loader');
    const loadAisSignals = vi.fn(async () => {});
    const setLayerLoading = vi.fn();
    const loader = new DataLoaderManager({
      isDestroyed: false,
      inFlight: new Set(),
      mapLayers: { kindness: true, ais: true },
      map: { setLayerLoading, setKindnessData: vi.fn(), setUkmtoSnapshot: vi.fn() },
      panels: {},
      panelSettings: { 'ukmto-incidents': { enabled: true } },
      happyAllItems: [],
      intelligenceCache: {},
    } as unknown as AppContext, {
      renderCriticalBanner: () => {},
      refreshOpenCountryBrief: () => {},
    }) as unknown as {
      loadDataForLayer: (layer: string) => Promise<void>;
      loadAisSignals: () => Promise<void>;
    };
    loader.loadAisSignals = loadAisSignals;

    await expect(loader.loadDataForLayer('kindness')).resolves.toBeUndefined();
    await expect(loader.loadDataForLayer('ais')).resolves.toBeUndefined();
    expect(loadAisSignals).toHaveBeenCalledTimes(1);
    expect(setLayerLoading).toHaveBeenCalledWith('kindness', false);
    expect(setLayerLoading).toHaveBeenCalledWith('ais', false);
  });

  it('keeps committed Insights/Threat Timeline and plots news pins if corroboration-flag chunk fails', async () => {
    vi.resetModules();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.doMock('@/utils/corroboration-flag', () => {
      throw new Error('corroboration-flag chunk 404');
    });
    const fakeCluster = {
      id: 'c1',
      primaryTitle: 'Test geopolitical headline',
      primarySource: 'Reuters',
      primaryLink: 'https://example.com/1',
      sourceCount: 2,
      allItems: [{ title: 'Test geopolitical headline', source: 'Reuters', link: 'https://example.com/1', pubDate: new Date() }],
      firstSeen: new Date(),
      lastUpdated: new Date(),
      lat: 48.85,
      lon: 2.35,
      threat: { level: 'medium' },
    };
    vi.doMock('@/services/analysis-worker', () => ({
      analysisWorker: {
        clusterNews: vi.fn(async () => [fakeCluster]),
      },
    }));
    vi.doMock('@/services/clustering', () => ({
      clusterNewsHybrid: vi.fn(async () => [fakeCluster]),
    }));

    const { DataLoaderManager } = await import('@/app/data-loader');
    const updateInsights = vi.fn();
    const refreshThreatTimeline = vi.fn();
    const setNewsLocations = vi.fn();

    const loader = new DataLoaderManager({
      isDestroyed: false,
      inFlight: new Set(),
      allNews: [],
      newsByCategory: {},
      latestClusters: [],
      clustersSettled: false,
      initialLoadComplete: false,
      disabledSources: new Set(),
      mapLayers: {},
      map: {
        updateHotspotActivity: vi.fn(),
        setNewsLocations,
      },
      panels: {
        insights: { updateInsights },
        'threat-timeline': { refresh: refreshThreatTimeline },
      },
      newsPanels: {},
      newsCategoryPanelKeys: new Map([['politics', 'politics']]),
      panelSettings: { politics: { enabled: true } },
      intelligenceCache: {},
    } as unknown as AppContext, {
      renderCriticalBanner: () => {},
      refreshOpenCountryBrief: () => {},
    }) as unknown as {
      loadNews: () => Promise<void>;
      tryFetchDigest: () => Promise<unknown>;
      clusterNewsForGeneration: () => Promise<{ clusters: unknown[] }>;
      updateMonitorResults: () => void;
      applyTechHubActivities: () => void;
    };

    loader.tryFetchDigest = async () => ({
      digest: {
        categories: {
          politics: {
            items: [{
              title: 'Test geopolitical headline',
              source: 'Reuters',
              link: 'https://example.com/1',
              publishedAt: Date.now(),
            }],
          },
        },
      },
      servedStale: false,
    });
    loader.clusterNewsForGeneration = async () => ({ clusters: [fakeCluster] });
    loader.updateMonitorResults = () => {};
    loader.applyTechHubActivities = () => {};
    (loader as unknown as { fillAfterRender: () => void }).fillAfterRender = () => {};
    (loader as unknown as { fetchMissingSourceItems: () => Promise<unknown[]> }).fetchMissingSourceItems = async () => [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => new Response('{"items":[]}', { status: 200 })) as typeof fetch;

    try {
      await loader.loadNews();
    } finally {
      globalThis.fetch = origFetch;
    }

    // Insights and Threat Timeline received the real clusters and were NOT wiped to [].
    expect(updateInsights).toHaveBeenCalledTimes(1);
    expect(updateInsights).toHaveBeenCalledWith([fakeCluster]);
    expect(refreshThreatTimeline).toHaveBeenCalledTimes(1);
    expect(refreshThreatTimeline).toHaveBeenCalledWith([fakeCluster]);
    // Map news pins still plotted even without corroboration verdict.
    expect(setNewsLocations).toHaveBeenCalledTimes(1);
    expect(setNewsLocations.mock.calls[0]![0]).toEqual([
      expect.objectContaining({
        lat: 48.85,
        lon: 2.35,
        title: 'Test geopolitical headline',
      }),
    ]);
  });

  it('still loads EIA capacity in loadRenewableData when optional celebration chunk fails in happy variant', async () => {
    vi.resetModules();
    vi.doMock('@/config/variant', () => ({ SITE_VARIANT: 'happy' }));
    vi.doMock('@/services/celebration', () => {
      throw new Error('celebration chunk 404');
    });
    const fakeCapacity = { series: [{ year: 2026, gw: 4200 }] };
    vi.doMock('@/services/renewable-energy-data', () => ({
      fetchRenewableEnergyData: vi.fn(async () => ({
        state: 'live',
        data: { globalPercentage: 32.5 },
      })),
      fetchEnergyCapacity: vi.fn(async () => fakeCapacity),
    }));

    const { DataLoaderManager } = await import('@/app/data-loader');
    const setData = vi.fn();
    const setCapacityData = vi.fn();
    const loader = new DataLoaderManager({
      isDestroyed: false,
      panels: { renewable: { setData, setCapacityData } },
      panelSettings: {},
      intelligenceCache: {},
    } as unknown as AppContext, {
      renderCriticalBanner: () => {},
      refreshOpenCountryBrief: () => {},
    }) as unknown as {
      loadRenewableData: () => Promise<void>;
    };

    await expect(loader.loadRenewableData()).resolves.toBeUndefined();
    expect(setData).toHaveBeenCalledTimes(1);
    expect(setCapacityData).toHaveBeenCalledWith(fakeCapacity);
  });
});

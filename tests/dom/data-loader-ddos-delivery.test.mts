/**
 * Issue #12330: the outages and cyberThreats layers both load the Cloudflare
 * Radar DDoS summary. They share one request, the Internet Disruptions panel
 * still gets the summary when it was asked for mid-flight, and the
 * cyberThreats layer counts DDoS targets as data without ending its loading
 * state before the IOC request settles.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppContext } from '@/app/app-context';
import type { ListInternetDdosAttacksResponse } from '@/generated/client/worldmonitor/infrastructure/v1/service_client';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const mocks = vi.hoisted(() => ({
  fetchDdosAttacks: vi.fn(),
  fetchCyberThreats: vi.fn(),
  fetchInternetConnectivity: vi.fn(),
}));

vi.mock('@/services/analysis-worker', () => ({
  analysisWorker: { clusterNews: vi.fn(), analyzeCorrelations: vi.fn() },
}));
vi.mock('@/services/infrastructure', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/infrastructure')>(),
  fetchDdosAttacks: mocks.fetchDdosAttacks,
  fetchInternetConnectivity: mocks.fetchInternetConnectivity,
  fetchTrafficAnomalies: vi.fn(async () => ({ anomalies: [], totalCount: 0 })),
}));
vi.mock('@/services/cyber', () => ({ fetchCyberThreats: mocks.fetchCyberThreats }));

const AU_L7 = { countryCode: 'AU', countryName: 'Australia', percentage: 1.17, latitude: -25.27, longitude: 133.78 };
const connectivity = { countries: [], fetchedAt: 1 };

function ddosResponse(l7: typeof AU_L7[] = [AU_L7]): ListInternetDdosAttacksResponse {
  return {
    protocol: [{ label: 'TCP', percentage: 80 }],
    vector: [],
    dateRangeStart: '2026-12-04T00:00:00Z',
    dateRangeEnd: '2026-12-11T00:00:00Z',
    topTargetLocations: [],
    topLayer7TargetLocations: l7,
  };
}

interface LoaderInternals {
  loadOutages(): Promise<void>;
  loadCyberThreats(): Promise<void>;
}

async function makeLoader(cyberThreatsCache: unknown[] | null = null) {
  const map = {
    setDdosLocations: vi.fn(),
    setLayerReady: vi.fn(),
    setCyberThreats: vi.fn(),
    setOutages: vi.fn(),
    setTrafficAnomalies: vi.fn(),
  };
  const panel = { setDdos: vi.fn(), setOutages: vi.fn(), setAnomalies: vi.fn(), setConnectivity: vi.fn() };
  const ctx = {
    isDestroyed: false,
    map,
    mapLayers: { cyberThreats: true, outages: true },
    cyberThreatsCache,
    intelligenceCache: { outages: [] },
    panelSettings: { 'internet-disruptions': { enabled: true } },
    panels: { 'internet-disruptions': panel },
    statusPanel: { updateFeed: vi.fn(), updateApi: vi.fn() },
  } as unknown as AppContext;
  const { DataLoaderManager } = await import('@/app/data-loader');
  const loader = new DataLoaderManager(ctx, { renderCriticalBanner: () => undefined, refreshOpenCountryBrief: () => undefined });
  return { loader: loader as unknown as LoaderInternals, ctx, map, panel };
}

const cyberReadyCalls = (map: { setLayerReady: ReturnType<typeof vi.fn> }) =>
  map.setLayerReady.mock.calls.filter(([layer]) => layer === 'cyberThreats').map(([, ready]) => ready);

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('VITE_ENABLE_CYBER_LAYER', 'true');
  mocks.fetchDdosAttacks.mockReset();
  mocks.fetchCyberThreats.mockReset();
  mocks.fetchInternetConnectivity.mockReset().mockResolvedValue(connectivity);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('Internet Disruptions connectivity delivery', () => {
  beforeEach(() => {
    mocks.fetchDdosAttacks.mockResolvedValue(ddosResponse());
  });

  it.each([
    { enabled: false, mounted: false, requests: 0 },
    { enabled: true, mounted: false, requests: 1 },
    { enabled: true, mounted: true, requests: 1 },
    { enabled: false, mounted: true, requests: 1 },
  ])('checks demand when enabled=$enabled and mounted=$mounted', async ({ enabled, mounted, requests }) => {
    const { loader, ctx, map, panel } = await makeLoader();
    ctx.panelSettings['internet-disruptions']!.enabled = enabled;
    if (!mounted) delete ctx.panels['internet-disruptions'];

    await loader.loadOutages();
    await flush();

    expect(map.setOutages).toHaveBeenCalledTimes(1);
    expect(map.setTrafficAnomalies).toHaveBeenCalledTimes(1);
    expect(map.setDdosLocations).toHaveBeenCalledWith([], [AU_L7]);
    if (!mounted) {
      expect(panel.setConnectivity).not.toHaveBeenCalled();
      const { replayPendingCalls } = await import('@/app/pending-panel-data');
      await replayPendingCalls('internet-disruptions', panel);
    }
    expect(panel.setOutages).toHaveBeenCalledTimes(1);
    expect(panel.setAnomalies).toHaveBeenCalledTimes(1);
    expect(panel.setDdos).toHaveBeenCalledTimes(1);
    expect(mocks.fetchInternetConnectivity).toHaveBeenCalledTimes(requests);
    expect(panel.setConnectivity).toHaveBeenCalledTimes(requests);
    if (requests) expect(panel.setConnectivity).toHaveBeenCalledWith(connectivity);
  });

  it('ignores an older connectivity response that arrives after a newer one', async () => {
    const { loader, panel } = await makeLoader();
    const older = deferred<typeof connectivity>();
    mocks.fetchInternetConnectivity.mockReturnValueOnce(older.promise);

    await loader.loadOutages();
    await loader.loadOutages();
    older.resolve({ countries: [], fetchedAt: 0 });
    await flush();

    expect(mocks.fetchInternetConnectivity).toHaveBeenCalledTimes(2);
    expect(panel.setConnectivity).toHaveBeenCalledTimes(1);
    expect(panel.setConnectivity).toHaveBeenCalledWith(connectivity);
  });

  it('drops connectivity that arrives after teardown', async () => {
    const { loader, ctx, panel } = await makeLoader();
    const pending = deferred<typeof connectivity>();
    mocks.fetchInternetConnectivity.mockReturnValueOnce(pending.promise);

    await loader.loadOutages();
    ctx.isDestroyed = true;
    pending.resolve(connectivity);
    await flush();

    expect(mocks.fetchInternetConnectivity).toHaveBeenCalledTimes(1);
    expect(panel.setConnectivity).not.toHaveBeenCalled();
  });
});

describe('DDoS delivery shared by the outages and cyberThreats layers', () => {
  it('shares one request and still delivers the panel when outages asks while a map-only request is in flight', async () => {
    const ddos = deferred<ListInternetDdosAttacksResponse>();
    mocks.fetchDdosAttacks.mockReturnValue(ddos.promise);
    const { loader, map, panel } = await makeLoader([]);

    await loader.loadCyberThreats(); // map-only DDoS request starts
    await loader.loadOutages(); // panel wants the same summary

    const response = ddosResponse();
    ddos.resolve(response);
    await flush();

    expect(mocks.fetchDdosAttacks).toHaveBeenCalledTimes(1);
    expect(panel.setDdos).toHaveBeenCalledTimes(1);
    expect(panel.setDdos).toHaveBeenCalledWith(response);
    expect(map.setDdosLocations).toHaveBeenCalledWith([], [AU_L7]);
  });

  it('does not deliver the panel for a cyberThreats-only load', async () => {
    mocks.fetchDdosAttacks.mockResolvedValue(ddosResponse());
    const { loader, panel } = await makeLoader([]);

    await loader.loadCyberThreats();
    await flush();

    expect(panel.setDdos).not.toHaveBeenCalled();
  });

  it('marks cyberThreats ready from DDoS targets alone when the IOC feed is empty', async () => {
    mocks.fetchDdosAttacks.mockResolvedValue(ddosResponse());
    const { loader, map } = await makeLoader([]);

    await loader.loadCyberThreats();
    await flush();

    const ready = cyberReadyCalls(map);
    expect(ready[ready.length - 1]).toBe(true);
  });

  it('keeps the cyberThreats loading state while the IOC request is pending, even when DDoS has targets', async () => {
    const cyber = deferred<unknown[]>();
    mocks.fetchCyberThreats.mockReturnValue(cyber.promise);
    mocks.fetchDdosAttacks.mockResolvedValue(ddosResponse());
    const { loader, map } = await makeLoader(null);

    const load = loader.loadCyberThreats();
    await flush();
    expect(map.setDdosLocations).toHaveBeenCalled();
    expect(cyberReadyCalls(map)).toEqual([]);

    cyber.resolve([]);
    await load;
    expect(cyberReadyCalls(map)).toEqual([true]);
  });

  it('reports cyberThreats not ready only after the IOC request settles with nothing and DDoS is empty', async () => {
    const cyber = deferred<unknown[]>();
    mocks.fetchCyberThreats.mockReturnValue(cyber.promise);
    mocks.fetchDdosAttacks.mockResolvedValue(ddosResponse([]));
    const { loader, map } = await makeLoader(null);

    const load = loader.loadCyberThreats();
    await flush();
    expect(cyberReadyCalls(map)).toEqual([]);

    cyber.resolve([]);
    await load;
    expect(cyberReadyCalls(map)).toEqual([false]);
  });

  it('coalesces concurrent loadCyberThreats calls so only one IOC fetch runs', async () => {
    const cyber = deferred<unknown[]>();
    mocks.fetchCyberThreats.mockReturnValue(cyber.promise);
    mocks.fetchDdosAttacks.mockResolvedValue(ddosResponse());
    const { loader, map } = await makeLoader(null);

    const first = loader.loadCyberThreats();
    const second = loader.loadCyberThreats();
    await flush();

    expect(mocks.fetchCyberThreats).toHaveBeenCalledTimes(1);
    expect(cyberReadyCalls(map)).toEqual([]);

    cyber.resolve([]);
    await Promise.all([first, second]);
    expect(cyberReadyCalls(map)).toEqual([true]);
  });
});

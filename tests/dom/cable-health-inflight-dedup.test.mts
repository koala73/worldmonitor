/**
 * #12678 — `loadDataForLayer('cables')`, `RefreshScheduler`'s `cableHealth`
 * lane, `runLoadAllData`'s `cableHealth` task, and the `cableHealthExpiry`
 * timer must all one-flight `loadCableHealth()` on the shared `cableHealth`
 * `ctx.inFlight` key so turning on the cables layer cannot trigger a duplicate
 * cable-health request on a cold start.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppContext } from '@/app/app-context';
import type { CableHealthResponse } from '@/types';
import { runLaneWithLease } from '@/app/refresh-scheduler';

const { DataLoaderManager } = await import('@/app/data-loader');
const cableActivityService = await import('@/services/cable-activity');
const cableHealthService = await import('@/services/cable-health');

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeCtx(cablesEnabled = true) {
  const map = {
    setLayerLoading: vi.fn(),
    setCableActivity: vi.fn(),
    setCableHealth: vi.fn(),
  };
  const statusPanel = { updateFeed: vi.fn() };
  const ctx = {
    isDestroyed: false,
    inFlight: new Set<string>(),
    mapLayers: { cables: cablesEnabled },
    map,
    statusPanel,
    panels: {},
    intelligenceCache: {},
  } as unknown as AppContext;
  const loader = new DataLoaderManager(ctx, {
    renderCriticalBanner: vi.fn(),
    refreshOpenCountryBrief: vi.fn(),
  });
  return { ctx, loader, map, statusPanel };
}

const emptyActivity = { advisories: [], repairShips: [], dataAvailable: true };

function makeHealthResponse(now: number): CableHealthResponse {
  return {
    generatedAt: new Date(now).toISOString(),
    cables: {
      marea: { status: 'fault' as const, score: 1, confidence: 1, lastUpdated: new Date(now).toISOString(), evidence: [] },
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('cable health one-flight dedup (#12678)', () => {
  it('blocks the cableHealth refresh lane while loadDataForLayer("cables") is fetching cable health', async () => {
    const { ctx, loader } = makeCtx(true);
    const activityDeferred = createDeferred<typeof emptyActivity>();
    const healthDeferred = createDeferred<ReturnType<typeof makeHealthResponse>>();

    const fetchActivity = vi.spyOn(cableActivityService, 'fetchCableActivity').mockReturnValue(activityDeferred.promise);
    const fetchHealth = vi.spyOn(cableHealthService, 'fetchCableHealth').mockReturnValue(healthDeferred.promise);

    const layerLoad = loader.loadDataForLayer('cables');
    await vi.waitFor(() => {
      expect(fetchHealth).toHaveBeenCalledTimes(1);
    });

    expect(ctx.inFlight.has('cables')).toBe(true);
    expect(ctx.inFlight.has('cableHealth')).toBe(true);

    // Concurrent RefreshScheduler cableHealth lane must see the shared lock and skip.
    await runLaneWithLease('cableHealth', () => loader.loadCableHealth(), undefined, 60_000, ctx.inFlight);
    expect(fetchHealth).toHaveBeenCalledTimes(1);
    expect(fetchActivity).toHaveBeenCalledTimes(1);

    healthDeferred.resolve(makeHealthResponse(Date.now()));
    activityDeferred.resolve(emptyActivity);
    await layerLoad;

    expect(ctx.inFlight.has('cables')).toBe(false);
    expect(ctx.inFlight.has('cableHealth')).toBe(false);

    // Once released, a subsequent refresh runs normally.
    fetchHealth.mockResolvedValueOnce(makeHealthResponse(Date.now()));
    await runLaneWithLease('cableHealth', () => loader.loadCableHealth(), undefined, 60_000, ctx.inFlight);
    expect(fetchHealth).toHaveBeenCalledTimes(2);
    loader.destroy();
  });

  it('skips duplicate fetchCableHealth in loadDataForLayer("cables") when cableHealth is already in flight', async () => {
    const { ctx, loader } = makeCtx(true);
    const healthDeferred = createDeferred<ReturnType<typeof makeHealthResponse>>();

    const fetchActivity = vi.spyOn(cableActivityService, 'fetchCableActivity').mockResolvedValue(emptyActivity);
    const fetchHealth = vi.spyOn(cableHealthService, 'fetchCableHealth').mockReturnValue(healthDeferred.promise);

    const refreshLane = runLaneWithLease('cableHealth', () => loader.loadCableHealth(), undefined, 60_000, ctx.inFlight);
    await vi.waitFor(() => {
      expect(fetchHealth).toHaveBeenCalledTimes(1);
    });
    expect(ctx.inFlight.has('cableHealth')).toBe(true);

    // Turning on the cables layer still loads cable activity, but must not start a second health request.
    await loader.loadDataForLayer('cables');
    expect(fetchActivity).toHaveBeenCalledTimes(1);
    expect(fetchHealth).toHaveBeenCalledTimes(1);
    expect(ctx.inFlight.has('cables')).toBe(false);
    expect(ctx.inFlight.has('cableHealth')).toBe(true);

    healthDeferred.resolve(makeHealthResponse(Date.now()));
    await refreshLane;
    expect(ctx.inFlight.has('cableHealth')).toBe(false);
    loader.destroy();
  });

  it('one-flights the cableHealthExpiry reload on the shared cableHealth key', async () => {
    const now = Date.parse('2026-12-19T00:00:00Z');
    vi.useFakeTimers({ now });

    const { ctx, loader, map } = makeCtx(true);
    const reloadDeferred = createDeferred<ReturnType<typeof makeHealthResponse>>();

    const fetchHealth = vi.spyOn(cableHealthService, 'fetchCableHealth')
      .mockResolvedValueOnce({
        generatedAt: new Date(now - cableHealthService.CABLE_HEALTH_MAX_AGE_MS + 100).toISOString(),
        cables: {},
      })
      .mockReturnValueOnce(reloadDeferred.promise);

    await loader.loadCableHealth();
    expect(fetchHealth).toHaveBeenCalledTimes(1);

    // Expiry fires while idle: acquires 'cableHealth' and starts one reload.
    await vi.advanceTimersByTimeAsync(100);
    expect(fetchHealth).toHaveBeenCalledTimes(2);
    expect(ctx.inFlight.has('cableHealth')).toBe(true);

    // Concurrent RefreshScheduler lane must not start a third fetch while expiry reload is in flight.
    await runLaneWithLease('cableHealth', () => loader.loadCableHealth(), undefined, 60_000, ctx.inFlight);
    expect(fetchHealth).toHaveBeenCalledTimes(2);

    reloadDeferred.resolve({
      generatedAt: new Date(Date.now() - cableHealthService.CABLE_HEALTH_MAX_AGE_MS + 200).toISOString(),
      cables: {},
    });
    await Promise.resolve();
    await vi.waitFor(() => {
      expect(ctx.inFlight.has('cableHealth')).toBe(false);
    });

    // If a refresh is already holding 'cableHealth' when expiry fires, expiry must not double-fetch.
    map.setCableHealth.mockClear();
    const nextDeferred = createDeferred<ReturnType<typeof makeHealthResponse>>();
    fetchHealth.mockReturnValueOnce(nextDeferred.promise);
    const activeRefresh = runLaneWithLease('cableHealth', () => loader.loadCableHealth(), undefined, 60_000, ctx.inFlight);
    await vi.advanceTimersByTimeAsync(200);
    expect(map.setCableHealth).toHaveBeenLastCalledWith({});
    expect(ctx.inFlight.has('cableHealth')).toBe(true);
    expect(fetchHealth).toHaveBeenCalledTimes(3);

    nextDeferred.resolve(makeHealthResponse(Date.now()));
    await activeRefresh;
    expect(ctx.inFlight.has('cableHealth')).toBe(false);
    loader.destroy();
  });

  it('releases the shared cableHealth key when the 20s RPC deadline aborts a stalled fetch', async () => {
    const { ctx, loader } = makeCtx(true);
    vi.spyOn(cableActivityService, 'fetchCableActivity').mockResolvedValue(emptyActivity);

    const timeoutControllers = new Map<number, AbortController>();
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((delay) => {
      const controller = new AbortController();
      timeoutControllers.set(delay, controller);
      return controller.signal;
    });

    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (fetchMock.mock.calls.length === 1) {
        return await new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          const rpcDeadline = timeoutControllers.get(20_000);
          expect(signal).toBeInstanceOf(AbortSignal);
          expect(rpcDeadline).toBeDefined();
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          queueMicrotask(() => {
            rpcDeadline?.abort(new DOMException('deadline', 'TimeoutError'));
            expect(signal?.aborted).toBe(true);
            expect(timeoutControllers.get(120_000)?.signal.aborted).toBe(false);
          });
        });
      }

      return new Response(JSON.stringify({
        generatedAt: Date.now(),
        cables: {},
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await loader.loadDataForLayer('cables');
    expect(ctx.inFlight.has('cables')).toBe(false);
    expect(ctx.inFlight.has('cableHealth')).toBe(false);

    // Key is released after the 20s timeout so a subsequent refresh can retry.
    await runLaneWithLease('cableHealth', () => loader.loadCableHealth(), undefined, 60_000, ctx.inFlight);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(timeoutSpy.mock.calls.map(([delay]) => delay)).toEqual([20_000, 120_000, 20_000, 120_000]);
    expect(ctx.inFlight.has('cableHealth')).toBe(false);
    loader.destroy();
  });
});

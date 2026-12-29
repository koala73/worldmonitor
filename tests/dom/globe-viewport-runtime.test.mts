import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('globe.gl', () => ({ default: vi.fn() }));
vi.mock('@/services/country-geometry', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/country-geometry')>(),
  getCountryMapBbox: () => [10, 20, 30, 40],
}));
import { GlobeMap } from '@/components/GlobeMap';

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

// Exercise real camera commands and settlement; only graphics and frame timing
// are fake, so the suite needs no GPU or globe.gl animation implementation.
function camera() {
  let pov = { lat: 0, lng: 0, altitude: 1.8 };
  const map = Object.create(GlobeMap.prototype);
  const controls = { autoRotate: true, enableDamping: true, minDistance: 101, update: vi.fn() };
  Object.assign(map, {
    globe: { pointOfView: (next?: typeof pov) => { if (next) pov = { ...next }; return { ...pov }; } },
    controls, destroyed: false, renderPaused: false,
    viewportAnimationFrame: null, viewportMovementGeneration: 0,
    viewportAutoRotateBeforeMove: null, controlsAutoRotateBeforePause: null,
    resolveViewportSettled: null, viewportSettledPromise: Promise.resolve(true),
    viewportTarget: null, viewportSettleTimer: null, viewportSettleDeadline: 0,
    currentView: 'global', layers: {}, timeRange: '24h',
    wakeGlobe: vi.fn(), reselectMarkersForViewport: vi.fn(),
  });
  return { map, controls, pov: () => pov };
}

describe('Globe viewport runtime', () => {
  it.each(['setView', 'setCenter', 'setZoom', 'zoomInGlobe', 'zoomOutGlobe', 'fitCountry'])('%s owns an asynchronous move and publishes settled state', async method => {
    const { map, controls, pov } = camera();
    const changed = vi.fn();
    map.onStateChanged(changed);
    const before = pov();
    const args: Record<string, unknown[]> = {
      setView: ['eu'], setCenter: [41, 29, 6], setZoom: [6],
      zoomInGlobe: [], zoomOutGlobe: [], fitCountry: ['XX'],
    };
    map[method](...args[method]!);
    let settled = false;
    const movement = map.whenViewportSettled().then((completed: boolean) => { settled = true; return completed; });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(controls.autoRotate).toBe(false);
    expect(changed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1500);
    expect(settled).toBe(true);
    await expect(movement).resolves.toBe(true);
    expect(pov()).not.toEqual(before);
    expect(controls.autoRotate).toBe(true);
    expect(changed).toHaveBeenCalledOnce();
    expect(changed).toHaveBeenCalledWith(map.getState());
    if (method === 'setCenter') expect(map.getCenter()).toEqual({ lat: 41, lon: 29 });
    if (method === 'fitCountry') expect(map.getCenter()).toEqual({ lat: 30, lon: 20 });
  });

  it('keeps a looked-up point framed instead of resuming the idle spin after the move', async () => {
    const { map, controls, pov } = camera();
    map.flushMarkers = vi.fn();
    map.setOrbitalTarget({ lat: 25.112, lon: 55.139, lines: [] });
    map.fitFocusBounds({ south: 24, north: 26, west: 54, east: 56, lonSpan: 2, latSpan: 2, center: { lat: 25.112, lon: 55.139 } }, 0.4);
    await vi.advanceTimersByTimeAsync(1500);
    expect(pov()).toMatchObject({ lat: 25.112, lng: 55.139 });
    expect(controls.autoRotate).toBe(false);
  });

  it('jumps with no animation frame when the move has no duration', async () => {
    const { map, pov } = camera();
    map.setCenter(25.112, 55.139, 11);
    await vi.advanceTimersByTimeAsync(16);
    expect(pov().lat, 'an animated move is still on its way').not.toBe(0);
    map.setCenter(10, 20, 4, 0);
    expect({ lat: pov().lat, lng: pov().lng }, 'no frame sits between the two centres').toEqual({ lat: 10, lng: 20 });
    await expect(map.whenViewportSettled()).resolves.toBe(true);
  });

  it('holds a lookup at the zoom the globe texture stays sharp at, and lets go when the cap lifts', () => {
    const { map, controls, pov } = camera();
    map.setCenter(35.5, 139.8, 9, 0);
    map.setZoomCap(7);
    expect(pov().altitude, 'a camera closer than the cap is pulled back').toBe(0.5);
    map.setCenter(35.5, 139.8, 7, 0);
    expect(pov().altitude, 'the lookup frames at zoom 4, not zoom 7').toBe(0.5);
    expect(controls.minDistance, 'wheel zoom stops at the same distance').toBe(150);
    map.fitFocusBounds({ south: 35, north: 36, west: 139, east: 140, lonSpan: 1, latSpan: 1, center: { lat: 35.5, lon: 139.5 } }, 0.35);
    expect(map.viewportTarget.altitude, 'a pass framed closer than the cap settles at the cap').toBe(0.5);
    map.setZoomCap(null);
    map.setCenter(35.5, 139.8, 7, 1000);
    map.setZoomCap(7);
    expect(map.viewportTarget.altitude, 'a move under way when the cap lands settles at the cap').toBe(0.5);
    map.setZoomCap(null);
    map.setCenter(35.5, 139.8, 7, 0);
    expect(pov().altitude).toBe(0.08);
    expect(controls.minDistance).toBe(101);
  });

  it('keeps a move under way when the cap lands from drawing below the cap', () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback => frames.push(callback));
    const { map, pov } = camera();
    map.setCenter(35.5, 139.8, 7, 0);
    map.setCenter(35.6, 139.9, 7, 1000);
    vi.advanceTimersByTime(100);
    map.setZoomCap(7);
    vi.advanceTimersByTime(16);
    frames.shift()?.(performance.now());
    expect(pov().altitude, 'the next animation step stays at the cap').toBe(0.5);
  });

  it('interrupts a superseded move without restoring rotation during its replacement', async () => {
    const { map, controls } = camera();
    map.setCenter(10, 20, 4);
    const first = map.whenViewportSettled();
    await vi.advanceTimersByTimeAsync(100);
    map.setCenter(40, 50, 6);
    await expect(first).resolves.toBe(false);
    expect(controls.autoRotate).toBe(false);
    const second = map.whenViewportSettled();
    await vi.advanceTimersByTimeAsync(1500);
    await expect(second).resolves.toBe(true);
    expect(map.getCenter()).toEqual({ lat: 40, lon: 50 });
    expect(controls.autoRotate).toBe(true);
  });

  it.each([false, true])('restores saved rotation after settlement (renderPaused=%s)', async paused => {
    const { map, controls } = camera();
    map.setCenter(10, 20);
    const movement = map.whenViewportSettled();
    map.renderPaused = paused;
    map.controlsAutoRotateBeforePause = paused ? false : null;
    if (paused) {
      await vi.advanceTimersByTimeAsync(1500);
      expect(map.viewportTarget).not.toBeNull();
      expect(controls.autoRotate).toBe(false);
      map.settleViewportMovement(false);
      await expect(movement).resolves.toBe(false);
      expect(map.controlsAutoRotateBeforePause).toBe(true);
      expect(controls.autoRotate).toBe(false);
    } else {
      await vi.advanceTimersByTimeAsync(1500);
      await expect(movement).resolves.toBe(true);
      expect(controls.autoRotate).toBe(true);
    }
  });

  it('keeps a held globe from spinning after a move and spins again once released', async () => {
    const { map, controls } = camera();
    map.holdAutoRotate(true);
    expect(controls.autoRotate).toBe(false);
    map.setCenter(25.112, 55.139, 11);
    await vi.advanceTimersByTimeAsync(1500);
    await expect(map.whenViewportSettled()).resolves.toBe(true);
    expect(controls.autoRotate, 'a spin would carry the held point out of view').toBe(false);
    map.holdAutoRotate(false);
    expect(controls.autoRotate).toBe(true);
  });

  it('allows a state subscriber to start a new move during settlement', async () => {
    const { map } = camera();
    let next: Promise<boolean> | undefined;
    map.onStateChanged(() => {
      if (!next) {
        map.setCenter(30, 40);
        next = map.whenViewportSettled();
      }
    });
    map.setCenter(10, 20);
    const first = map.whenViewportSettled();
    await vi.advanceTimersByTimeAsync(1500);
    await expect(first).resolves.toBe(true);
    expect(next).toBeDefined();
    await vi.advanceTimersByTimeAsync(1500);
    await expect(next).resolves.toBe(true);
    expect(map.getCenter()).toEqual({ lat: 30, lon: 40 });
  });

  it('lands on the target when the settle timer finds the camera within tolerance before the last frame', async () => {
    const { map, pov } = camera();
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback => frames.push(callback));
    const frameAt = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms - performance.now());
      for (const callback of frames.splice(0)) callback(performance.now());
    };
    const start = performance.now();
    map.setCenter(35, 139);
    const movement = map.whenViewportSettled();
    // The last frame of a slow CI run lands at 99.5% of the 1200 ms tween, about
    // 7e-5 degrees short of the target, and the next frame misses the settle timer.
    for (let ms = 16; ms < 1194; ms += 16) await frameAt(start + ms);
    await frameAt(start + 1194);
    expect(Math.abs(pov().lng - 139)).toBeGreaterThan(5e-5);
    await vi.advanceTimersByTimeAsync(1250 - (performance.now() - start));
    await expect(movement).resolves.toBe(true);
    expect(map.getCenter()).toEqual({ lat: 35, lon: 139 });
    expect(pov().altitude).toBe(1.2);
  });

  it.each([false, true])('defers a chokepoint pan and popup until ready (destroyed=%s)', async destroyed => {
    let release!: () => void;
    const map = Object.create(GlobeMap.prototype);
    const setCenter = vi.fn();
    const show = vi.fn();
    Object.assign(map, {
      globe: null, destroyed: false,
      initPromise: new Promise<void>(resolve => { release = resolve; }),
      container: { getBoundingClientRect: () => ({ width: 100, height: 60 }) },
      setCenter, popup: { show },
    });
    map.openChokepoint('hormuz_strait');
    expect(setCenter).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
    map.globe = {};
    map.destroyed = destroyed;
    release();
    await Promise.resolve();
    expect(setCenter).toHaveBeenCalledTimes(destroyed ? 0 : 1);
    if (!destroyed) expect(setCenter).toHaveBeenCalledWith(26.5, 56.5, 5);
    expect(show).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1500);
    expect(show).toHaveBeenCalledTimes(destroyed ? 0 : 1);
    if (!destroyed) expect(show).toHaveBeenCalledWith(expect.objectContaining({ type: 'waterway', x: 50, y: 30 }));
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('globe.gl', () => ({ default: vi.fn() }));
vi.mock('@/services/country-geometry', () => ({
  getCountryAtCoordinates: vi.fn((lat: number, lon: number) => {
    if (Math.abs(lat - 46.6) < 1 && Math.abs(lon - 2.2) < 1) {
      return { code: 'FR', name: 'France' };
    }
    return null;
  }),
  getCountriesGeoJson: vi.fn(() => Promise.resolve(null)),
  getCountryMapBbox: vi.fn(() => null),
  getCountryNameByCode: vi.fn(() => null),
}));

import { GlobeMap } from '@/components/GlobeMap';
import { getCountryAtCoordinates } from '@/services/country-geometry';

type GlobeHost = {
  globe: {
    toGlobeCoords(x: number, y: number): { lat: number; lng: number } | null;
    scene(): null;
    globeMaterial(): null;
    _destructor(): void;
  };
  installCountryClick(canvas: HTMLCanvasElement): void;
  setOnCountryClick: GlobeMap['setOnCountryClick'];
  whenReady: GlobeMap['whenReady'];
  destroy: GlobeMap['destroy'];
};

function setupGlobe(coords: { lat: number; lng: number } | null = { lat: 46.6, lng: 2.2 }) {
  const host = document.createElement('div');
  document.body.append(host);
  const canvas = document.createElement('canvas');
  host.append(canvas);

  const state = { layers: {}, timeRange: '7d', view: 'global', zoom: 1, pan: { x: 0, y: 0 } };
  const map = new GlobeMap(host, state as unknown as ConstructorParameters<typeof GlobeMap>[1]) as unknown as GlobeHost;
  map.whenReady().catch(() => {});
  map.globe = {
    toGlobeCoords: vi.fn(() => coords),
    scene: () => null,
    globeMaterial: () => null,
    _destructor: () => {},
  };
  map.installCountryClick(canvas);

  const onCountryClick = vi.fn();
  map.setOnCountryClick(onCountryClick);
  return { host, canvas, map, onCountryClick };
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
  vi.mocked(getCountryAtCoordinates).mockClear();
});

describe('GlobeMap country click and tap handling', () => {
  it('invokes setOnCountryClick callback with resolved country on a canvas click', () => {
    const { canvas, onCountryClick } = setupGlobe();
    canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, isPrimary: true, clientX: 200, clientY: 150 }));
    canvas.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, isPrimary: true, clientX: 200, clientY: 150 }));
    canvas.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: 200, clientY: 150 }));

    expect(onCountryClick).toHaveBeenCalledOnce();
    expect(onCountryClick).toHaveBeenCalledWith({ lat: 46.6, lon: 2.2, code: 'FR', name: 'France' });
  });

  it('invokes setOnCountryClick callback on a stationary touch tap', () => {
    const { canvas, onCountryClick } = setupGlobe();
    canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', isPrimary: true, clientX: 120, clientY: 120 }));
    canvas.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch', isPrimary: true, clientX: 122, clientY: 121 }));
    canvas.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: 122, clientY: 121 }));

    expect(onCountryClick).toHaveBeenCalledOnce();
    expect(onCountryClick).toHaveBeenCalledWith({ lat: 46.6, lon: 2.2, code: 'FR', name: 'France' });
  });

  it('ignores clicks on ocean or space outside the globe', () => {
    const ocean = setupGlobe({ lat: 0, lng: -140 });
    ocean.canvas.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: 100, clientY: 100 }));
    expect(ocean.onCountryClick).not.toHaveBeenCalled();

    const space = setupGlobe(null);
    space.canvas.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
    expect(space.onCountryClick).not.toHaveBeenCalled();
  });

  it('suppresses country click after a drag or rotate gesture', () => {
    const { canvas, onCountryClick } = setupGlobe();
    canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, isPrimary: true, clientX: 100, clientY: 100 }));
    canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, button: 0, isPrimary: true, clientX: 140, clientY: 100 }));
    canvas.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, isPrimary: true, clientX: 140, clientY: 100 }));
    canvas.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: 140, clientY: 100 }));

    expect(onCountryClick).not.toHaveBeenCalled();
  });

  it('suppresses country click after a two-finger pinch gesture', () => {
    const { canvas, onCountryClick } = setupGlobe();
    canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', isPrimary: true, clientX: 100, clientY: 100 }));
    canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', isPrimary: false, clientX: 160, clientY: 100 }));
    canvas.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch', isPrimary: true, clientX: 100, clientY: 100 }));
    canvas.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: 100, clientY: 100 }));

    expect(onCountryClick).not.toHaveBeenCalled();
  });

  it('does not trigger on clicks to map controls inside the container or after destroy', () => {
    const { host, canvas, map, onCountryClick } = setupGlobe();
    const btn = document.createElement('button');
    btn.className = 'time-btn';
    host.append(btn);
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: 20, clientY: 20 }));
    expect(onCountryClick).not.toHaveBeenCalled();

    map.destroy();
    canvas.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: 200, clientY: 150 }));
    expect(onCountryClick).not.toHaveBeenCalled();
  });
});

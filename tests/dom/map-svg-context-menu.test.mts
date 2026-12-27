import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/country-geometry', () => ({
  getCountryAtCoordinates: vi.fn(() => ({ code: 'AE', name: 'United Arab Emirates' })),
  getCountryMapBbox: vi.fn(),
}));

import { MapComponent, type MapContextMenuPayload } from '@/components/Map';

const controllers: AbortController[] = [];

function createMap() {
  const container = document.createElement('div');
  document.body.append(container);
  const listenerAbort = new AbortController();
  controllers.push(listenerAbort);
  vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 50, 800, 400));
  Object.defineProperty(container, 'clientWidth', { get: () => 800 });
  Object.defineProperty(container, 'clientHeight', { get: () => 400 });
  const invert = vi.fn((xy: [number, number]) => [xy[0] / 10, xy[1] / 10] as [number, number]);
  const map = Object.assign(Object.create(MapComponent.prototype), {
    container,
    listenerAbort,
    state: { zoom: 1, pan: { x: 0, y: 0 } },
    getProjection: () => ({ invert }),
  }) as MapComponent;
  (map as unknown as { setupZoomHandlers: () => void }).setupZoomHandlers();
  const menus: MapContextMenuPayload[] = [];
  map.setOnMapContextMenu((payload) => menus.push(payload));
  return { container, menus, invert, map };
}

function touchEvent(type: string, points: Array<[number, number]>, target: EventTarget): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'touches', { value: points.map(([clientX, clientY]) => ({ clientX, clientY })) });
  target.dispatchEvent(event);
  return event;
}

afterEach(() => {
  for (const controller of controllers.splice(0)) controller.abort();
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe('SVG flat map point lookup entry', () => {
  it('opens the map context menu for the point under a right-click, with its country', () => {
    const { container, menus, invert } = createMap();
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 650, clientY: 300 });
    container.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(invert).toHaveBeenCalledWith([550, 250]);
    expect(menus).toEqual([{ lat: 25, lon: 55, screenX: 650, screenY: 300, countryCode: 'AE', countryName: 'United Arab Emirates' }]);
  });

  it('opens the same menu from a touch long-press, as phones get the SVG map in 2D', () => {
    vi.useFakeTimers();
    const { container, menus } = createMap();
    container.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', pointerId: 1, clientX: 650, clientY: 300, bubbles: true }));
    vi.advanceTimersByTime(700);
    expect(menus).toHaveLength(1);
    expect([menus[0]!.lat, menus[0]!.lon]).toEqual([25, 55]);
  });

  it('leaves a long-press on a map control to the control', () => {
    vi.useFakeTimers();
    const { container, menus } = createMap();
    container.innerHTML = '<div class="map-controls"><button>Zoom</button></div>';
    container.querySelector('button')!.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', pointerId: 1, clientX: 650, clientY: 300, bubbles: true }));
    vi.advanceTimersByTime(700);
    expect(menus).toHaveLength(0);
  });

  it('leaves a right-click on a map control to the browser', () => {
    const { container, menus } = createMap();
    container.innerHTML = '<div class="map-controls"><button>Zoom</button></div>';
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 650, clientY: 300 });
    container.querySelector('button')!.dispatchEvent(event);
    expect(menus).toEqual([]);
    expect(event.defaultPrevented).toBe(false);
  });

  it('stops listening once the map tears down its handlers', () => {
    const { container, menus } = createMap();
    controllers.splice(0).forEach((controller) => controller.abort());
    container.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 650, clientY: 300 }));
    expect(menus).toEqual([]);
  });

  it('ignores a pinch that started on map chrome such as the AIS notice', () => {
    const { container, map } = createMap();
    const applyTransform = vi.fn();
    Object.assign(map, { applyTransform, resumeMobileLabelVisibility: () => {} });
    container.innerHTML = '<div class="ais-map-notice"><p>Ship positions may be incomplete.</p></div>';
    const text = container.querySelector('p')!;
    touchEvent('touchstart', [[600, 300], [700, 300]], text);
    touchEvent('touchmove', [[580, 300], [720, 300]], text);
    const state = (map as unknown as { state: { zoom: number } }).state;
    expect(state.zoom).toBe(1);
    expect(applyTransform).not.toHaveBeenCalled();
  });
});

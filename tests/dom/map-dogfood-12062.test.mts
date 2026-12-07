import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { CountryDeepDivePanel } from '@/components/CountryDeepDivePanel';
import { MapComponent } from '@/components/Map';
import { MapPopup } from '@/components/MapPopup';
import type { MapLayers } from '@/types';
import { initTestI18n } from './helpers/i18n.mts';

beforeAll(async () => { await initTestI18n(); });

function makeLayers(overrides: Partial<MapLayers> = {}): MapLayers {
  return {
    hotspots: true,
    conflicts: true,
    bases: false,
    nuclear: false,
    irradiators: false,
    cables: false,
    pipelines: false,
    outages: false,
    ais: false,
    flights: false,
    protests: false,
    military: false,
    natural: true,
    weather: true,
    fires: false,
    sanctions: true,
    cyberThreats: false,
    economic: false,
    waterways: false,
    datacenters: false,
    ...overrides,
  } as MapLayers;
}

type TestableMap = {
  container: HTMLElement;
  wrapper: HTMLElement;
  overlays: HTMLElement;
  legendEl: HTMLElement | null;
  state: { zoom: number; pan: { x: number; y: number }; layers: MapLayers };
  layerZoomOverrides: Partial<Record<keyof MapLayers, boolean>>;
  syncZoomOverridesForEnabledLayers: () => void;
  setLayers: (layers: MapLayers) => void;
  render: () => void;
  createLayerToggles: () => HTMLElement;
  makeInteractiveMarker: (el: HTMLElement, label: string, focusKey?: string) => void;
  scheduleInteractiveMarkerTabIndexSync: () => void;
  getKnownContainerSize: () => { width: number; height: number };
  isLayerZoomVisible: (layer: keyof MapLayers) => boolean;
  createLegend: () => HTMLElement;
  updateLegend: () => void;
  syncLayerButtons: () => void;
  measureLabelVisibility: () => { el: HTMLElement; rect: DOMRect; priority: number }[];
  applyLabelVisibility: (labelRects: { el: HTMLElement; rect: DOMRect; priority: number }[], zoom: number) => void;
};

function createStubMap(zoom: number, layers: MapLayers): TestableMap {
  const container = document.createElement('div');
  const wrapper = document.createElement('div');
  const overlays = document.createElement('div');
  wrapper.appendChild(overlays);
  container.appendChild(wrapper);

  return Object.assign(Object.create(MapComponent.prototype), {
    container,
    wrapper,
    overlays,
    legendEl: null,
    controlDisclosureCleanups: [],
    state: { zoom, pan: { x: 0, y: 0 }, layers },
    layerZoomOverrides: {},
    destroyed: false,
    markerTabIndexSyncTimer: null,
    render: vi.fn(),
    scheduleRender: vi.fn(),
    canToggleLayer: () => true,
  }) as TestableMap;
}

describe('Dogfood #12062 map regressions', () => {
  it('setLayers reveals military bases restored at global zoom and clears the override when they turn off', () => {
    const map = createStubMap(1.5, makeLayers());
    map.setLayers(makeLayers({ bases: true }));
    expect(map.isLayerZoomVisible('bases')).toBe(true);

    map.setLayers(makeLayers({ bases: false }));
    expect(map.layerZoomOverrides.bases).toBeUndefined();
    expect(map.isLayerZoomVisible('bases')).toBe(false);
  });

  it('setLayers reveals bases a preset enabled by mutating the layers object the map was built with', () => {
    // search-selection-dispatcher mutates ctx.mapLayers in place and then calls
    // setLayers(ctx.mapLayers). If the map shares that object, prev === next
    // and the newly enabled bases stay auto-hidden at global zoom.
    // Keep the constructor's world-topology load off the network.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>(() => {}));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const shared = makeLayers();
    const map = new MapComponent(container, {
      zoom: 1.5, pan: { x: 0, y: 0 }, view: 'global', layers: shared, timeRange: '7d',
    }, { chrome: false });
    try {
      shared.bases = true;
      map.setLayers(shared);
      expect((map as unknown as TestableMap).isLayerZoomVisible('bases')).toBe(true);
    } finally {
      map.destroy();
      container.remove();
      fetchSpy.mockRestore();
    }
  });

  it('setLayers keeps an already-enabled base layer auto-hidden after the user zoomed out', () => {
    // Bases were turned on at zoom >= 3 (toggleLayer cleared the override), then
    // the user zoomed out to the global view where they auto-hide.
    const map = createStubMap(1.5, makeLayers({ bases: true }));
    expect(map.isLayerZoomVisible('bases')).toBe(false);

    map.setLayers(makeLayers({ bases: true, protests: true }));
    expect(map.isLayerZoomVisible('bases')).toBe(false);
  });

  it('marks layer chips trimmed by the 9-layer cap as not pressed on first load', () => {
    const allOn = makeLayers({
      bases: true, nuclear: true, cables: true, pipelines: true, outages: true,
      protests: true, military: true, fires: true, economic: true, waterways: true,
    });
    const map = createStubMap(4, allOn);
    const rail = map.createLayerToggles();
    const chips = Array.from(rail.querySelectorAll<HTMLButtonElement>('.layer-toggle'));
    const active = chips.filter((b) => b.classList.contains('active'));
    expect(active.length).toBeLessThanOrEqual(9);
    const trimmed = chips.filter((b) => !b.classList.contains('active'));
    expect(trimmed.length).toBeGreaterThan(0);
    for (const chip of chips) {
      const layer = chip.dataset.layer as keyof MapLayers;
      expect(chip.getAttribute('aria-pressed')).toBe(String(Boolean(map.state.layers[layer])));
      expect(chip.classList.contains('active')).toBe(Boolean(map.state.layers[layer]));
    }
  });

  it('labels weather triangles accurately and updates legend when bases toggle on', () => {
    const map = createStubMap(1.5, makeLayers({ weather: true, cyberThreats: false, bases: false }));
    const legend = map.createLegend();
    expect(legend.textContent).not.toContain('APT');
    expect(legend.textContent).toContain('⚠');

    map.state.layers.bases = true;
    map.updateLegend();
    expect(legend.textContent?.toLowerCase()).toContain('base');
  });

  it('syncs aria-pressed state on 2D layer toggle buttons', () => {
    const map = createStubMap(1.5, makeLayers({ conflicts: true, protests: false }));
    const btnOn = document.createElement('button');
    btnOn.className = 'layer-toggle';
    btnOn.dataset.layer = 'conflicts';
    const btnOff = document.createElement('button');
    btnOff.className = 'layer-toggle';
    btnOff.dataset.layer = 'protests';
    map.container.append(btnOn, btnOff);

    map.syncLayerButtons();
    expect(btnOn.getAttribute('aria-pressed')).toBe('true');
    expect(btnOff.getAttribute('aria-pressed')).toBe('false');
  });

  it('hides overlapping earthquake magnitude labels at both low and high zoom, keeping the larger quake', () => {
    const map = createStubMap(3, makeLayers());

    const smallMarker = document.createElement('div');
    smallMarker.className = 'earthquake-marker';
    smallMarker.dataset.magnitude = '4.5';
    const smallLabel = document.createElement('div');
    smallLabel.className = 'earthquake-label';
    smallLabel.textContent = 'M4.5';
    smallLabel.getBoundingClientRect = () => new DOMRect(100, 100, 32, 14);
    smallMarker.appendChild(smallLabel);

    const largeMarker = document.createElement('div');
    largeMarker.className = 'earthquake-marker';
    largeMarker.dataset.magnitude = '6.2';
    const largeLabel = document.createElement('div');
    largeLabel.className = 'earthquake-label';
    largeLabel.textContent = 'M6.2';
    largeLabel.getBoundingClientRect = () => new DOMRect(104, 102, 32, 14);
    largeMarker.appendChild(largeLabel);

    map.overlays.append(smallMarker, largeMarker);

    const rects = map.measureLabelVisibility();
    map.applyLabelVisibility(rects, 3);
    expect(largeLabel.style.opacity).toBe('1');
    expect(smallLabel.style.opacity).toBe('0');

    map.applyLabelVisibility(rects, 1.5);
    expect(largeLabel.style.opacity).toBe('1');
    expect(smallLabel.style.opacity).toBe('0');
  });

  it('keeps right-edge desktop popups inside the map container instead of overlapping side panels', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const popup = new MapPopup(container);
    const popupEl = document.createElement('div');
    (popup as unknown as { popup: HTMLElement }).popup = popupEl;

    const origWidth = window.innerWidth;
    const origHeight = window.innerHeight;
    vi.stubGlobal('innerWidth', 1440);
    vi.stubGlobal('innerHeight', 900);

    try {
      const containerRect = new DOMRect(1, 158, 862, 698);
      (popup as unknown as {
        applyDesktopPosition: (data: { x: number; y: number }, rect: DOMRect, h: number) => void;
      }).applyDesktopPosition({ x: 800, y: 200 }, containerRect, 220);

      const left = Number.parseFloat(popupEl.style.left);
      const top = Number.parseFloat(popupEl.style.top);
      expect(left + 380).toBeLessThanOrEqual(containerRect.right);
      expect(top).toBeGreaterThanOrEqual(containerRect.top);
    } finally {
      vi.stubGlobal('innerWidth', origWidth);
      vi.stubGlobal('innerHeight', origHeight);
      container.remove();
    }
  });
});

describe('Dogfood #12062 keyboard markers', () => {
  it('activates a marker with Enter and Space via a click at its centre', () => {
    const map = createStubMap(1, makeLayers());
    const marker = document.createElement('div');
    map.makeInteractiveMarker(marker, 'Kyiv', 'hotspot:kyiv');
    const clicks: MouseEvent[] = [];
    marker.addEventListener('click', (e) => clicks.push(e));

    const enter = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true });
    marker.dispatchEvent(enter);
    marker.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', cancelable: true }));
    marker.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', cancelable: true }));

    expect(clicks).toHaveLength(2);
    expect(enter.defaultPrevented).toBe(true);
    expect(marker.getAttribute('role')).toBe('button');
    expect(marker.getAttribute('aria-label')).toBe('Kyiv');
    expect(marker.dataset.overlayFocusKey).toBe('hotspot:kyiv');
  });

  it('updates off-screen marker tabIndex once the pan settles, not on every transform frame', () => {
    vi.useFakeTimers();
    try {
      const map = createStubMap(1, makeLayers());
      map.getKnownContainerSize = () => ({ width: 800, height: 600 });
      const onScreen = document.createElement('div');
      map.makeInteractiveMarker(onScreen, 'on');
      onScreen.style.left = '100px';
      onScreen.style.top = '100px';
      const offScreen = document.createElement('div');
      map.makeInteractiveMarker(offScreen, 'off');
      offScreen.style.left = '2000px';
      offScreen.style.top = '100px';
      map.overlays.append(onScreen, offScreen);

      map.scheduleInteractiveMarkerTabIndexSync();
      map.scheduleInteractiveMarkerTabIndexSync();
      expect(offScreen.tabIndex).toBe(0);

      vi.advanceTimersByTime(250);
      expect(onScreen.tabIndex).toBe(0);
      expect(offScreen.tabIndex).toBe(-1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Dogfood #12062 Country Brief focus restore', () => {
  afterEach(() => {
    document.getElementById('country-deep-dive-panel')?.remove();
    document.querySelectorAll('.test-focus-host').forEach((el) => el.remove());
  });

  function restoreFocusFrom(target: HTMLElement): FocusOptions | undefined {
    target.getBoundingClientRect = () => new DOMRect(-500, -500, 10, 10);
    target.focus();
    const focusSpy = vi.spyOn(target, 'focus');
    const panel = new CountryDeepDivePanel();
    panel.show('Italy', 'IT', null, null);
    document.getElementById('deep-dive-close')!.click();
    expect(panel.isVisible()).toBe(false);
    const calls = focusSpy.mock.calls;
    return calls[calls.length - 1]?.[0] as FocusOptions | undefined;
  }

  it('never scrolls the clipped map container when focus returns to an off-screen marker', () => {
    const map = document.createElement('div');
    map.className = 'map-container test-focus-host';
    const marker = document.createElement('div');
    marker.tabIndex = 0;
    map.appendChild(marker);
    document.body.appendChild(map);

    expect(restoreFocusFrom(marker)).toEqual({ preventScroll: true });
  });

  it('scrolls the page to an off-screen map before focusing its marker, never the map itself', () => {
    const map = document.createElement('div');
    map.className = 'map-container test-focus-host';
    map.getBoundingClientRect = () => new DOMRect(0, -900, 800, 500);
    const reveal = vi.fn();
    map.scrollIntoView = reveal;
    const marker = document.createElement('div');
    marker.tabIndex = 0;
    map.appendChild(marker);
    document.body.appendChild(map);

    expect(restoreFocusFrom(marker)).toEqual({ preventScroll: true });
    expect(reveal).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
  });

  it('leaves the page alone when the map holding the marker is already on screen', () => {
    const map = document.createElement('div');
    map.className = 'map-container test-focus-host';
    map.getBoundingClientRect = () => new DOMRect(0, 0, 800, 500);
    const reveal = vi.fn();
    map.scrollIntoView = reveal;
    const marker = document.createElement('div');
    marker.tabIndex = 0;
    map.appendChild(marker);
    document.body.appendChild(map);

    expect(restoreFocusFrom(marker)).toEqual({ preventScroll: true });
    expect(reveal).not.toHaveBeenCalled();
  });

  it('still scrolls an off-screen control outside the map back into view', () => {
    const btn = document.createElement('button');
    btn.className = 'test-focus-host';
    document.body.appendChild(btn);

    expect(restoreFocusFrom(btn)).toEqual({ preventScroll: false });
  });

  it('still scrolls the off-screen map container itself back into view', () => {
    const map = document.createElement('div');
    map.className = 'map-container test-focus-host';
    map.tabIndex = -1;
    document.body.appendChild(map);

    expect(restoreFocusFrom(map)).toEqual({ preventScroll: false });
  });

  it('scrolls a control clipped by an overflow-auto ancestor back into view', () => {
    const panel = document.createElement('div');
    panel.className = 'test-focus-host';
    panel.style.overflowY = 'auto';
    panel.getBoundingClientRect = () => new DOMRect(0, 100, 300, 200);
    const btn = document.createElement('button');
    panel.appendChild(btn);
    document.body.appendChild(panel);

    btn.getBoundingClientRect = () => new DOMRect(10, 400, 100, 24);
    btn.focus();
    const focusSpy = vi.spyOn(btn, 'focus');
    const deepDive = new CountryDeepDivePanel();
    deepDive.show('Italy', 'IT', null, null);
    document.getElementById('deep-dive-close')!.click();
    const calls = focusSpy.mock.calls;
    expect(calls[calls.length - 1]?.[0]).toEqual({ preventScroll: false });
  });
});

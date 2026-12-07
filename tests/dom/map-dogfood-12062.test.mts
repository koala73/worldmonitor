import { describe, expect, it, vi } from 'vitest';

import { MapComponent } from '@/components/Map';
import { MapPopup } from '@/components/MapPopup';
import type { MapLayers } from '@/types';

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
  }) as TestableMap;
}

describe('Dogfood #12062 map regressions', () => {
  it('keeps persisted opt-in military bases visible at zoom < 3', () => {
    const map = createStubMap(1.5, makeLayers({ bases: true }));
    map.syncZoomOverridesForEnabledLayers();
    expect(map.isLayerZoomVisible('bases')).toBe(true);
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

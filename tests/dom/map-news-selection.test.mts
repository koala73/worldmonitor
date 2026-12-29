import { describe, expect, it, vi } from 'vitest';
import { MapContainer } from '@/components/MapContainer';
import { DeckGLMap } from '@/components/DeckGLMap';
import { GlobeMap } from '@/components/GlobeMap';
import { eventAnchorFor, hasImageryRow } from '@/components/map-popup-imagery';

const marker = {
  lat: 35,
  lon: 139,
  title: 'Same headline (approximate location: Tokyo)',
  threatLevel: 'info',
  timestamp: new Date('2026-12-09T06:00:00Z'),
  firstSeen: new Date('2026-12-09T04:30:00Z'),
  corroboration: { state: 'corroborated' as const, publishers: 2 },
  article: { link: 'https://example.com/second', title: 'Same headline', source: 'Second publisher' },
};

describe('loaded news selection callbacks', () => {
  it('opens the news popup and dispatches the picked Deck marker without triggering country click', () => {
    const clicked = vi.fn();
    const map = Object.assign(Object.create(DeckGLMap.prototype), { onCountryClick: vi.fn(), popup: { show: vi.fn() } });
    map.setOnNewsClick(clicked);
    map.handleClick({ layer: { id: 'news-locations-layer' }, object: marker, x: 10, y: 10 });
    expect(map.popup.show).toHaveBeenCalledExactlyOnceWith({ type: 'news', data: marker, x: 10, y: 10 });
    expect(clicked).toHaveBeenCalledExactlyOnceWith(marker);
    expect(map.onCountryClick).not.toHaveBeenCalled();
    const popupArg = map.popup.show.mock.calls[0][0];
    expect(hasImageryRow(popupArg.type, popupArg.data, true)).toBe(true);
    expect(eventAnchorFor(popupArg.type, popupArg.data)).toEqual({ kind: 'report', timeMs: marker.firstSeen.getTime() });
  });

  it('opens the news popup with coordinates and report anchor and dispatches the click callback on Globe', () => {
    const clicked = vi.fn();
    const container = document.createElement('div');
    const anchor = document.createElement('div');
    const map = Object.assign(Object.create(GlobeMap.prototype), {
      container,
      popup: { show: vi.fn() },
      hideTooltip: vi.fn(),
      flushMarkers: vi.fn(),
      showMarkerTooltip: vi.fn(),
    });
    map.setOnNewsClick(clicked);
    map.setNewsLocations([marker]);
    const projected = map.newsLocationMarkers[0];
    expect(projected.article).toBe(marker.article);
    map.handleMarkerClick(projected, anchor);
    expect(map.hideTooltip).toHaveBeenCalledOnce();
    expect(map.popup.show).toHaveBeenCalledExactlyOnceWith({ type: 'news', data: marker, x: 0, y: 0 });
    expect(map.showMarkerTooltip).not.toHaveBeenCalled();
    expect(clicked).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ article: marker.article, title: marker.title }));
    const popupArg = map.popup.show.mock.calls[0][0];
    expect(hasImageryRow(popupArg.type, popupArg.data, true)).toBe(true);
    expect(eventAnchorFor(popupArg.type, popupArg.data)).toEqual({ kind: 'report', timeMs: marker.firstSeen.getTime() });
  });

  it('rewires one cached callback through each active renderer after a switch', () => {
    const callback = vi.fn();
    const flat = { setOnNewsClick: vi.fn(), getState: () => ({ layers: {} }) };
    const deck = { setOnNewsClick: vi.fn(), getState: () => ({ layers: {} }) };
    const globe = { setOnNewsClick: vi.fn(), getState: () => ({ layers: {} }) };
    const map = Object.assign(Object.create(MapContainer.prototype), { useDeckGL: false, useGlobe: false, svgMap: flat, deckGLMap: deck, globeMap: globe, emergencyLayer: { setEnabled: vi.fn() }, notamAirspaceLayer: { setEnabled: vi.fn() }, cachedNotamAirspace: [], layerLoadingState: new Map(), layerReadyState: new Map(), hiddenLayerToggles: new Set() });
    map.onNewsClicked(callback);
    expect(flat.setOnNewsClick).toHaveBeenCalledExactlyOnceWith(callback);
    map.useDeckGL = true;
    map.rehydrateActiveMap();
    expect(deck.setOnNewsClick).toHaveBeenCalledExactlyOnceWith(callback);
    map.useGlobe = true;
    map.rehydrateActiveMap();
    expect(globe.setOnNewsClick).toHaveBeenCalledExactlyOnceWith(callback);
  });
});

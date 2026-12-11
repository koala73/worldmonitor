/**
 * #10139: DeckGL markers carry their Layers-menu category. Hover tooltips name
 * the owning layer, the bottom legend lists only active status scales and hides
 * when none apply, and category glyph layers follow the built marker layers.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IconLayer, ScatterplotLayer } from '@deck.gl/layers';

import { DeckGLMap } from '@/components/DeckGLMap';
import type { MapLayers } from '@/types';

import { initTestI18n } from './helpers/i18n.mts';

beforeAll(initTestI18n);
// jsdom has no 2D canvas; the glyph atlas only needs one to draw into.
const realGetContext = HTMLCanvasElement.prototype.getContext;
afterAll(() => {
  HTMLCanvasElement.prototype.getContext = realGetContext;
});
beforeAll(() => {
  const noop = () => {};
  const ctx = { beginPath: noop, arc: noop, fill: noop, stroke: noop, fillText: noop } as unknown as CanvasRenderingContext2D;
  HTMLCanvasElement.prototype.getContext = (() => ctx) as unknown as HTMLCanvasElement['getContext'];
});

type Host = {
  createBasesLayer(): { props: Record<string, unknown> };
  getBasesData(): unknown[];
  highlightedAssets: { base: Set<string> };
  getCategorizedTooltip(info: unknown): { html: string } | null;
  updateLegend(): void;
  withCategoryGlyphs(built: unknown[]): Array<{ id: string; props: Record<string, unknown> }>;
  getTooltip(info: unknown): { html: string } | null;
  container: HTMLElement;
  state: { layers: Partial<MapLayers> };
  maplibreMap: { getZoom(): number } | null;
  no2Activity: null;
};

const host = (): Host => Object.create(DeckGLMap.prototype) as Host;

describe('categorized tooltip', () => {
  it('names the owning layer above the object', () => {
    const map = host();
    const tip = map.getCategorizedTooltip({ layer: { id: 'datacenters-layer' }, object: { name: 'Site A', owner: 'Owner B' } });
    const el = document.createElement('div');
    el.innerHTML = tip!.html;
    const box = el.querySelector('.deckgl-tooltip')!;
    expect(box.firstElementChild?.className).toBe('deckgl-tooltip-category');
    expect(box.querySelector('.deckgl-tooltip-category')?.textContent).toContain('AI Data Centers');
    expect(box.querySelector('strong')?.textContent).toBe('Site A');
  });

  it('maps ghost pick layers to the same category', () => {
    const tip = host().getCategorizedTooltip({ layer: { id: 'outages-layer-ghost' }, object: { title: 'Outage', country: 'X', severity: 'major' } });
    expect(tip?.html).toContain('deckgl-tooltip-category');
  });

  it('leaves unmapped layers unchanged', () => {
    const tip = host().getCategorizedTooltip({ layer: { id: 'cables-layer' }, object: { name: 'Cable' } });
    expect(tip?.html).not.toContain('deckgl-tooltip-category');
  });

  it('prepends the label when the body is not a deckgl-tooltip box', () => {
    const map = host();
    map.getTooltip = () => ({ html: '<span>bare</span>' });
    const tip = map.getCategorizedTooltip({ layer: { id: 'fires-layer' }, object: {} });
    expect(tip?.html.startsWith('<div class="deckgl-tooltip-category">')).toBe(true);
    expect(tip?.html.endsWith('<span>bare</span>')).toBe(true);
  });

  it('names every lab that shares one pin', () => {
    const tip = host().getCategorizedTooltip({ layer: { id: 'ai-labs-layer' }, object: { city: 'Berkeley', labs: [{ name: 'BAIR' }, { name: 'CHAI' }] } });
    const el = document.createElement('div');
    el.innerHTML = tip!.html;
    expect(el.querySelector('strong')?.textContent).toBe('BAIR · CHAI');
    expect(el.textContent).toContain('Berkeley');
  });

  it('returns null when nothing is picked', () => {
    expect(host().getCategorizedTooltip({ layer: { id: 'fires-layer' }, object: null })).toBeNull();
  });

  // #12330: DDoS markers draw under Cyber Threats when Internet Disruptions is off.
  it('names the layer that drew the DDoS markers', () => {
    const header = (layers: Partial<MapLayers>, id = 'ddos-locations-layer') => {
      const map = host();
      map.state = { layers };
      const el = document.createElement('div');
      el.innerHTML = map.getCategorizedTooltip({ layer: { id }, object: { countryName: 'Australia', layer7Percentage: 12 } })!.html;
      return el.querySelector('.deckgl-tooltip-category')?.textContent ?? '';
    };
    expect(header({ cyberThreats: true, outages: false })).toContain('Cyber Threats');
    expect(header({ cyberThreats: true, outages: false }, 'ddos-locations-layer-ghost')).toContain('Cyber Threats');
    expect(header({ cyberThreats: true, outages: true })).toContain('Internet Disruptions');
  });

});

describe('legend', () => {
  const legendHost = (layers: Partial<MapLayers>): Host => {
    const map = host();
    map.container = document.createElement('div');
    map.container.innerHTML = '<div class="map-legend deckgl-legend"><span class="legend-item" data-layer="hotspots"></span></div>';
    map.state = { layers };
    map.no2Activity = null;
    return map;
  };

  it('hides itself when no active layer has an entry', () => {
    const map = legendHost({ hotspots: false, datacenters: true });
    map.updateLegend();
    expect(map.container.querySelector<HTMLElement>('.deckgl-legend')!.hidden).toBe(true);
  });

  it('counts the instability and industrial-activity scales as entries', () => {
    for (const key of ['ciiChoropleth', 'no2Activity'] as const) {
      const map = legendHost({ hotspots: false, [key]: true });
      map.updateLegend();
      expect(map.container.querySelector<HTMLElement>('.deckgl-legend')!.hidden, key).toBe(false);
    }
  });

  it('shows when an active layer has an entry', () => {
    const map = legendHost({ hotspots: true });
    map.updateLegend();
    expect(map.container.querySelector<HTMLElement>('.deckgl-legend')!.hidden).toBe(false);
  });
});

describe('marker icon atlases', () => {
  it('draws marker shapes on a canvas instead of a data: URL', () => {
    const map = host();
    map.maplibreMap = { getZoom: () => 4 };
    map.highlightedAssets = { base: new Set() };
    map.getBasesData = () => [];
    const atlas = map.createBasesLayer().props.iconAtlas;
    expect(atlas).toBeInstanceOf(HTMLCanvasElement);
    expect(map.createBasesLayer().props.iconAtlas).toBe(atlas);
  });
});

describe('category glyph layers', () => {
  const marker = (id: string, count: number, visible = true) => new ScatterplotLayer<{ p: [number, number] }>({
    id,
    data: Array.from({ length: count }, (_, i) => ({ p: [i, i] as [number, number] })),
    getPosition: (d) => d.p,
    visible,
  });

  const withGlyphs = (zoom: number, built: unknown[]) => {
    const map = host();
    map.maplibreMap = { getZoom: () => zoom };
    return map.withCategoryGlyphs(built);
  };
  const glyphIds = (zoom: number, built: unknown[]) =>
    withGlyphs(zoom, built).map((l) => l.id).filter((id) => id.endsWith('-category-glyph'));

  it('puts each glyph layer right after its marker layer, sharing its data', () => {
    const fires = marker('fires-layer', 5);
    const out = withGlyphs(4, [fires, marker('cables-layer', 5), marker('outages-layer', 2)]);
    expect(out.map((l) => l.id)).toEqual([
      'fires-layer', 'fires-layer-category-glyph', 'cables-layer', 'outages-layer', 'outages-layer-category-glyph',
    ]);
    expect(out[1]!.props.data).toBe(fires.props.data);
    expect(out[1]!.props.pickable).toBe(false);
  });

  // Badge centre for one datum: deck calls getPixelOffset(datum, objectInfo).
  const offsetFor = (zoom: number, layer: unknown, index = 0) => {
    const glyph = withGlyphs(zoom, [layer])[1]!;
    const datum = (glyph.props.data as unknown[])[index];
    const accessor = glyph.props.getPixelOffset as (d: unknown, info: unknown) => [number, number];
    return accessor(datum, { index, data: glyph.props.data, target: [] })[0];
  };

  it('clears each marker by its own rendered pixel radius', () => {
    // 16px badge at zoom 4: half-width 8, plus a 2px gap.
    const varied = new ScatterplotLayer<{ p: [number, number]; r: number }>({
      id: 'earthquakes-layer', data: [{ p: [0, 0], r: 30 }, { p: [0, 0], r: 4 }],
      getPosition: (d) => d.p, getRadius: (d) => d.r, radiusUnits: 'pixels',
    });
    expect(offsetFor(4, varied, 0)).toBe(30 + 8 + 2);
    expect(offsetFor(4, varied, 1)).toBe(4 + 8 + 2);
  });

  it('applies the layer pixel clamp to meter radii', () => {
    const clamped = new ScatterplotLayer<{ p: [number, number] }>({
      id: 'bases-cluster-layer', data: [{ p: [0, 0] }],
      getPosition: (d) => d.p, getRadius: 1_000_000, radiusMinPixels: 10, radiusMaxPixels: 40,
    });
    expect(offsetFor(4, clamped)).toBe(40 + 8 + 2);
    const tiny = new ScatterplotLayer<{ p: [number, number] }>({
      id: 'bases-cluster-layer', data: [{ p: [0, 0] }],
      getPosition: (d) => d.p, getRadius: 1, radiusMinPixels: 10, radiusMaxPixels: 40,
    });
    expect(offsetFor(4, tiny)).toBe(10 + 8 + 2);
  });

  it('uses half the icon size for icon markers', () => {
    const icons = new IconLayer<{ p: [number, number] }>({
      id: 'bases-layer', data: [{ p: [0, 0] }], getPosition: (d) => d.p,
      getIcon: () => 'x', getSize: 16, sizeMaxPixels: 16,
    });
    expect(offsetFor(4, icons)).toBe(8 + 8 + 2);
  });

  it('moves each badge with its marker when the marker layer offsets it', () => {
    // A marker layer that fans out rows sharing a site with getPixelOffset (as datacenters do, #12331)
    // must move each badge with its own marker, not leave it on the shared point.
    const fanned = new IconLayer<{ p: [number, number]; o: [number, number] }>({
      id: 'bases-layer', data: [{ p: [0, 0], o: [0, -12] }, { p: [0, 0], o: [11, 4] }],
      getPosition: (d) => d.p, getPixelOffset: (d) => d.o,
      getIcon: () => 'x', getSize: 16, sizeMaxPixels: 16,
    });
    const glyph = withGlyphs(4, [fanned])[1]!;
    const accessor = glyph.props.getPixelOffset as (d: unknown, info: unknown) => [number, number];
    const data = glyph.props.data as unknown[];
    expect(accessor(data[0], { index: 0, data, target: [] })).toEqual([8 + 8 + 2, -12]);
    expect(accessor(data[1], { index: 1, data, target: [] })).toEqual([8 + 8 + 2 + 11, 4]);
  });

  it('draws nothing for hidden, empty or ghost layers', () => {
    expect(glyphIds(4, [marker('fires-layer', 5, false), marker('outages-layer', 0), marker('outages-layer-ghost', 3)])).toEqual([]);
  });

  // deck.gl fetches a URL icon atlas, and CSP checks that fetch as connect-src. MCP Apps hosts
  // allow data: images but not data: fetches, so a data: URL atlas never loads there.
  it('hands deck.gl the glyph atlas canvas, not a URL it would fetch', () => {
    const glyph = withGlyphs(4, [marker('fires-layer', 5)])[1]!;
    expect(glyph.props.iconAtlas).toBeInstanceOf(HTMLCanvasElement);
  });

  it('never badges the Data Centers circles, at any zoom', () => {
    expect(glyphIds(6, [marker('datacenters-layer', 200)])).toEqual([]);
    expect(glyphIds(1.5, [marker('datacenters-layer', 20)])).toEqual([]);
    expect(glyphIds(6, [marker('bases-layer', 200)])).toEqual(['bases-layer-category-glyph']);
  });

  it('drops dense layers at world zoom but keeps sparse ones', () => {
    expect(glyphIds(1.5, [marker('fires-layer', 5000), marker('bases-layer', 40)])).toEqual(['bases-layer-category-glyph']);
  });

  it('badges military vessels and vessel clusters with the ship glyph instead of the plane glyph', () => {
    const out = withGlyphs(4, [
      marker('military-flights-layer', 2),
      marker('military-vessels-layer', 2),
      marker('military-vessel-clusters-layer', 2),
    ]);
    const byId = new Map(out.map((l) => [l.id, l]));
    const iconOf = (id: string) => (byId.get(id)!.props.getIcon as () => string)();
    expect(iconOf('military-flights-layer-category-glyph')).toBe('military');
    expect(iconOf('military-vessels-layer-category-glyph')).toBe('ais');
    expect(iconOf('military-vessel-clusters-layer-category-glyph')).toBe('ais');
  });

  it('badges DDoS markers with the glyph of the layer that drew them', () => {
    const glyphFor = (layers: Partial<MapLayers>) => {
      const map = host();
      map.maplibreMap = { getZoom: () => 4 };
      map.state = { layers };
      const glyph = map.withCategoryGlyphs([marker('ddos-locations-layer', 2)])[1]!;
      return {
        icon: (glyph.props.getIcon as () => string)(),
        trigger: (glyph.props.updateTriggers as Record<string, unknown>).getIcon,
      };
    };
    expect(glyphFor({ cyberThreats: true, outages: false })).toEqual({ icon: 'cyberThreats', trigger: 'cyberThreats' });
    expect(glyphFor({ cyberThreats: true, outages: true })).toEqual({ icon: 'outages', trigger: 'outages' });
  });
});

describe('Data Centers layer wiring', () => {
  type Mark = { id: string; lat: number; lon: number; status?: string };
  type LayerHost = Omit<Host, 'highlightedAssets'> & {
    dataCenterMarks: unknown[] | null;
    highlightedAssets: { datacenter: Set<string> };
    createDatacentersLayer(zoom: number): { id: string; props: Record<string, unknown> };
  };
  const freshMap = (): LayerHost => {
    const map = Object.create(DeckGLMap.prototype) as LayerHost;
    map.dataCenterMarks = null;
    map.highlightedAssets = { datacenter: new Set() };
    return map;
  };

  it('draws the AI campuses as one pickable circle layer at every zoom, largest first, sized by power', () => {
    const map = freshMap();
    const world = map.createDatacentersLayer(2);
    const data = world.props.data as Mark[];
    expect(world.id).toBe('datacenters-layer');
    expect(world.props.pickable).toBe(true);
    expect(world.props.sizeUnits).toBe('pixels');
    expect(map.createDatacentersLayer(2).props.data).toBe(data);
    expect(data.length).toBeGreaterThan(400);
    expect(data.some((d) => d.status === 'decommissioned')).toBe(false);
    // The largest mark, drawn first, is a Frontier gigawatt campus; the smallest draws last, on top.
    expect(data[0]!.id).toMatch(/^edc-/);
    const size = (d: Mark) => (world.props.getSize as (d: Mark) => number)(d);
    expect(size(data[0]!)).toBeGreaterThan(3 * size(data[data.length - 1]!));
    expect((world.props.getIcon as (d: Mark) => string)(data[0]!)).toBe('ai');
    // Size follows zoom too: the same campus draws larger at city zoom.
    expect(size(data[0]!)).toBeLessThan((map.createDatacentersLayer(6).props.getSize as (d: Mark) => number)(data[0]!));
  });
});

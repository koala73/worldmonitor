/**
 * DeckGLMap viewport state and state isolation, against the real class.
 *
 * Two copied suites used to cover this with stubs that re-implemented
 * `pendingCenter`, the moveend generation guard, and the constructor /
 * getState / setLayers copy logic; both passed with no production file
 * present (#7770). Here the real DeckGLMap is constructed under happy-dom
 * with maplibre and deck.gl replaced by recording fakes, so `setView`,
 * `setCenter`, `getCenter`, the `moveend` listener the constructor wires,
 * `getState` and `setLayers` are the production methods.
 *
 * Lives under tests/dom/ because DeckGLMap needs a DOM and the i18n module
 * graph, both unreachable from the `tsx --test` profile.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { initTestI18n } from './helpers/i18n.mts';

const { listMilitaryBases } = vi.hoisted(() => ({ listMilitaryBases: vi.fn() }));
vi.mock('@/services/generated-rpc-clients', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/generated-rpc-clients')>(),
  MilitaryServiceClient: class { listMilitaryBases = listMilitaryBases; },
}));

// Lane-color tests force premium; every other test keeps the real gate.
const premium = vi.hoisted(() => ({ forced: undefined as boolean | undefined }));
vi.mock('@/services/panel-gating', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/panel-gating')>();
  return {
    ...actual,
    hasPremiumAccess: (...args: Parameters<typeof actual.hasPremiumAccess>) =>
      premium.forced ?? actual.hasPremiumAccess(...args),
  };
});

type Handler = (event?: unknown) => void;
type FlyToCall = { options: { center?: [number, number]; zoom?: number; duration?: number }; eventData?: Record<string, unknown> };

const { FakeMap, fakeMaps } = vi.hoisted(() => {
  class FakeMap {
    handlers = new Map<string, Handler[]>();
    center: { lng: number; lat: number };
    zoom: number;
    moving = false;
    flyToCalls: FlyToCall[] = [];
    canvas = document.createElement('canvas');
    dragRotate = { disable(): void {}, enable(): void {} };
    touchZoomRotate = { disableRotation(): void {}, enableRotation(): void {} };
    keyboard = { disable(): void {}, enable(): void {} };
    scrollZoom = { disable(): void {}, enable(): void {}, setWheelZoomRate(): void {} };
    doubleClickZoom = { disable(): void {}, enable(): void {} };
    dragPan = { disable(): void {}, enable(): void {} };
    boxZoom = { disable(): void {}, enable(): void {} };
    touchPitch = { disable(): void {}, enable(): void {} };

    constructor(options: { container: HTMLElement; center: [number, number]; zoom: number }) {
      this.center = { lng: options.center[0], lat: options.center[1] };
      this.zoom = options.zoom;
      options.container.appendChild(this.canvas);
      fakeMaps.push(this);
    }

    on(event: string, handler: Handler): this {
      const list = this.handlers.get(event) ?? [];
      list.push(handler);
      this.handlers.set(event, list);
      return this;
    }

    once(event: string, handler: Handler): this {
      const wrapped: Handler = (data) => {
        this.off(event, wrapped);
        handler(data);
      };
      return this.on(event, wrapped);
    }

    off(event: string, handler: Handler): this {
      this.handlers.set(event, (this.handlers.get(event) ?? []).filter((h) => h !== handler));
      return this;
    }

    emit(event: string, data?: unknown): void {
      for (const handler of [...(this.handlers.get(event) ?? [])]) handler(data);
    }

    getCanvas(): HTMLCanvasElement { return this.canvas; }
    getContainer(): HTMLElement { return this.canvas.parentElement ?? document.createElement('div'); }
    getCenter(): { lng: number; lat: number } { return { ...this.center }; }
    getZoom(): number { return this.zoom; }
    getBearing(): number { return 0; }
    getPitch(): number { return 0; }
    isMoving(): boolean { return this.moving; }
    flyTo(options: FlyToCall['options'], eventData?: Record<string, unknown>): this {
      this.flyToCalls.push({ options, eventData });
      this.moving = true;
      return this;
    }
    easeTo(options: FlyToCall['options'], eventData?: Record<string, unknown>): this { return this.flyTo(options, eventData); }
    jumpTo(options: { center?: [number, number]; zoom?: number }): this {
      if (options.center) this.center = { lng: options.center[0], lat: options.center[1] };
      if (options.zoom != null) this.zoom = options.zoom;
      return this;
    }
    setZoom(zoom: number): this { this.zoom = zoom; return this; }
    setCenter(center: [number, number]): this { this.center = { lng: center[0], lat: center[1] }; return this; }
    fitBounds(): this { return this; }
    getBounds() {
      const { lat, lng } = this.center;
      return { getWest: () => lng - 10, getSouth: () => lat - 10, getEast: () => lng + 10, getNorth: () => lat + 10,
        getSouthWest: () => ({ lat: lat - 10, lng: lng - 10 }), getNorthEast: () => ({ lat: lat + 10, lng: lng + 10 }) };
    }
    project(): { x: number; y: number } { return { x: 0, y: 0 }; }
    unproject(): { lng: number; lat: number } { return { lng: 0, lat: 0 }; }
    addControl(): this { return this; }
    removeControl(): this { return this; }
    resize(): this { return this; }
    remove(): void {}
    triggerRepaint(): void {}
    getStyle(): { layers: unknown[]; sources: Record<string, unknown> } { return { layers: [], sources: {} }; }
    setStyle(): this { return this; }
    isStyleLoaded(): boolean { return true; }
    loaded(): boolean { return true; }
    areTilesLoaded(): boolean { return true; }
    getLayer(): undefined { return undefined; }
    getSource(): undefined { return undefined; }
    addSource(): this { return this; }
    addLayer(): this { return this; }
    removeLayer(): this { return this; }
    removeSource(): this { return this; }
    moveLayer(): this { return this; }
    setPaintProperty(): this { return this; }
    setLayoutProperty(): this { return this; }
    setFilter(): this { return this; }
    setMaxPitch(): this { return this; }
    setMinZoom(): this { return this; }
    setMaxZoom(): this { return this; }
    setRenderWorldCopies(): this { return this; }
    queryRenderedFeatures(): unknown[] { return []; }
    querySourceFeatures(): unknown[] { return []; }
    hasImage(): boolean { return false; }
    addImage(): this { return this; }
    loadImage(): Promise<{ data: unknown }> { return Promise.resolve({ data: null }); }

    /** The generation production attached to the most recent flight. */
    lastFlightGeneration(): { key: string; generation: number } {
      const call = this.flyToCalls[this.flyToCalls.length - 1];
      if (!call?.eventData) throw new Error('no flight with event data recorded');
      const [key, generation] = Object.entries(call.eventData)[0] ?? [];
      if (typeof key !== 'string' || typeof generation !== 'number') throw new Error('flight carried no generation');
      return { key, generation };
    }

    /** Land at the last flight's target and emit moveend carrying its generation. */
    settleLastFlight(overrides: { zoom?: number; generation?: number } = {}): void {
      const call = this.flyToCalls[this.flyToCalls.length - 1];
      if (call?.options.center) this.center = { lng: call.options.center[0], lat: call.options.center[1] };
      if (overrides.zoom != null) this.zoom = overrides.zoom;
      else if (call?.options.zoom != null) this.zoom = call.options.zoom;
      this.moving = false;
      const { key, generation } = this.lastFlightGeneration();
      this.emit('moveend', { [key]: overrides.generation ?? generation });
    }
  }
  return { FakeMap, fakeMaps: [] as FakeMap[] };
});

vi.mock('maplibre-gl', () => {
  const namespace = {
    Map: FakeMap,
    setWorkerUrl: (): void => {},
    addProtocol: (): void => {},
    removeProtocol: (): void => {},
    NavigationControl: class {},
    AttributionControl: class {},
    ScaleControl: class {},
    Popup: class {},
    Marker: class {},
    LngLat: class {},
    LngLatBounds: class {},
  };
  return { default: namespace, ...namespace };
});

vi.mock('@deck.gl/maplibre', () => ({
  MapLibreOverlay: class {
    props: Record<string, unknown>;
    constructor(props: Record<string, unknown>) { this.props = props; }
    setProps(props: Record<string, unknown>): void { Object.assign(this.props, props); }
    finalize(): void {}
    onAdd(): HTMLElement { return document.createElement('div'); }
    onRemove(): void {}
    pickObject(): null { return null; }
    pickMultipleObjects(): unknown[] { return []; }
  },
}));

vi.mock('@deck.gl/layers', () => {
  class StubLayer {
    props: Record<string, unknown>;
    id: unknown;
    constructor(props: Record<string, unknown> = {}) {
      this.props = props;
      this.id = props.id;
    }
    clone(props: Record<string, unknown>): StubLayer { return new StubLayer({ ...this.props, ...props }); }
  }
  return {
    ArcLayer: StubLayer,
    GeoJsonLayer: StubLayer,
    IconLayer: StubLayer,
    PathLayer: StubLayer,
    PolygonLayer: StubLayer,
    ScatterplotLayer: StubLayer,
    TextLayer: StubLayer,
  };
});

vi.mock('@/config/basemap-styles', () => ({
  getStyleForProvider: async (): Promise<string> => 'https://basemap.test/style.json',
  buildPMTilesStyle: async (): Promise<null> => null,
  registerPMTilesProtocol: async (): Promise<void> => {},
}));

import { DeckGLMap } from '@/components/DeckGLMap';
import { DEFAULT_MAP_LAYERS } from '@/config/panels';
import {
  setCachedStorageFacilityRegistry,
  __resetStorageFacilityRegistryStoreForTests,
} from '@/shared/storage-facility-registry-store';

type DeckMapState = ConstructorParameters<typeof DeckGLMap>[1];
type MapLayers = DeckMapState['layers'];

const emptyJson = (): Response => new Response('{"type":"FeatureCollection","features":[]}', {
  status: 200,
  headers: { 'Content-Type': 'application/json' },
});

function allLayersOff(): MapLayers {
  return Object.fromEntries(Object.keys(DEFAULT_MAP_LAYERS).map((key) => [key, false])) as unknown as MapLayers;
}

function initialState(overrides: Partial<DeckMapState> = {}): DeckMapState {
  return {
    zoom: 1.5,
    pan: { x: 10, y: 20 },
    view: 'global',
    layers: { ...allLayersOff(), hotspots: true, conflicts: true },
    timeRange: '24h',
    ...overrides,
  };
}

async function createMap(state: DeckMapState = initialState()): Promise<{ map: DeckGLMap; fake: InstanceType<typeof FakeMap> }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const map = new DeckGLMap(container, state, { chrome: false });
  await map.whenReady();
  const fake = fakeMaps[fakeMaps.length - 1];
  if (!fake) throw new Error('DeckGLMap did not construct a maplibre map');
  // The constructor registers movestart/moveend/move/zoom once the style
  // loads; the fake never loads on its own.
  fake.emit('load');
  return { map, fake };
}

beforeAll(async () => {
  await initTestI18n();
});

let maps: DeckGLMap[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn(async () => emptyJson()));
  fakeMaps.length = 0;
  maps = [];
});

afterEach(() => {
  for (const map of maps) map.destroy();
  document.body.innerHTML = '';
  __resetStorageFacilityRegistryStoreForTests();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function mapWith(state?: DeckMapState): Promise<{ map: DeckGLMap; fake: InstanceType<typeof FakeMap> }> {
  const created = await createMap(state);
  maps.push(created.map);
  return created;
}

describe('DeckGLMap Taiwan country clicks', () => {
  it.each(['cii-choropleth-layer', 'resilience-choropleth-layer', 'happiness-choropleth-layer', null])(
    'emits TW from legacy CN-TW in %s', async (layerId) => {
      const { map } = await mapWith();
      const openBrief = vi.fn();
      map.setOnCountryClick(openBrief);
      Reflect.set(map, 'hoveredCountryIso2', 'CN-TW');
      Reflect.set(map, 'hoveredCountryName', 'Taiwan');

      // Invoke the production picking handler; only the GPU picking result is synthetic.
      Reflect.get(map, 'handleClick').call(map, {
        coordinate: [121, 23.5],
        layer: layerId ? { id: layerId } : null,
        object: layerId ? { properties: { 'ISO3166-1-Alpha-2': 'CN-TW', name: 'Taiwan' } } : null,
      });

      expect(openBrief).toHaveBeenCalledExactlyOnceWith({
        lat: 23.5, lon: 121, code: 'TW', name: 'Taiwan',
      });
    },
  );
});

describe('DeckGLMap right-click on a country', () => {
  async function clickFrance(rightButton: boolean, srcEvent: Partial<MouseEvent> = { button: rightButton ? 2 : 0 }): Promise<ReturnType<typeof vi.fn>> {
    const { map } = await mapWith();
    const openBrief = vi.fn();
    map.setOnCountryClick(openBrief);
    Reflect.set(map, 'hoveredCountryIso2', 'FR');
    Reflect.set(map, 'hoveredCountryName', 'France');
    const overlay = Reflect.get(map, 'deckOverlay') as { props: { onClick: (info: unknown, event: unknown) => void } };
    overlay.props.onClick({ coordinate: [2.5, 46.5], layer: null, object: null }, { type: 'click', leftButton: !rightButton, rightButton, srcEvent });
    return openBrief;
  }

  it('leaves the country brief closed so the context menu keeps focus', async () => {
    expect(await clickFrance(true)).not.toHaveBeenCalled();
  });

  it('a left click still opens the country brief', async () => {
    expect(await clickFrance(false)).toHaveBeenCalledExactlyOnceWith({ lat: 46.5, lon: 2.5, code: 'FR', name: 'France' });
  });

  it('a macOS Control-click is a context-menu gesture, so it leaves the brief closed', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)');
    expect(await clickFrance(false, { button: 0, ctrlKey: true })).not.toHaveBeenCalled();
  });

  it('a Control-click elsewhere still opens the country brief', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
    expect(await clickFrance(false, { button: 0, ctrlKey: true })).toHaveBeenCalledOnce();
  });

  type ClickableLayer = { id: string; props: { data?: unknown; onClick?: (info: unknown, event: unknown) => unknown } };

  async function emergencyMap(): Promise<{ map: DeckGLMap; selected: string[]; layers: ClickableLayer[] }> {
    const allOn = Object.fromEntries(Object.keys(DEFAULT_MAP_LAYERS).map((key) => [key, true])) as unknown as MapLayers;
    const { map } = await mapWith(initialState({ layers: allOn }));
    map.setAircraftEmergencies([{ address: 'ae1234', squawk: '7700', lat: 46.5, lon: 2.5 }]);
    const selected: string[] = [];
    (Reflect.get(map, 'container') as HTMLElement).addEventListener('aircraft-emergency-select', (e) => selected.push((e as CustomEvent<string>).detail));
    const built = [(map as unknown as { buildLayers(): unknown }).buildLayers()].flat(Infinity) as (ClickableLayer | null | false)[];
    return { map, selected, layers: built.filter((layer): layer is ClickableLayer => Boolean(layer)) };
  }

  const pick = (layer: ClickableLayer) => ({ layer, object: (layer.props.data as unknown[] | undefined)?.[0] ?? null, coordinate: [2.5, 46.5], x: 0, y: 0 });

  it('a right-click on a picked marker leaves it unselected', async () => {
    const { selected, layers } = await emergencyMap();
    const emergencies = layers.find((layer) => layer.id === 'aircraft-emergencies');
    expect(emergencies?.props.onClick?.(pick(emergencies), { type: 'click', rightButton: true })).toBe(false);
    expect(selected).toEqual([]);
    emergencies?.props.onClick?.(pick(emergencies), { type: 'click', leftButton: true, rightButton: false });
    expect(selected).toEqual(['ae1234']);
  });

  it('no layer consumes a right-click, so the context menu keeps it', async () => {
    const { layers } = await emergencyMap();
    const clickable = layers.filter((layer) => layer.props.onClick);
    expect(clickable.map((layer) => layer.id)).toContain('aircraft-emergencies');
    const consumed = clickable.filter((layer) => layer.props.onClick?.(pick(layer), { type: 'click', rightButton: true }));
    expect(consumed.map((layer) => layer.id)).toEqual([]);
  });
});

describe('DeckGLMap pendingCenter — eager center cache', () => {
  it('setView caches the preset centre and writes view and zoom synchronously', async () => {
    const { map, fake } = await mapWith();
    map.setView('mena');
    expect(map.getCenter()).toEqual({ lat: 28, lon: 45 });
    expect(map.getState().view).toBe('mena');
    expect(map.getState().zoom).toBe(3.5);
    const flight = fake.flyToCalls[fake.flyToCalls.length - 1];
    expect(flight?.options.center).toEqual([45, 28]);
    expect(flight?.options.zoom).toBe(3.5);
    expect(typeof fake.lastFlightGeneration().generation).toBe('number');
  });

  it('an explicit zoom overrides the preset zoom but not its centre', async () => {
    const { map, fake } = await mapWith();
    map.setView('mena', 4);
    expect(map.getState().zoom).toBe(4);
    expect(map.getCenter()).toEqual({ lat: 28, lon: 45 });
    expect(fake.flyToCalls[fake.flyToCalls.length - 1]?.options.zoom).toBe(4);
  });

  it('moveend for the current flight clears the cache and adopts the settled zoom', async () => {
    const { map, fake } = await mapWith();
    map.setView('mena', 4);
    fake.settleLastFlight({ zoom: 4.02 });
    expect(map.getCenter()).toEqual({ lat: 28, lon: 45 });
    expect(map.getState().zoom).toBe(4.02);
    // The cache is gone: a later camera position is what getCenter reports.
    fake.jumpTo({ center: [1, 2] });
    expect(map.getCenter()).toEqual({ lat: 2, lon: 1 });
  });

  it('ignores a stale moveend from a superseded flight', async () => {
    const { map, fake } = await mapWith();
    map.setView('mena');
    const first = fake.lastFlightGeneration();
    map.setView('eu');
    const second = fake.lastFlightGeneration();
    expect(second.generation).not.toBe(first.generation);

    // MapLibre emits the old flight's moveend when the second flyTo stops it.
    fake.center = { lng: 45, lat: 28 };
    fake.emit('moveend', { [first.key]: first.generation });
    expect(map.getCenter()).toEqual({ lat: 50, lon: 15 });

    fake.settleLastFlight();
    expect(map.getCenter()).toEqual({ lat: 50, lon: 15 });
    fake.jumpTo({ center: [3, 4] });
    expect(map.getCenter()).toEqual({ lat: 4, lon: 3 });
  });

  it('a user-driven moveend with no generation clears the cache', async () => {
    const { map, fake } = await mapWith();
    map.setView('america');
    fake.center = { lng: -100, lat: 40 };
    fake.emit('moveend', {});
    expect(map.getCenter()).toEqual({ lat: 40, lon: -100 });
  });

  it('setCenter caches the requested coordinates and zoom', async () => {
    const { map, fake } = await mapWith();
    map.setCenter(41, 29, 6);
    expect(map.getCenter()).toEqual({ lat: 41, lon: 29 });
    expect(map.getState().zoom).toBe(6);
    expect(fake.flyToCalls[fake.flyToCalls.length - 1]?.options.center).toEqual([29, 41]);
  });

  it('setCenter animates by default and jumps when given no duration', async () => {
    const { map, fake } = await mapWith();
    map.setCenter(41, 29, 6);
    expect(fake.flyToCalls[fake.flyToCalls.length - 1]?.options.duration).toBe(500);
    map.setCenter(25, 55, 4, 0);
    expect(fake.flyToCalls[fake.flyToCalls.length - 1]?.options.duration).toBe(0);
  });

});

describe('DeckGLMap state isolation', () => {
  it('the constructor copies pan and layers so caller mutations do not reach internal state', async () => {
    const state = initialState();
    const { map } = await mapWith(state);
    state.layers.hotspots = false;
    state.pan.x = 999;
    expect(map.getState().layers.hotspots).toBe(true);
    expect(map.getState().pan.x).toBe(10);
  });

  it('getState returns fresh pan and layers objects each call', async () => {
    const { map } = await mapWith();
    const first = map.getState();
    const second = map.getState();
    expect(first.layers).not.toBe(second.layers);
    expect(first.pan).not.toBe(second.pan);
    first.layers.hotspots = false;
    first.pan.x = 999;
    expect(map.getState().layers.hotspots).toBe(true);
    expect(map.getState().pan.x).toBe(10);
  });

  it('setLayers copies its input, so later mutations of the caller object are not observed', async () => {
    const { map } = await mapWith();
    const input = { ...allLayersOff(), hotspots: true, conflicts: false };
    map.setLayers(input);
    expect(map.getState().layers.hotspots).toBe(true);
    expect(map.getState().layers.conflicts).toBe(false);
    input.hotspots = false;
    expect(map.getState().layers.hotspots).toBe(true);
    map.getState().layers.conflicts = true;
    expect(map.getState().layers.conflicts).toBe(false);
  });

  it('onStateChange receives a copy, and mutating it does not reach internal state', async () => {
    const { map } = await mapWith();
    let received: DeckMapState | null = null;
    map.setOnStateChange((state) => { received = state; });
    map.setView('eu');
    expect(received).not.toBeNull();
    const snapshot = received as unknown as DeckMapState;
    expect(snapshot.view).toBe('eu');
    snapshot.layers.hotspots = false;
    snapshot.pan.x = 999;
    expect(map.getState().layers.hotspots).toBe(true);
    expect(map.getState().pan.x).toBe(10);
  });
});


describe('DeckGLMap military base viewport commits', () => {
  it('keeps the current viewport when older requests resolve last, and clears old coverage on failure', async () => {
    const replies: ((value: unknown) => void)[] = [];
    listMilitaryBases.mockImplementation(() => new Promise((resolve) => replies.push(resolve)));
    const { map, fake } = await mapWith(initialState({ zoom: 5, layers: { ...allLayersOff(), bases: true } }));
    fake.setZoom(5); fake.emit('moveend', {}); await vi.advanceTimersByTimeAsync(300);
    const state = map as unknown as { serverBases: { id: string }[]; serverBaseClusters: unknown[]; serverBasesLoaded: boolean };
    const result = (id: string) => ({ bases: [{ id, name: id, latitude: 20, longitude: 0 }], clusters: [], totalInView: 1, truncated: false });
    expect(replies).toHaveLength(1);
    fake.setCenter([40, 30]); fake.emit('moveend', {});
    await vi.advanceTimersByTimeAsync(300);
    expect(replies).toHaveLength(2);
    replies[1]!(result('current'));
    await vi.advanceTimersByTimeAsync(0);
    expect(state.serverBases[0]?.id).toBe('current');
    replies[0]!(result('old'));
    await vi.advanceTimersByTimeAsync(0);
    expect(state.serverBases[0]?.id).toBe('current');
    listMilitaryBases.mockRejectedValueOnce(new Error('offline'));
    fake.setCenter([80, 30]); fake.emit('moveend', {});
    await vi.advanceTimersByTimeAsync(300);
    expect(state.serverBases).toEqual([]);
    expect(state.serverBaseClusters).toEqual([]);
    expect(state.serverBasesLoaded).toBe(false);
  });

  it('does not commit a handler empty-200 as loaded coverage', async () => {
    listMilitaryBases.mockResolvedValue({ bases: [], clusters: [], totalInView: 0, truncated: false });
    const { map, fake } = await mapWith(initialState({ zoom: 4, layers: { ...allLayersOff(), bases: true } }));
    fake.setCenter([12, -8]);
    fake.setZoom(4);
    fake.emit('moveend', {});
    await vi.advanceTimersByTimeAsync(300);
    const state = map as unknown as { serverBases: unknown[]; serverBaseClusters: unknown[]; serverBasesLoaded: boolean };
    expect(state.serverBases).toEqual([]);
    expect(state.serverBaseClusters).toEqual([]);
    expect(state.serverBasesLoaded).toBe(false);
  });

  it('rejects a response during the debounce window and after layer disable', async () => {
    let reply!: (value: unknown) => void;
    listMilitaryBases.mockImplementation(() => new Promise((resolve) => { reply = resolve; }));
    const { map, fake } = await mapWith(initialState({ zoom: 6, layers: { ...allLayersOff(), bases: true } }));
    fake.setZoom(6); fake.emit('moveend', {}); await vi.advanceTimersByTimeAsync(300);
    const state = map as unknown as { serverBases: unknown[] };
    fake.setCenter([90, 40]);
    reply({ bases: [{ id: 'stale' }], clusters: [], totalInView: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(state.serverBases).toEqual([]);
    fake.emit('moveend', {}); await vi.advanceTimersByTimeAsync(300);
    map.setLayers(allLayersOff());
    reply({ bases: [{ id: 'disabled' }], clusters: [], totalInView: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(state.serverBases).toEqual([]);
  });
});

it('fetches the current viewport when bases are enabled without another map movement', async () => {
  listMilitaryBases.mockReset();
  listMilitaryBases.mockResolvedValue({ bases: [{ id: 'enabled', name: 'enabled', latitude: 60, longitude: 110 }], clusters: [], totalInView: 1, truncated: false });
  const { map, fake } = await mapWith(initialState({ layers: allLayersOff() }));
  fake.setCenter([110, 60]); fake.setZoom(8); fake.emit('moveend', {});
  await vi.advanceTimersByTimeAsync(300);
  expect(listMilitaryBases).not.toHaveBeenCalled();
  map.setLayers({ ...allLayersOff(), bases: true });
  await vi.advanceTimersByTimeAsync(300);
  expect(listMilitaryBases).toHaveBeenCalledTimes(1);
  expect((map as unknown as { serverBases: { id: string }[] }).serverBases[0]?.id).toBe('enabled');
});

describe('DeckGLMap layer performance notice', () => {
  const checkedToggles = (): HTMLInputElement[] => [...document.querySelectorAll<HTMLInputElement>('.deckgl-layer-toggles .layer-toggle input')]
    .filter(input => input.checked);

  // The full variant ships 13 default layers; a saved set can be larger. Neither
  // is something the visitor just did, so neither may open the notice.
  it('does not warn about the layers a visitor starts with, only about layers they add past the threshold', async () => {
    const allOn = Object.fromEntries(Object.keys(DEFAULT_MAP_LAYERS).map(key => [key, true])) as unknown as MapLayers;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const map = new DeckGLMap(container, initialState({ layers: allOn }), { chrome: true });
    maps.push(map);
    await map.whenReady();

    expect(checkedToggles().length).toBeGreaterThan(14);
    expect(document.querySelector('.layer-warn-overlay')).toBeNull();

    const layer = checkedToggles().find(input => !input.closest('.layer-toggle-locked'));
    if (!layer) throw new Error('no enabled layer to toggle');
    layer.checked = false;
    layer.dispatchEvent(new Event('change'));
    expect(document.querySelector('.layer-warn-overlay')).toBeNull();
    layer.checked = true;
    layer.dispatchEvent(new Event('change'));

    expect(document.querySelector('.layer-warn-overlay')).not.toBeNull();
    await closeNotice();
  });

  // A bulk change (a preset, a shared link) moves the baseline without warning, so
  // the next layer the visitor adds past the threshold still opens the notice.
  it('rebases on bulk setLayers so the next added layer past the threshold still warns', async () => {
    const allOn = Object.fromEntries(Object.keys(DEFAULT_MAP_LAYERS).map(key => [key, true])) as unknown as MapLayers;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const map = new DeckGLMap(container, initialState({ layers: allOn }), { chrome: true });
    maps.push(map);
    await map.whenReady();

    const keep = checkedToggles()
      .filter(input => !input.closest('.layer-toggle-locked'))
      .map(input => input.closest<HTMLElement>('.layer-toggle')!.dataset.layer!)
      .filter(key => key !== 'ciiChoropleth' && key !== 'resilienceScore')
      .slice(0, 13);
    map.setLayers({ ...allLayersOff(), ...Object.fromEntries(keep.map(key => [key, true])) });
    expect(checkedToggles()).toHaveLength(13);
    expect(document.querySelector('.layer-warn-overlay')).toBeNull();

    const added = [...document.querySelectorAll<HTMLInputElement>('.deckgl-layer-toggles .layer-toggle input')]
      .find(input => !input.checked && !input.closest('.layer-toggle-locked'));
    if (!added) throw new Error('no layer to add');
    added.checked = true;
    added.dispatchEvent(new Event('change'));

    expect(document.querySelector('.layer-warn-overlay')).not.toBeNull();
    await closeNotice();
  });

  // Layer search hides non-matching rows; they are still active layers.
  it('counts layers hidden by an active search, so clearing the search and removing a layer never warns', async () => {
    const allOn = Object.fromEntries(Object.keys(DEFAULT_MAP_LAYERS).map(key => [key, true])) as unknown as MapLayers;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const map = new DeckGLMap(container, initialState({ layers: allOn }), { chrome: true });
    maps.push(map);
    await map.whenReady();

    const search = document.querySelector<HTMLInputElement>('.deckgl-layer-toggles .layer-search');
    if (!search) throw new Error('layer search missing');
    search.value = 'nuclear';
    search.dispatchEvent(new Event('input'));
    map.setLayers(map.getState().layers);
    search.value = '';
    search.dispatchEvent(new Event('input'));

    const layer = checkedToggles().find(input => !input.closest('.layer-toggle-locked'));
    if (!layer) throw new Error('no enabled layer to toggle');
    layer.checked = false;
    layer.dispatchEvent(new Event('change'));

    expect(document.querySelector('.layer-warn-overlay')).toBeNull();
  });

  // The notice module allows one dialog at a time and forgets it only after closing.
  async function closeNotice(): Promise<void> {
    document.querySelector<HTMLButtonElement>('.layer-warn-ok')?.click();
    await vi.advanceTimersByTimeAsync(250);
  }
});


describe('DeckGL renderer readiness and settlement', () => {
  it('interrupts the previous move and settles only the current flight', async () => {
    const { map, fake } = await mapWith();
    map.setView('mena');
    const firstFlight = fake.lastFlightGeneration();
    const first = map.whenViewportSettled();
    map.setCenter(41, 29, 6);
    const second = map.whenViewportSettled();
    await expect(first).resolves.toBe(false);
    let settled = false;
    void second.then(() => { settled = true; });
    fake.emit('moveend', { [firstFlight.key]: firstFlight.generation });
    await Promise.resolve();
    expect(settled).toBe(false);
    fake.settleLastFlight();
    await expect(second).resolves.toBe(true);
    expect(map.getCenter()).toEqual({ lat: 41, lon: 29 });
  });

  it.each([false, true])('defers chokepoint opens until ready (destroyed=%s)', async (destroyed) => {
    let release!: () => void;
    const host = Object.create(DeckGLMap.prototype);
    const center = vi.fn();
    const show = vi.fn();
    Object.assign(host, {
      destroyed: false, maplibreMap: null,
      initPromise: new Promise<void>(resolve => { release = resolve; }),
      setCenter: center, popup: { show }, getContainerCenter: () => ({ x: 20, y: 30 }),
    });
    host.openChokepoint('hormuz_strait');
    expect(center).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
    host.maplibreMap = {};
    host.destroyed = destroyed;
    release();
    await Promise.resolve();
    expect(center).toHaveBeenCalledTimes(destroyed ? 0 : 1);
    if (!destroyed) expect(center).toHaveBeenCalledWith(26.5, 56.5, 5);
    expect(show).toHaveBeenCalledTimes(destroyed ? 0 : 1);
    if (!destroyed) expect(show).toHaveBeenCalledWith(expect.objectContaining({ type: 'waterway', x: 20, y: 30 }));
  });
});

describe('DeckGLMap route explorer lane highlight', () => {
  type Layer = { id: unknown; props: Record<string, unknown> };
  type Segment = { routeId: string };
  const layersOf = (map: DeckGLMap): Layer[] =>
    ([(map as unknown as { buildLayers(): unknown }).buildLayers()].flat(Infinity) as (Layer | null | false)[])
      .filter((layer): layer is Layer => Boolean(layer));
  const layer = (map: DeckGLMap, id: string): Layer | undefined => layersOf(map).find((l) => l.id === id);
  const tradeRoutesOn = () => initialState({ layers: { ...allLayersOff(), tradeRoutes: true } });
  const gulfLane = {
    routeId: 'gulf-asia-oil',
    path: [[50.16, 26.64], [56.5, 26.5], [72.9, 18.9]] as [number, number][],
    chokepointIds: ['hormuz_strait'],
  };

  it('draws only the lane, pulses only its chokepoints, dims every route and fits the view', async () => {
    const { map, fake } = await mapWith(tradeRoutesOn());
    const fit = vi.spyOn(fake, 'fitBounds');
    map.highlightLane(gulfLane);

    const legs = layer(map, 'highlighted-lane-layer')?.props.data as { source: [number, number]; target: [number, number] }[];
    expect(legs).toHaveLength(2);
    expect(legs[0]?.source).toEqual([50.16, 26.64]);
    expect(legs[1]?.target).toEqual([72.9, 18.9]);

    const markers = layer(map, 'highlighted-chokepoint-markers')?.props.data as { id: string }[];
    expect(markers.map((m) => m.id)).toEqual(['hormuz_strait']);

    // The full route stays dimmed and thin, so its Malacca leg does not read as part of the lane.
    const routes = layer(map, 'trade-routes-layer');
    const segment = (routes?.props.data as Segment[]).find((s) => s.routeId === 'gulf-asia-oil');
    if (!segment) throw new Error('gulf-asia-oil has no segment');
    expect((routes?.props.getSourceColor as (d: Segment) => number[])(segment)[3]).toBe(40);
    expect((routes?.props.getWidth as (d: Segment) => number)(segment)).not.toBe(6);

    expect(fit).toHaveBeenCalledWith([[50.16, 18.9], [72.9, 26.64]], expect.anything());
  });

  // renderWorldCopies is false, so bounds past 180° would be clamped to a view
  // without the American end. Plain bounds keep both ends on screen.
  it('fits a lane across the antimeridian inside the single rendered world', async () => {
    const { map, fake } = await mapWith(tradeRoutesOn());
    const fit = vi.spyOn(fake, 'fitBounds');
    map.highlightLane({ routeId: 'us-west-northeast-asia', path: [[-118.2, 33.7], [129.04, 35.1]], chokepointIds: [] });
    const [[minLng], [maxLng]] = (fit.mock.calls[0] as unknown[] | undefined)?.[0] as [[number, number], [number, number]];
    expect(minLng).toBe(-118.2);
    expect(maxLng).toBe(129.04);
  });

  it('colors the lane from live scores and scenarios on its own chokepoints only', async () => {
    premium.forced = true;
    try {
      const { map } = await mapWith(tradeRoutesOn());
      const state = map as unknown as {
        storedChokepointData: { chokepoints: { id: string; disruptionScore: number }[] } | null;
        tradeRoutePalette(): Record<'active' | 'disrupted' | 'highRisk' | 'scenario', number[]>;
      };
      const palette = state.tradeRoutePalette();
      const laneColor = () => layer(map, 'highlighted-lane-layer')?.props.getSourceColor;
      const scored = (scores: Record<string, number>) => {
        state.storedChokepointData = { chokepoints: Object.entries(scores).map(([id, disruptionScore]) => ({ id, disruptionScore })) };
      };

      map.highlightLane(gulfLane);
      expect(laneColor()).toEqual(palette.active);
      scored({ hormuz_strait: 80 });
      expect(laneColor()).toEqual(palette.disrupted);
      scored({ hormuz_strait: 50 });
      expect(laneColor()).toEqual(palette.highRisk);
      // Malacca lies past India: its disruption does not color this lane.
      scored({ malacca_strait: 95 });
      expect(laneColor()).toEqual(palette.active);

      map.setScenarioState({ disruptedChokepointIds: ['malacca_strait'], affectedIso2s: [] } as never);
      expect(laneColor()).toEqual(palette.active);
      map.setScenarioState({ disruptedChokepointIds: ['hormuz_strait'], affectedIso2s: [] } as never);
      expect(laneColor()).toEqual(palette.scenario);
    } finally {
      premium.forced = undefined;
    }
  });

  it('fits the lane beside a panel drawn over the map, not under it', async () => {
    const { map, fake } = await mapWith(tradeRoutesOn());
    const container = (map as unknown as { container: HTMLElement }).container;
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(
      { left: 0, right: 1000, top: 0, bottom: 800, width: 1000, height: 800, x: 0, y: 0, toJSON: () => ({}) } as DOMRect,
    );
    const fit = vi.spyOn(fake, 'fitBounds');
    const padding = () => ((fit.mock.lastCall as unknown[] | undefined)?.[1] as { padding: { left: number; right: number } }).padding;

    map.highlightLane(gulfLane, { left: 0, right: 520 });
    expect(padding()).toEqual({ top: 60, bottom: 60, right: 60, left: 580 });

    // A panel that leaves no room for the lane, as on a phone, is ignored.
    map.highlightLane(gulfLane, { left: 0, right: 900 });
    expect(padding().left).toBe(60);
    map.highlightLane(gulfLane);
    expect(padding().left).toBe(60);
  });

  it('clearing, or highlighting a whole route, removes the lane', async () => {
    const { map } = await mapWith(tradeRoutesOn());
    map.highlightLane(gulfLane);
    map.clearHighlightedRoute();
    expect(layer(map, 'highlighted-lane-layer')).toBeUndefined();
    expect(layer(map, 'highlighted-chokepoint-markers')).toBeUndefined();

    map.highlightLane(gulfLane);
    map.highlightRoute(['gulf-asia-oil']);
    expect(layer(map, 'highlighted-lane-layer')).toBeUndefined();
    const markers = layer(map, 'highlighted-chokepoint-markers')?.props.data as { id: string }[];
    expect(markers.map((m) => m.id)).toContain('malacca_strait');
  });
});

describe('DeckGLMap storage facility clicks', () => {
  type StubLayer = { id: unknown; props: Record<string, unknown> };

  function layersOf(map: DeckGLMap): StubLayer[] {
    return ([(map as unknown as { buildLayers(): unknown }).buildLayers()].flat(Infinity) as (StubLayer | null | false)[])
      .filter((layer): layer is StubLayer => Boolean(layer));
  }

  function seedOkoli(): void {
    setCachedStorageFacilityRegistry({
      facilities: {
        okoli: {
          id: 'okoli',
          name: 'Okoli UGS',
          operator: 'PSP d.o.o.',
          facilityType: 'ugs',
          country: 'HR',
          location: { lat: 45.48, lon: 16.68 },
          capacityTwh: 5.8,
          evidence: {
            physicalState: 'operational',
            physicalStateSource: 'operator',
            lastEvidenceUpdate: '2026-04-22T00:00:00Z',
          },
        },
      },
      classifierVersion: 'v1',
      updatedAt: '2026-04-22T00:00:00Z',
    });
  }

  function clickOkoli(map: DeckGLMap): void {
    const storage = layersOf(map).find((entry) => entry.id === 'storage-facilities-layer');
    const dots = storage?.props.data as { id: string }[] | undefined;
    const dot = dots?.find((entry) => entry.id === 'okoli');
    const onClick = storage?.props.onClick as ((info: { object: unknown; x: number; y: number }, event: object) => boolean) | undefined;
    if (!dot || !onClick) throw new Error('Okoli storage dot is not clickable');
    onClick({ object: dot, x: 120, y: 80 }, { type: 'click', leftButton: true, rightButton: false });
  }

  const storageOn = () => initialState({
    layers: { ...allLayersOff(), storageFacilities: true, waterways: true },
  });

  it('draws storage facilities above other point markers', async () => {
    seedOkoli();
    const { map } = await mapWith(storageOn());
    const ids = layersOf(map).map((entry) => entry.id);
    const storageAt = ids.indexOf('storage-facilities-layer');
    const waterwaysAt = ids.indexOf('waterways-layer');
    expect(waterwaysAt).toBeGreaterThanOrEqual(0);
    expect(storageAt).toBeGreaterThan(waterwaysAt);
  });

  it('opens a facility summary when no atlas panel claims the click', async () => {
    seedOkoli();
    const { map } = await mapWith(storageOn());
    clickOkoli(map);

    const popup = document.querySelector('.map-popup');
    expect(popup?.textContent).toContain('Okoli UGS');
    expect(popup?.textContent).toContain('Open in Storage Atlas');

    const opened: string[] = [];
    const onAtlas = (ev: Event): void => {
      opened.push((ev as CustomEvent<{ facilityId?: string }>).detail?.facilityId ?? '');
    };
    window.addEventListener('wm:open-storage-atlas', onAtlas);
    popup?.querySelector<HTMLButtonElement>('[data-open-storage-atlas]')?.click();
    window.removeEventListener('wm:open-storage-atlas', onAtlas);
    expect(opened).toEqual(['okoli']);
  });

  it('leaves the map popup closed when a mounted atlas claims the click', async () => {
    seedOkoli();
    const { map } = await mapWith(storageOn());
    let cancelable = false;
    const onDetail = (ev: Event): void => {
      cancelable = ev.cancelable;
      ev.preventDefault();
    };
    window.addEventListener('energy:open-storage-facility-detail', onDetail);
    clickOkoli(map);
    window.removeEventListener('energy:open-storage-facility-detail', onDetail);

    expect(cancelable).toBe(true);
    expect(document.querySelector('.map-popup')).toBeNull();
  });

  it('forwards coordinates and cropHalfSizeKm into the popup fallback for above-ground storage hubs', async () => {
    setCachedStorageFacilityRegistry({
      facilities: {
        'rotterdam-hub': {
          id: 'rotterdam-hub',
          name: 'Rotterdam ARA Oil Storage',
          operator: 'Vopak',
          facilityType: 'crude_tank_farm',
          country: 'NL',
          location: { lat: 51.9, lon: 4.0 },
          cropHalfSizeKm: 10,
          capacityMb: 42,
          evidence: {
            physicalState: 'operational',
            physicalStateSource: 'regulator',
            lastEvidenceUpdate: '2026-04-22T00:00:00Z',
          },
        },
      },
      classifierVersion: 'v1',
      updatedAt: '2026-04-22T00:00:00Z',
    });
    const { map } = await mapWith(storageOn());
    const showSpy = vi.spyOn((map as unknown as { popup: { show: (arg: unknown) => void } }).popup, 'show');
    const storage = layersOf(map).find((entry) => entry.id === 'storage-facilities-layer');
    const dots = storage?.props.data as { id: string }[] | undefined;
    const dot = dots?.find((entry) => entry.id === 'rotterdam-hub');
    const onClick = storage?.props.onClick as ((info: { object: unknown; x: number; y: number }, event: object) => boolean) | undefined;
    expect(dot).toBeDefined();
    onClick!({ object: dot, x: 120, y: 80 }, { type: 'click', leftButton: true, rightButton: false });

    expect(showSpy).toHaveBeenCalledWith(expect.objectContaining({
      type: 'storageFacility',
      data: expect.objectContaining({
        id: 'rotterdam-hub',
        facilityType: 'crude_tank_farm',
        lat: 51.9,
        lon: 4.0,
        cropHalfSizeKm: 10,
      }),
    }));
  });
});

describe('DeckGLMap teardown', () => {
  it('closes its popup, which lives on document.body, when the renderer is destroyed', async () => {
    const { map } = await createMap();
    const hide = vi.spyOn((map as unknown as { popup: { hide: () => void } }).popup, 'hide');
    map.destroy();
    expect(hide).toHaveBeenCalledTimes(1);
  });
});

describe('DeckGLMap Data Centers retry after a failed load', () => {
  // A failed load of the mapped sites retries on the next enable. Both off/on changes can land
  // before the next frame (render() is coalesced), so the layer-setting paths must reset it.
  const sitesState = (map: DeckGLMap) => map as unknown as { dataCenterSitesState: string };

  it('resets a failed load when the layer is toggled off, before any frame renders', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 503 })));
    const { map } = await createMap(initialState({ layers: { ...allLayersOff(), datacenters: true } }));
    sitesState(map).dataCenterSitesState = 'failed';
    map.toggleLayer('datacenters');
    expect(sitesState(map).dataCenterSitesState).toBe('idle');
    map.toggleLayer('datacenters');
    expect(map.getState().layers.datacenters).toBe(true);
    vi.unstubAllGlobals();
  });

  it('resets a failed load when setLayers turns the layer off, and keeps a load in flight', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 503 })));
    const { map } = await createMap(initialState({ layers: { ...allLayersOff(), datacenters: true } }));
    sitesState(map).dataCenterSitesState = 'failed';
    map.setLayers({ ...allLayersOff(), datacenters: false });
    expect(sitesState(map).dataCenterSitesState).toBe('idle');
    sitesState(map).dataCenterSitesState = 'loading';
    map.setLayers({ ...allLayersOff(), datacenters: true });
    map.setLayers({ ...allLayersOff(), datacenters: false });
    expect(sitesState(map).dataCenterSitesState).toBe('loading');
    vi.unstubAllGlobals();
  });
});

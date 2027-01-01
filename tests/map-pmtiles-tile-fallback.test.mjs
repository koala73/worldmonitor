import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';
import { isBasemapTileError, isBasemapTileReady } from '../src/components/basemap-tile-fallback.ts';

const source = ts.createSourceFile(
  'DeckGLMap.ts',
  readFileSync(new URL('../src/components/DeckGLMap.ts', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest,
  Boolean(1),
);
const declaration = source.statements.find(
  (node) => ts.isClassDeclaration(node) && node.name?.text === 'DeckGLMap',
);
const methods = ['initMapLibre', 'getCenter', 'destroy', 'monitorTileLoading', 'switchToFallbackStyle'];
const body = declaration.members
  .filter((node) => methods.includes(node.name?.getText(source)))
  .map((node) => node.getText(source))
  .join('\n');
const javascript = ts.transpileModule(`class Harness { ${body} }`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

function createMap() {
  const listeners = new Map();
  const styles = [];
  return {
    listeners,
    styles,
    on(event, handler) {
      const list = listeners.get(event) ?? [];
      list.push(handler);
      listeners.set(event, list);
    },
    once(event, handler) {
      this.on(event, handler);
    },
    off(event, handler) {
      const list = listeners.get(event) ?? [];
      listeners.set(event, list.filter((fn) => fn !== handler));
    },
    emit(event, payload) {
      for (const handler of [...(listeners.get(event) ?? [])]) handler(payload);
    },
    getCanvas() {
      return { addEventListener() {} };
    },
    getZoom() {
      return 2;
    },
    getCenter() {
      return { lat: 0, lng: 0 };
    },
    setStyle(style) {
      styles.push(style);
    },
    remove() {},
  };
}

function createHarness() {
  const timeouts = [];
  const map = createMap();
  const dependencies = {
    maplibregl: {
      setWorkerUrl() {},
      Map: class {
        constructor() {
          Object.assign(this, map);
        }
      },
    },
    maplibreWorkerUrl: '',
    VIEW_PRESETS: { global: { latitude: 0, longitude: 0, zoom: 2 } },
    isHappyVariant: Boolean(0),
    document: {
      getElementById: () => ({}),
    },
    MAP_INTERACTION_MODE: 'flat',
    isLightMapTheme: () => Boolean(0),
    FALLBACK_DARK_STYLE: 'https://tiles.openfreemap.org/styles/dark',
    FALLBACK_LIGHT_STYLE: 'https://tiles.openfreemap.org/styles/positron',
    setTrustedHtml() {},
    trustedHtml: (value) => value,
    window: { removeEventListener() {} },
    setTimeout: (callback) => {
      timeouts.push(callback);
      return timeouts.length;
    },
    clearTimeout() {},
    queueMicrotask,
    console: { warn() {}, info() {} },
    localizeMapLabels() {},
    improveBasemapLabels() {},
    isBasemapTileError,
    isBasemapTileReady,
  };
  const Harness = new Function(...Object.keys(dependencies), `${javascript}; return Harness;`)(
    ...Object.values(dependencies),
  );
  const harness = new Harness();
  Object.assign(harness, {
    controlDisclosureCleanups: [],
    popup: { hide() {} },
    container: { querySelector: () => null },
    state: { view: 'global', zoom: 2 },
    pendingCenter: null,
    resolveInitialBasemapStyle: async () => ({
      mapTheme: 'black',
      style: { version: 8, sources: { basemap: { type: 'vector' } }, layers: [] },
    }),
    attachMapLibreInteractionHandlers() {},
    detachMapLibreInteractionHandlers() {},
    destroyed: Boolean(0),
    usedFallbackStyle: Boolean(0),
    webglLost: Boolean(0),
    renderRafId: null,
    countryPulseRaf: null,
    activeFlightTrails: new Map(),
    deckFrameProvider: { wake() {}, dispose() {} },
    layerCache: new Map(),
    tileMonitorGeneration: 0,
    maplibreMap: map,
    initDeck() {},
    loadCountryBoundaries() {},
    fetchServerBases() {},
    render() {},
    applyRadarLayer() {},
    updateCountryLayerPaint() {},
    radarActive: Boolean(0),
  });
  for (const name of [
    'settleViewportMovement',
    'stopTradeAnimation',
    'stopPulseAnimation',
    'stopDayNightTimer',
    'stopWeatherRadar',
    'stopLiveTankersLoop',
    'stopHormuzBypassLoop',
    'applyZoomCap',
  ]) {
    harness[name] = () => {};
  }
  for (const name of [
    'debouncedRebuildLayers',
    'debouncedFetchBases',
    'debouncedFetchAircraft',
    'rafUpdateLayers',
    'heavyGate',
  ]) {
    harness[name] = { cancel() {} };
  }
  return { harness, map, timeouts };
}

test('runtime monitor falls back when PMTiles metadata loads and tile requests fail', () => {
  const { harness, map } = createHarness();
  harness.monitorTileLoading('black');
  map.emit('data', {
    dataType: 'source',
    sourceId: 'basemap',
    sourceDataType: 'metadata',
    isSourceLoaded: Boolean(0),
  });
  map.emit('error', { error: { message: 'Bad response code: 500' }, sourceId: 'basemap' });
  map.emit('error', { error: { message: 'Bad response code: 500' }, sourceId: 'basemap' });
  assert.equal(harness.usedFallbackStyle, Boolean(1));
  assert.deepEqual(map.styles, ['https://tiles.openfreemap.org/styles/dark']);
});

test('runtime monitor counts PMTiles protocol errors toward fallback', () => {
  const { harness, map } = createHarness();
  harness.monitorTileLoading('black');
  map.emit('error', { error: { message: 'Wrong magic number for PMTiles archive' } });
  map.emit('error', { error: { message: 'Bad response code: 500' } });
  assert.equal(harness.usedFallbackStyle, Boolean(1));
  assert.deepEqual(map.styles, ['https://tiles.openfreemap.org/styles/dark']);
});

test('runtime monitor does not fall back after a healthy PMTiles tile load', () => {
  const { harness, map, timeouts } = createHarness();
  harness.monitorTileLoading('black');
  map.emit('data', {
    dataType: 'source',
    sourceId: 'basemap',
    isSourceLoaded: Boolean(1),
    tile: { tileID: { canonical: { z: 2, x: 1, y: 1 } } },
  });
  map.emit('error', { error: { message: 'Bad response code: 500' }, sourceId: 'basemap' });
  map.emit('error', { error: { message: 'Bad response code: 500' }, sourceId: 'basemap' });
  for (const callback of timeouts) callback();
  assert.equal(harness.usedFallbackStyle, Boolean(0));
  assert.deepEqual(map.styles, []);
});

test('startup monitor falls back when PMTiles metadata loads and tile requests fail', async () => {
  const { harness, map } = createHarness();
  await harness.initMapLibre();
  map.emit('data', {
    dataType: 'source',
    sourceId: 'basemap',
    sourceDataType: 'metadata',
    isSourceLoaded: Boolean(0),
  });
  map.emit('error', { error: { message: 'Bad response code: 500' }, sourceId: 'basemap' });
  map.emit('error', { error: { message: 'Bad response code: 500' }, sourceId: 'basemap' });
  assert.equal(harness.usedFallbackStyle, Boolean(1));
});

test('startup monitor counts PMTiles protocol errors toward fallback', async () => {
  const { harness, map } = createHarness();
  await harness.initMapLibre();
  map.emit('error', { error: { message: 'Wrong magic number for PMTiles archive' } });
  map.emit('error', { error: { message: 'Failed to fetch' } });
  assert.equal(harness.usedFallbackStyle, Boolean(1));
});

test('startup monitor does not fall back after a healthy PMTiles tile load', async () => {
  const { harness, map, timeouts } = createHarness();
  await harness.initMapLibre();
  map.emit('data', {
    dataType: 'source',
    sourceId: 'basemap',
    isSourceLoaded: Boolean(1),
    tile: { tileID: { canonical: { z: 2, x: 1, y: 1 } } },
  });
  for (const callback of timeouts) callback();
  assert.equal(harness.usedFallbackStyle, Boolean(0));
});

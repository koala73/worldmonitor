import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';
import { isBasemapTileError, isBasemapTileReady } from '../src/components/basemap-tile-fallback.ts';

const source = ts.createSourceFile(
  'DeckGLMap.ts',
  readFileSync(new URL('../src/components/DeckGLMap.ts', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest,
  true,
);
const declaration = source.statements.find(
  (node) => ts.isClassDeclaration(node) && node.name?.text === 'DeckGLMap',
);
const methods = [
  'initMapLibre',
  'getCenter',
  'destroy',
  'switchBasemap',
  'monitorTileLoading',
  'switchToFallbackStyle',
];
const body = declaration.members
  .filter((node) => methods.includes(node.name?.getText(source)))
  .map((node) => node.getText(source))
  .join('\n');
const javascript = ts.transpileModule(`class Harness { ${body} }`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

const PMTILES_STYLE = { version: 8, sources: { basemap: { type: 'vector' } }, layers: [] };
const FALLBACK_DARK = 'https://tiles.openfreemap.org/styles/dark';
const FALLBACK_LIGHT = 'https://tiles.openfreemap.org/styles/positron';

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
      const wrapped = (...args) => {
        this.off(event, wrapped);
        handler(...args);
      };
      this.on(event, wrapped);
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

function createHarness(options = {}) {
  const activeTimeouts = new Map();
  let nextTimeoutId = 1;
  const createdStyles = [];
  const map = createMap();
  let provider = options.provider ?? 'pmtiles';
  let mapTheme = options.mapTheme ?? 'black';
  const getStyleForProvider =
    options.getStyleForProvider ?? (async () => PMTILES_STYLE);
  const initialStyle = options.initialStyle ?? PMTILES_STYLE;
  const initialMapTheme = options.initialMapTheme ?? mapTheme;

  const dependencies = {
    maplibregl: {
      setWorkerUrl() {},
      Map: class {
        constructor(config) {
          createdStyles.push(config.style);
          Object.assign(this, map);
        }
      },
    },
    maplibreWorkerUrl: '',
    VIEW_PRESETS: { global: { latitude: 0, longitude: 0, zoom: 2 } },
    isHappyVariant: false,
    HAPPY_DARK_STYLE: '/map-styles/happy-dark.json',
    HAPPY_LIGHT_STYLE: '/map-styles/happy-light.json',
    getCurrentTheme: () => 'dark',
    getMapProvider: () => provider,
    getMapTheme: () => mapTheme,
    getStyleForProvider,
    document: {
      getElementById: () => ({}),
    },
    MAP_INTERACTION_MODE: 'flat',
    isLightMapTheme: (theme) => ['light', 'white', 'positron', 'voyager'].includes(theme),
    FALLBACK_DARK_STYLE: FALLBACK_DARK,
    FALLBACK_LIGHT_STYLE: FALLBACK_LIGHT,
    setTrustedHtml() {},
    trustedHtml: (value) => value,
    window: { removeEventListener() {} },
    setTimeout: (callback) => {
      const id = nextTimeoutId++;
      activeTimeouts.set(id, callback);
      return id;
    },
    clearTimeout: (id) => {
      activeTimeouts.delete(id);
    },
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
      mapTheme: initialMapTheme,
      style: initialStyle,
    }),
    attachMapLibreInteractionHandlers() {},
    detachMapLibreInteractionHandlers() {},
    destroyed: false,
    usedFallbackStyle: false,
    webglLost: false,
    renderRafId: null,
    countryPulseRaf: null,
    countryGeoJsonLoaded: false,
    countryHoverSetup: false,
    cachedPlaceLabelBeforeId: undefined,
    activeFlightTrails: new Map(),
    deckFrameProvider: { wake() {}, dispose() {} },
    layerCache: new Map(),
    basemapSwitchSeq: 0,
    tileMonitorGeneration: 0,
    styleLoadTimeoutId: null,
    cleanupStartupTileMonitor: null,
    maplibreMap: map,
    initDeck() {},
    loadCountryBoundaries() {},
    fetchServerBases() {},
    render() {},
    applyRadarLayer() {},
    updateCountryLayerPaint() {},
    radarActive: false,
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
  return {
    harness,
    map,
    activeTimeouts,
    createdStyles,
    setProvider(next) {
      provider = next;
    },
    setMapTheme(next) {
      mapTheme = next;
    },
    fireTimeouts() {
      for (const [id, callback] of [...activeTimeouts.entries()]) {
        if (!activeTimeouts.has(id)) continue;
        activeTimeouts.delete(id);
        callback();
      }
    },
  };
}

test('isBasemapTileReady rejects non-tile source events even when isSourceLoaded is true', () => {
  assert.equal(
    isBasemapTileReady({
      dataType: 'source',
      sourceId: 'basemap',
      sourceDataType: 'metadata',
      isSourceLoaded: true,
    }),
    false,
  );
  assert.equal(
    isBasemapTileReady({
      dataType: 'source',
      sourceId: 'basemap',
      sourceDataType: 'visibility',
      isSourceLoaded: true,
    }),
    false,
  );
  assert.equal(
    isBasemapTileReady({
      dataType: 'source',
      sourceId: 'basemap',
      sourceDataType: 'idle',
      isSourceLoaded: true,
    }),
    false,
  );
  assert.equal(
    isBasemapTileReady({
      dataType: 'source',
      sourceId: 'basemap',
      isSourceLoaded: true,
    }),
    false,
  );
  assert.equal(
    isBasemapTileReady({
      dataType: 'source',
      sourceId: 'basemap',
      tile: { state: 'errored' },
    }),
    false,
  );
  assert.equal(
    isBasemapTileReady({
      dataType: 'source',
      sourceId: 'country-boundaries',
      tile: { state: 'loaded' },
    }),
    false,
  );
  assert.equal(
    isBasemapTileReady({
      dataType: 'source',
      sourceId: 'weather-radar',
      tile: { state: 'loaded' },
    }),
    false,
  );
  assert.equal(
    isBasemapTileReady({
      dataType: 'source',
      sourceId: 'basemap',
      tile: { tileID: { canonical: { z: 2, x: 1, y: 1 } }, state: 'loaded' },
    }),
    true,
  );
});

test('isBasemapTileError ignores overlay sources, detects WKWebView Load failed, and avoids bare 403 substrings', () => {
  assert.equal(isBasemapTileError({ sourceId: 'country-boundaries', error: { message: 'Failed to fetch' } }), false);
  assert.equal(isBasemapTileError({ sourceId: 'weather-radar', error: { message: 'Bad response code: 500' } }), false);
  assert.equal(isBasemapTileError({ error: { message: 'TypeError: Load failed' } }), true);
  assert.equal(isBasemapTileError({ error: { status: 403, message: 'Request rejected' } }), true);
  assert.equal(isBasemapTileError({ error: { message: 'HTTP 403 while loading archive' } }), true);
  assert.equal(isBasemapTileError({ error: { message: 'Unexpected byte offset 14032' } }), false);
});

test('runtime monitor falls back when PMTiles metadata/visibility events arrive without tiles and tile requests fail', () => {
  const { harness, map } = createHarness();
  harness.monitorTileLoading('black');
  map.emit('data', {
    dataType: 'source',
    sourceId: 'basemap',
    sourceDataType: 'metadata',
    isSourceLoaded: true,
  });
  map.emit('error', { error: { message: 'Bad response code: 500' }, sourceId: 'basemap' });
  map.emit('data', {
    dataType: 'source',
    sourceId: 'basemap',
    sourceDataType: 'visibility',
    isSourceLoaded: true,
  });
  map.emit('error', { error: { message: 'Bad response code: 500' }, sourceId: 'basemap' });
  assert.equal(harness.usedFallbackStyle, true);
  assert.deepEqual(map.styles, [FALLBACK_DARK]);
});

test('runtime monitor falls back to Positron on light theme and on 10s timeout', () => {
  const { harness, map, fireTimeouts } = createHarness();
  harness.monitorTileLoading('light');
  map.emit('data', {
    dataType: 'source',
    sourceId: 'basemap',
    sourceDataType: 'idle',
    isSourceLoaded: true,
  });
  fireTimeouts();
  assert.equal(harness.usedFallbackStyle, true);
  assert.deepEqual(map.styles, [FALLBACK_LIGHT]);
});

test('runtime monitor counts PMTiles protocol and WKWebView Load failed errors toward fallback', () => {
  const { harness, map } = createHarness();
  harness.monitorTileLoading('black');
  map.emit('error', { error: { message: 'Wrong magic number for PMTiles archive' } });
  map.emit('error', { error: { message: 'TypeError: Load failed' } });
  assert.equal(harness.usedFallbackStyle, true);
  assert.deepEqual(map.styles, [FALLBACK_DARK]);
});

test('runtime monitor does not fall back after a healthy PMTiles tile load and cancels its timer', () => {
  const { harness, map, activeTimeouts, fireTimeouts } = createHarness();
  harness.monitorTileLoading('black');
  assert.equal(activeTimeouts.size, 1);
  map.emit('data', {
    dataType: 'source',
    sourceId: 'basemap',
    isSourceLoaded: true,
    tile: { tileID: { canonical: { z: 2, x: 1, y: 1 } } },
  });
  assert.equal(activeTimeouts.size, 0);
  map.emit('error', { error: { message: 'Bad response code: 500' }, sourceId: 'basemap' });
  map.emit('error', { error: { message: 'Bad response code: 500' }, sourceId: 'basemap' });
  fireTimeouts();
  assert.equal(harness.usedFallbackStyle, false);
  assert.deepEqual(map.styles, []);
});

test('startup monitor falls back after metadata + tile errors and resets country boundary state before recreate', async () => {
  const { harness, map, activeTimeouts } = createHarness();
  await harness.initMapLibre();
  map.emit('load');
  harness.countryGeoJsonLoaded = true;
  harness.countryHoverSetup = true;
  harness.cachedPlaceLabelBeforeId = 'place-label';
  harness.layerCache.set('cables-layer', { id: 'cables-layer' });
  map.emit('data', {
    dataType: 'source',
    sourceId: 'basemap',
    sourceDataType: 'metadata',
    isSourceLoaded: true,
  });
  map.emit('error', { error: { message: 'Bad response code: 500' }, sourceId: 'basemap' });
  map.emit('error', { error: { message: 'Bad response code: 500' }, sourceId: 'basemap' });
  assert.equal(harness.usedFallbackStyle, true);
  assert.equal(harness.countryGeoJsonLoaded, false);
  assert.equal(harness.countryHoverSetup, false);
  assert.equal(harness.cachedPlaceLabelBeforeId, undefined);
  assert.equal(harness.layerCache.size, 0);
  assert.equal(activeTimeouts.size, 0);
});

test('startup monitor counts PMTiles protocol errors toward fallback', async () => {
  const { harness, map } = createHarness();
  await harness.initMapLibre();
  map.emit('error', { error: { message: 'Wrong magic number for PMTiles archive' } });
  map.emit('error', { error: { message: 'Failed to fetch' } });
  assert.equal(harness.usedFallbackStyle, true);
});

test('startup monitor detaches listeners and cancels timeout after a healthy PMTiles tile load', async () => {
  const { harness, map, activeTimeouts, fireTimeouts } = createHarness();
  await harness.initMapLibre();
  assert.equal(activeTimeouts.size, 1);
  map.emit('data', {
    dataType: 'source',
    sourceId: 'basemap',
    isSourceLoaded: true,
    tile: { tileID: { canonical: { z: 2, x: 1, y: 1 } } },
  });
  assert.equal(activeTimeouts.size, 0);
  assert.equal((map.listeners.get('error') ?? []).length, 0);
  assert.equal((map.listeners.get('data') ?? []).length, 0);
  fireTimeouts();
  assert.equal(harness.usedFallbackStyle, false);
});

test('switchBasemap from OpenFreeMap to PMTiles retires startup monitor and falls back using the new theme', async () => {
  const { harness, map, activeTimeouts, createdStyles, setProvider, setMapTheme, fireTimeouts } = createHarness({
    provider: 'openfreemap',
    mapTheme: 'dark',
    initialStyle: FALLBACK_DARK,
    initialMapTheme: 'dark',
  });
  await harness.initMapLibre();
  assert.equal(harness.usedFallbackStyle, true);
  assert.equal(activeTimeouts.size, 1);
  const startupTimeoutId = [...activeTimeouts.keys()][0];

  setProvider('pmtiles');
  setMapTheme('light');
  await harness.switchBasemap();

  assert.equal(activeTimeouts.has(startupTimeoutId), false, 'startup timeout must be cancelled on switchBasemap');
  assert.equal(harness.usedFallbackStyle, false);
  assert.equal(map.styles.length, 1);
  assert.equal(createdStyles.length, 1, 'startup recreateWithFallback must not run');

  // 1 error is below the 2-error threshold even if startup had earlier errors
  map.emit('error', { error: { message: 'Bad response code: 500' }, sourceId: 'basemap' });
  assert.equal(harness.usedFallbackStyle, false);

  // Timeout triggers runtime fallback with the newly selected light theme (Positron), not stale dark initialMapTheme
  fireTimeouts();
  assert.equal(harness.usedFallbackStyle, true);
  assert.equal(createdStyles.length, 1);
  assert.deepEqual(map.styles, [PMTILES_STYLE, FALLBACK_LIGHT]);
});

test('switchBasemap keeps usedFallbackStyle true when getStyleForProvider returns OpenFreeMap fallback for pmtiles', async () => {
  const { harness, activeTimeouts } = createHarness({
    provider: 'pmtiles',
    mapTheme: 'black',
    getStyleForProvider: async () => FALLBACK_DARK,
  });
  harness.usedFallbackStyle = true;
  await harness.switchBasemap();
  assert.equal(harness.usedFallbackStyle, true);
  assert.equal(activeTimeouts.size, 0);
});

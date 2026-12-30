import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { applyAgentBusAction, applyAnalystActionWithUndo, lookupInvestigationById } from '../src/app/agent-bus-applier.ts';
import type { AppContext } from '../src/app/app-context.ts';
import { noteInvestigationOpenRequested } from '../src/services/investigation-state.ts';
import type { MapLayers, PanelConfig } from '../src/types/index.ts';
import { DASHBOARD_TIME_RANGES } from '../shared/agent-bus-contract.ts';
import { buildActionEvents } from '../server/worldmonitor/intelligence/v1/chat-analyst-actions.ts';

function makePanel() {
  let showCalls = 0;
  let scrollCalls = 0;
  const element = {
    scrollIntoView: () => { scrollCalls += 1; },
  } as unknown as HTMLElement;
  return {
    panel: {
      show: () => { showCalls += 1; },
      getElement: () => element,
    },
    get showCalls() { return showCalls; },
    get scrollCalls() { return scrollCalls; },
  };
}

function makeCtx(overrides: Partial<AppContext> = {}): AppContext {
  const setCenterCalls: Array<[number, number, number | undefined]> = [];
  const setViewCalls: Array<[string, number | undefined]> = [];
  const setLayersCalls: MapLayers[] = [];
  const setTimeRangeCalls: string[] = [];
  const switchToGlobeCalls: number[] = [];
  const switchToFlatCalls: number[] = [];
  let globeMode = false;
  let deckActive = false;
  const mapLayers = {
    conflicts: false,
    weather: false,
    ciiChoropleth: false,
    resilienceScore: false,
    storageFacilities: false,
  } as unknown as MapLayers;
  return {
    panels: {},
    panelSettings: {},
    mapLayers,
    map: {
      setCenter: (lat: number, lon: number, zoom?: number) => { setCenterCalls.push([lat, lon, zoom]); return setCenterCalls.length; },
      setView: (view: string, zoom?: number) => { setViewCalls.push([view, zoom]); },
      setLayers: (layers: MapLayers) => { setLayersCalls.push(layers); },
      setTimeRange: (range: string) => { setTimeRangeCalls.push(range); },
      getTimeRange: () => setTimeRangeCalls.at(-1) ?? '7d',
      switchToGlobe: () => { globeMode = true; deckActive = false; switchToGlobeCalls.push(1); },
      switchToFlat: () => { globeMode = false; deckActive = true; switchToFlatCalls.push(1); },
      isDeckGLActive: () => deckActive,
      isGlobeMode: () => globeMode,
      _calls: { setCenterCalls, setViewCalls, setLayersCalls, setTimeRangeCalls, switchToGlobeCalls, switchToFlatCalls },
    },
    ...overrides,
  } as unknown as AppContext;
}

const entitled = {
  getPanelConfig: (panelId: string): PanelConfig => ({ name: panelId, enabled: true }),
  isPanelAllowed: () => true,
  hasPremiumAccess: () => false,
  applyLayerChange: () => {},
};

describe('agent bus applier', () => {
  it('opens only live, enabled, entitled panels', () => {
    const panel = makePanel();
    const ctx = makeCtx({
      panels: { forecast: panel.panel as never },
      panelSettings: { forecast: { name: 'Forecasts', enabled: true, premium: 'locked' } },
    });
    const result = applyAgentBusAction(ctx, { type: 'open_panel', panelId: 'forecast' }, entitled);

    assert.equal(result.ok, true);
    assert.equal(result.status, 'applied');
    assert.equal(panel.showCalls, 1);
    assert.equal(panel.scrollCalls, 1);
    assert.equal(ctx.panelSettings.forecast.enabled, true);
  });

  it('denies configured disabled lazy panels before requiring a live instance', () => {
    const panel = makePanel();
    const ctx = makeCtx({
      panels: {},
      panelSettings: { forecast: { name: 'Forecasts', enabled: false } },
    });
    const result = applyAgentBusAction(ctx, { type: 'open_panel', panelId: 'forecast' }, entitled);

    assert.equal(result.ok, false);
    assert.equal(result.status, 'denied');
    assert.equal(result.reason, 'panel_disabled');
    assert.deepEqual(result.targets, [
      { target: 'forecast', status: 'denied', reason: 'panel_disabled' },
    ]);
    assert.equal(panel.showCalls, 0);
    assert.equal(panel.scrollCalls, 0);
    assert.equal(ctx.panelSettings.forecast.enabled, false);
  });

  it('rejects unknown or lazy-not-live panels before mutation', () => {
    const lazyCtx = makeCtx({
      panels: {},
      panelSettings: { forecast: { name: 'Forecasts', enabled: true } },
    });
    const lazyResult = applyAgentBusAction(
      lazyCtx,
      { type: 'open_panel', panelId: 'forecast' },
      entitled,
    );
    const unknownResult = applyAgentBusAction(
      makeCtx({ panels: {}, panelSettings: {} }),
      { type: 'open_panel', panelId: 'not-known' },
      entitled,
    );

    assert.equal(lazyResult.ok, false);
    assert.equal(lazyResult.reason, 'panel_not_live');
    assert.equal(unknownResult.ok, false);
    assert.equal(unknownResult.reason, 'panel_not_live');
  });

  it('enforces premium panel entitlement in the applier', () => {
    const panel = makePanel();
    const ctx = makeCtx({
      panels: { forecast: panel.panel as never },
      panelSettings: { forecast: { name: 'Forecasts', enabled: true, premium: 'locked' } },
    });
    const result = applyAgentBusAction(ctx, { type: 'open_panel', panelId: 'forecast' }, {
      ...entitled,
      isPanelAllowed: () => false,
    });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'panel_not_entitled');
    assert.equal(panel.showCalls, 0);
  });

  it('uses canonical security metadata instead of stale saved panel config', () => {
    const panel = makePanel();
    const ctx = makeCtx({
      panels: { forecast: panel.panel as never },
      panelSettings: { forecast: { name: 'Saved Forecasts', enabled: true } },
    });
    let checkedConfig: PanelConfig | undefined;
    const result = applyAgentBusAction(ctx, { type: 'open_panel', panelId: 'forecast' }, {
      ...entitled,
      getPanelConfig: () => ({
        name: 'AI Forecasts',
        enabled: true,
        premium: 'locked',
      }),
      isPanelAllowed: (_panelId, config) => {
        checkedConfig = config;
        return config.premium !== 'locked';
      },
    });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'panel_not_entitled');
    assert.equal(checkedConfig?.premium, 'locked');
    assert.equal(panel.showCalls, 0);
    assert.equal(panel.scrollCalls, 0);
  });

  it('keeps dynamic custom-widget and MCP panels Pro-only without canonical metadata', () => {
    for (const panelId of ['cw-risk-chart', 'mcp-risk-feed']) {
      const deniedPanel = makePanel();
      const freeCtx = makeCtx({
        panels: { [panelId]: deniedPanel.panel as never },
        panelSettings: { [panelId]: { name: 'Dynamic panel', enabled: true } },
      });
      const deniedResult = applyAgentBusAction(
        freeCtx,
        { type: 'open_panel', panelId },
        {
          ...entitled,
          getPanelConfig: (id) => ({ name: id, enabled: false }),
          isPanelAllowed: () => true,
          hasPremiumAccess: () => false,
        },
      );

      assert.equal(deniedResult.ok, false, panelId);
      assert.equal(deniedResult.reason, 'panel_not_entitled', panelId);
      assert.equal(deniedPanel.showCalls, 0, panelId);
    }

    const allowedPanel = makePanel();
    const proCtx = makeCtx({
      panels: { 'cw-risk-chart': allowedPanel.panel as never },
      panelSettings: { 'cw-risk-chart': { name: 'Risk chart', enabled: true } },
    });
    const allowedResult = applyAgentBusAction(
      proCtx,
      { type: 'open_panel', panelId: 'cw-risk-chart' },
      {
        ...entitled,
        getPanelConfig: (panelId) => ({ name: panelId, enabled: false }),
        hasPremiumAccess: () => true,
      },
    );

    assert.equal(allowedResult.ok, true);
    assert.equal(allowedPanel.showCalls, 1);
  });

  it('moves the map only after action validation', () => {
    const ctx = makeCtx();
    const viewChanges: Array<[string | undefined, 'programmatic']> = [];
    const result = applyAgentBusAction(ctx, { type: 'set_view', view: 'mena', zoom: 4 }, {
      ...entitled,
      applyViewChange: (action, source) => { viewChanges.push([action.view, source]); },
    });
    const mapCalls = (ctx.map as never as { _calls: { setViewCalls: Array<[string, number | undefined]> } })._calls;

    assert.equal(result.ok, true);
    assert.deepEqual(mapCalls.setViewCalls, [['mena', 4]]);
    assert.deepEqual(viewChanges, [['mena', 'programmatic']]);
    assert.equal(applyAgentBusAction(ctx, { type: 'set_view', lat: 91, lon: 0 }, entitled).status, 'invalid');
  });

  it('treats missing map as a denied no-op', () => {
    const ctx = makeCtx({ map: null });
    const result = applyAgentBusAction(ctx, { type: 'set_view', view: 'eu' }, entitled);

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'map_unavailable');
  });

  it('filters layers by live state, entitlement, variant, and renderer executability', () => {
    const ctx = makeCtx();
    const result = applyAgentBusAction(ctx, {
      type: 'set_layers',
      layers: {
        conflicts: true,
        resilienceScore: true,
        storageFacilities: true,
        notARealLayer: true,
      },
    }, entitled);
    const mapCalls = (ctx.map as never as { _calls: { setLayersCalls: MapLayers[] } })._calls;

    assert.equal(result.ok, true);
    assert.equal(ctx.mapLayers.conflicts, true);
    assert.equal(ctx.mapLayers.resilienceScore, false);
    assert.equal(ctx.mapLayers.storageFacilities, false);
    assert.equal(mapCalls.setLayersCalls.length, 1);
    assert.deepEqual(
      result.targets.map((target) => [target.target, target.status, target.reason ?? '']),
      [
        ['conflicts', 'applied', ''],
        ['resilienceScore', 'denied', 'layer_not_entitled'],
        ['storageFacilities', 'denied', 'layer_not_executable'],
        ['notARealLayer', 'denied', 'unknown_layer'],
      ],
    );
  });

  it('allows free enhanced layers and clears stale locked layers', () => {
    // DeckGL-active context (kind 'deck'): the enhanced CII choropleth renders
    // on deck + globe, so it must be executable here. The default makeCtx mock
    // models the SVG fallback (kind 'svg'), where CII has no paint path.
    const ctx = makeCtx({
      map: {
        setCenter: () => {},
        setView: () => {},
        setLayers: () => {},
        isDeckGLActive: () => true,
        isGlobeMode: () => false,
      } as never,
    });
    ctx.mapLayers.resilienceScore = true;
    const layerChanges: Array<[keyof MapLayers, boolean, 'programmatic']> = [];
    const result = applyAgentBusAction(ctx, {
      type: 'set_layers',
      layers: { ciiChoropleth: true, resilienceScore: false },
    }, {
      ...entitled,
      applyLayerChange: (layer, enabled, source) => { layerChanges.push([layer, enabled, source]); },
    });

    assert.equal(result.ok, true);
    assert.equal(ctx.mapLayers.ciiChoropleth, true,
      'enhanced layers remain available to free users');
    assert.equal(ctx.mapLayers.resilienceScore, false,
      'free users must be able to clear stale locked state');
    assert.deepEqual(layerChanges, [
      ['ciiChoropleth', true, 'programmatic'],
      ['resilienceScore', false, 'programmatic'],
    ]);
  });

  it('denies layer updates when the normal layer-change side effects are unavailable', () => {
    const ctx = makeCtx();
    const result = applyAgentBusAction(ctx, {
      type: 'set_layers',
      layers: { conflicts: true },
    }, {
      getPanelConfig: entitled.getPanelConfig,
      isPanelAllowed: entitled.isPanelAllowed,
      hasPremiumAccess: entitled.hasPremiumAccess,
    });
    const mapCalls = (ctx.map as never as { _calls: { setLayersCalls: MapLayers[] } })._calls;

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'layer_change_unavailable');
    assert.equal(result.targets[0]?.status, 'denied');
    assert.equal(result.targets[0]?.reason, 'layer_change_unavailable');
    assert.equal(ctx.mapLayers.conflicts, false);
    assert.equal(mapCalls.setLayersCalls.length, 0);
  });

  it('does not partially mutate when every requested layer is denied', () => {
    const ctx = makeCtx();
    const before = ctx.mapLayers;
    const result = applyAgentBusAction(ctx, {
      type: 'set_layers',
      layers: { resilienceScore: true },
    }, entitled);
    const mapCalls = (ctx.map as never as { _calls: { setLayersCalls: MapLayers[] } })._calls;

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'no_allowed_layers');
    assert.equal(ctx.mapLayers, before);
    assert.equal(ctx.mapLayers.resilienceScore, false);
    assert.equal(mapCalls.setLayersCalls.length, 0);
  });

  it('rejects resilienceScore outside DeckGL even for premium users', () => {
    const ctx = makeCtx();
    const result = applyAgentBusAction(ctx, {
      type: 'set_layers',
      layers: { resilienceScore: true },
    }, { ...entitled, hasPremiumAccess: () => true });
    const mapCalls = (ctx.map as never as { _calls: { setLayersCalls: MapLayers[] } })._calls;

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'no_allowed_layers');
    assert.equal(result.targets[0]?.reason, 'layer_not_executable');
    assert.equal(ctx.mapLayers.resilienceScore, false);
    assert.equal(mapCalls.setLayersCalls.length, 0);
  });

  it('normalizes mutually exclusive choropleth layers before applying', () => {
    const layerChanges: Array<[keyof MapLayers, boolean, 'programmatic']> = [];
    const ctx = makeCtx({
      map: {
        setCenter: () => {},
        setView: () => {},
        setLayers: () => {},
        isDeckGLActive: () => true,
        isGlobeMode: () => false,
      } as never,
    });
    ctx.mapLayers.ciiChoropleth = true;

    const result = applyAgentBusAction(ctx, {
      type: 'set_layers',
      layers: { resilienceScore: true },
    }, {
      ...entitled,
      hasPremiumAccess: () => true,
      applyLayerChange: (layer, enabled, source) => { layerChanges.push([layer, enabled, source]); },
    });

    assert.equal(result.ok, true);
    assert.equal(ctx.mapLayers.resilienceScore, true);
    assert.equal(ctx.mapLayers.ciiChoropleth, false);
    assert.deepEqual(layerChanges, [
      ['ciiChoropleth', false, 'programmatic'],
      ['resilienceScore', true, 'programmatic'],
    ]);
  });

  it('reports a normalized-off requested choropleth as an exclusive conflict', () => {
    const layerChanges: Array<[keyof MapLayers, boolean, 'programmatic']> = [];
    const ctx = makeCtx({
      map: {
        setCenter: () => {},
        setView: () => {},
        setLayers: () => {},
        isDeckGLActive: () => true,
        isGlobeMode: () => false,
      } as never,
    });

    const result = applyAgentBusAction(ctx, {
      type: 'set_layers',
      layers: { ciiChoropleth: true, resilienceScore: true },
    }, {
      ...entitled,
      hasPremiumAccess: () => true,
      applyLayerChange: (layer, enabled, source) => { layerChanges.push([layer, enabled, source]); },
    });

    assert.equal(result.ok, true);
    assert.equal(ctx.mapLayers.ciiChoropleth, true);
    assert.equal(ctx.mapLayers.resilienceScore, false);
    assert.deepEqual(result.targets, [
      { target: 'ciiChoropleth', status: 'applied' },
      {
        target: 'resilienceScore',
        status: 'denied',
        reason: 'exclusive_layer_conflict',
      },
    ]);
    assert.deepEqual(layerChanges, [
      ['ciiChoropleth', true, 'programmatic'],
    ]);
  });

  it('denies feature-disabled cyber and unconfigured AIS/outages even when keys exist', () => {
    const ctx = makeCtx();
    ctx.mapLayers.cyberThreats = false;
    ctx.mapLayers.ais = false;
    ctx.mapLayers.outages = false;
    const result = applyAgentBusAction(ctx, {
      type: 'set_layers',
      layers: {
        conflicts: true,
        cyberThreats: true,
        ais: true,
        outages: true,
      },
    }, {
      ...entitled,
      getMapLayerRuntimeAvailability: () => ({
        cyberLayerEnabled: false,
        aisConfigured: false,
        outagesAvailable: false,
      }),
    });
    const mapCalls = (ctx.map as never as { _calls: { setLayersCalls: MapLayers[] } })._calls;

    assert.equal(result.ok, true);
    assert.equal(ctx.mapLayers.conflicts, true);
    assert.equal(ctx.mapLayers.cyberThreats, false);
    assert.equal(ctx.mapLayers.ais, false);
    assert.equal(ctx.mapLayers.outages, false);
    assert.equal(mapCalls.setLayersCalls.length, 1);
    assert.deepEqual(
      result.targets.map((target) => [target.target, target.status, target.reason ?? '']),
      [
        ['conflicts', 'applied', ''],
        ['cyberThreats', 'denied', 'layer_feature_disabled'],
        ['ais', 'denied', 'layer_not_configured'],
        ['outages', 'denied', 'layer_not_configured'],
      ],
    );
  });
  it('applies every dashboard time-range enum through the map control', () => {
    const ctx = makeCtx();
    const ranges = DASHBOARD_TIME_RANGES;
    for (const timeRange of ranges) {
      const result = applyAgentBusAction(ctx, { type: 'set_time_range', timeRange });
      assert.equal(result.ok, true, timeRange);
      assert.equal(result.actionType, 'set_time_range');
      assert.deepEqual(result.requested, { timeRange });
      assert.deepEqual(result.effective, { timeRange });
      assert.deepEqual(result.compatibility, { adjusted: false });
    }
    assert.deepEqual(
      (ctx.map as { _calls: { setTimeRangeCalls: string[] } })._calls.setTimeRangeCalls,
      [...ranges],
    );
  });

  it('rejects unknown time ranges and map modes before mutation', () => {
    const ctx = makeCtx();
    const invalidRange = applyAgentBusAction(ctx, { type: 'set_time_range', timeRange: '12h' });
    const invalidMode = applyAgentBusAction(ctx, { type: 'set_map_mode', mode: 'globe' });

    assert.equal(invalidRange.ok, false);
    assert.equal(invalidRange.status, 'invalid');
    assert.equal(invalidMode.ok, false);
    assert.equal(invalidMode.status, 'invalid');
    assert.deepEqual((ctx.map as { _calls: { setTimeRangeCalls: string[] } })._calls.setTimeRangeCalls, []);
    assert.deepEqual((ctx.map as { _calls: { switchToGlobeCalls: number[] } })._calls.switchToGlobeCalls, []);
  });

  it('focuses a country bounding box without opening a briefing', async () => {
    const ctx = makeCtx();
    const briefCalls: string[] = [];
    const result = await applyAgentBusAction(ctx, { type: 'focus_country', iso2: 'DE' }, {
      ...entitled,
      getCountryMapFocus: (iso2) => iso2 === 'DE'
        ? { iso2: 'DE', lat: 51.1, lon: 10.4, zoom: 5, bbox: [5.8, 47.2, 15.0, 55.0] }
        : null,
    });

    assert.equal(result.ok, true);
    assert.equal(result.actionType, 'focus_country');
    assert.equal(result.viewportActionToken, 1);
    assert.deepEqual(result.requested, { iso2: 'DE' });
    assert.deepEqual(result.effective, { iso2: 'DE', lat: 51.1, lon: 10.4, zoom: 5 });
    assert.deepEqual(
      (ctx.map as { _calls: { setViewCalls: Array<[string, number | undefined]> } })._calls.setViewCalls,
      [['global', undefined]],
    );
    assert.deepEqual(
      (ctx.map as { _calls: { setCenterCalls: Array<[number, number, number | undefined]> } })._calls.setCenterCalls,
      [[51.1, 10.4, 5]],
    );
    assert.deepEqual(briefCalls, []);
  });

  it('denies focus_country as geometry_unavailable when country GeoJSON is not loaded', async () => {
    const ctx = makeCtx();
    const result = await applyAgentBusAction(ctx, { type: 'focus_country', iso2: 'DE' }, {
      ...entitled,
      isCountryGeometryLoaded: () => false,
      getCountryMapFocus: () => ({
        iso2: 'DE', lat: 51.1, lon: 10.4, zoom: 5, bbox: [5.8, 47.2, 15.0, 55.0],
      }),
    });

    assert.equal(result.ok, false);
    assert.equal(result.status, 'denied');
    assert.equal(result.reason, 'geometry_unavailable');
    assert.deepEqual(result.requested, { iso2: 'DE' });
    assert.deepEqual(
      (ctx.map as { _calls: { setCenterCalls: unknown[] } })._calls.setCenterCalls,
      [],
    );
  });

  it('denies unknown country codes with a structured unknown_country result', async () => {
    const ctx = makeCtx();
    const result = await applyAgentBusAction(ctx, { type: 'focus_country', iso2: 'XX' }, {
      ...entitled,
      isCountryGeometryLoaded: () => true,
      getCountryMapFocus: () => null,
    });

    assert.equal(result.ok, false);
    assert.equal(result.status, 'denied');
    assert.equal(result.reason, 'unknown_country');
    assert.deepEqual(result.requested, { iso2: 'XX' });
    assert.deepEqual(
      (ctx.map as { _calls: { setCenterCalls: unknown[] } })._calls.setCenterCalls,
      [],
    );
  });

  it('switches 2d and 3d through the visible map-dimension control', async () => {
    const ctx = makeCtx();

    const to3d = await applyAgentBusAction(ctx, { type: 'set_map_mode', mode: '3d' });
    assert.equal(to3d.ok, true);
    assert.deepEqual(to3d.requested, { mode: '3d' });
    assert.deepEqual(to3d.effective, { mode: '3d', renderer: 'globe' });
    assert.deepEqual(to3d.compatibility, { adjusted: false });
    assert.equal((ctx.map as { _calls: { switchToGlobeCalls: number[] } })._calls.switchToGlobeCalls.length, 1);

    const already3d = await applyAgentBusAction(ctx, { type: 'set_map_mode', mode: '3d' });
    assert.equal(already3d.ok, true);
    assert.match(already3d.message ?? '', /already/);
    assert.equal((ctx.map as { _calls: { switchToGlobeCalls: number[] } })._calls.switchToGlobeCalls.length, 1);

    const to2d = await applyAgentBusAction(ctx, { type: 'set_map_mode', mode: '2d' });
    assert.equal(to2d.ok, true);
    assert.deepEqual(to2d.effective, { mode: '2d', renderer: 'deck' });
    assert.equal((ctx.map as { _calls: { switchToFlatCalls: number[] } })._calls.switchToFlatCalls.length, 1);
  });

  it('disables resilienceScore when switching away from DeckGL, matching the UI', async () => {
    const ctx = makeCtx();
    ctx.map.switchToFlat();
    ctx.mapLayers = { ...ctx.mapLayers, resilienceScore: true };

    const result = await applyAgentBusAction(ctx, { type: 'set_map_mode', mode: '3d' });
    assert.equal(result.ok, true);
    assert.equal(ctx.mapLayers.resilienceScore, false);
    assert.equal(result.compatibility?.adjusted, true);
    assert.deepEqual(result.compatibility?.layers, [{
      layer: 'resilienceScore',
      from: true,
      to: false,
      reason: 'layer_not_executable',
    }]);
    assert.deepEqual(
      (ctx.map as { _calls: { setLayersCalls: MapLayers[] } })._calls.setLayersCalls,
      [ctx.mapLayers],
    );
  });

  it('denies 3d and reports the 2d renderer when globe startup falls back', async () => {
    let globeMode = false;
    let deckActive = true;
    let failGlobe!: () => void;
    const ctx = makeCtx();
    ctx.map.switchToGlobe = () => {
      globeMode = true;
      deckActive = false;
      (ctx.map as { _calls: { switchToGlobeCalls: number[] } })._calls.switchToGlobeCalls.push(1);
      return new Promise((resolve) => {
        failGlobe = () => {
          globeMode = false;
          deckActive = false;
          resolve({ renderer: 'svg', mode: 'flat', fallback: true });
        };
      });
    };
    ctx.map.isGlobeMode = () => globeMode;
    ctx.map.isDeckGLActive = () => deckActive;

    const pending = applyAgentBusAction(ctx, { type: 'set_map_mode', mode: '3d' });
    failGlobe();
    const result = await pending;

    assert.equal(result.ok, false);
    assert.equal(result.status, 'denied');
    assert.equal(result.reason, 'globe_unavailable');
    assert.deepEqual(result.requested, { mode: '3d' });
    assert.deepEqual(result.effective, { mode: '2d', renderer: 'svg' });
    assert.equal(result.compatibility?.adjusted, true);
  });

  it('denies 3d as map_unavailable when the globe and its SVG fallback both fail', async () => {
    let globeMode = false;
    const ctx = makeCtx();
    ctx.map.switchToGlobe = async () => {
      globeMode = true;
      await Promise.resolve();
      globeMode = false;
      throw new Error('SVG chunk unavailable');
    };
    ctx.map.isGlobeMode = () => globeMode;
    ctx.map.isDeckGLActive = () => false;
    const warn = console.warn;
    console.warn = () => {};
    try {
      const result = await applyAgentBusAction(ctx, { type: 'set_map_mode', mode: '3d' });
      assert.equal(result.ok, false);
      assert.equal(result.status, 'denied');
      assert.equal(result.reason, 'map_unavailable');
      assert.deepEqual(result.requested, { mode: '3d' });
    } finally {
      console.warn = warn;
    }
  });

  it('denies an already-active 2d request as map_unavailable while no renderer loaded', async () => {
    const ctx = makeCtx();
    ctx.map.isGlobeMode = () => false;
    ctx.map.isDeckGLActive = () => false;
    (ctx.map as { hasRendererFailed?: () => boolean }).hasRendererFailed = () => true;

    const result = await applyAgentBusAction(ctx, { type: 'set_map_mode', mode: '2d' });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'map_unavailable');
  });

  it('keeps an already-active healthy 2d renderer applied', async () => {
    const ctx = makeCtx();
    ctx.map.isGlobeMode = () => false;
    ctx.map.isDeckGLActive = () => false;
    (ctx.map as { hasRendererFailed?: () => boolean }).hasRendererFailed = () => false;

    const result = await applyAgentBusAction(ctx, { type: 'set_map_mode', mode: '2d' });

    assert.equal(result.ok, true);
  });

  it('enables and opens a disabled panel via enable_panel and restores it on Undo', async () => {
    const panel = makePanel();
    const ctx = makeCtx({
      panels: {},
      panelSettings: { forecast: { name: 'Forecasts', enabled: false } },
    });
    const enabledCalls: Array<[string, boolean]> = [];

    const result = await applyAnalystActionWithUndo(
      ctx,
      { type: 'enable_panel', panelId: 'forecast', openAfter: true },
      {
        ...entitled,
        setPanelEnabled: (panelId, enabled) => {
          enabledCalls.push([panelId, enabled]);
          ctx.panelSettings[panelId] = { name: 'Forecasts', enabled };
          if (enabled) ctx.panels[panelId] = panel.panel as never;
          return {
            ok: true,
            status: 'applied',
            panelId,
            requestedEnabled: enabled,
            effectiveEnabled: enabled,
            changed: true,
            message: enabled ? 'Enabled' : 'Disabled',
          };
        },
        waitForPanelLive: async () => {},
      },
    );

    assert.equal(result.ok, true);
    assert.equal(result.status, 'applied');
    assert.deepEqual(enabledCalls, [['forecast', true]]);
    assert.equal(panel.showCalls, 1);
    assert.equal(typeof result.undo, 'function');

    const undone = await result.undo!();
    assert.equal(undone, 'undone');
    assert.deepEqual(enabledCalls, [['forecast', true], ['forecast', false]]);
    assert.equal(ctx.panelSettings.forecast.enabled, false);
  });

  it('does not claim an unopened panel was opened and holds enable_panel Undo until the user is back on its tab', async () => {
    const ctx = makeCtx({
      panels: {},
      panelSettings: { forecast: { name: 'Forecasts', enabled: false } },
    });
    let currentTab = 'tab-a';
    const enabledCalls: Array<[string, boolean]> = [];

    const result = await applyAnalystActionWithUndo(
      ctx,
      { type: 'enable_panel', panelId: 'forecast', openAfter: true },
      {
        ...entitled,
        getActiveTabId: () => currentTab,
        setPanelEnabled: (panelId, enabled) => {
          enabledCalls.push([panelId, enabled]);
          ctx.panelSettings[panelId] = { name: 'Forecasts', enabled };
          return {
            ok: true,
            status: 'applied',
            panelId,
            requestedEnabled: enabled,
            effectiveEnabled: enabled,
            changed: true,
            message: enabled ? 'Enabled' : 'Disabled',
          };
        },
        waitForPanelLive: async () => 'timeout',
      },
    );

    assert.equal(result.ok, true);
    assert.equal(result.message, 'Enabled Forecasts.');

    // Switching to another tab must prevent stale Undo from mutating the new tab.
    currentTab = 'tab-b';
    assert.equal(await result.undo!(), 'wrong_tab');
    assert.deepEqual(enabledCalls, [['forecast', true]]);

    // Nothing changed on the original tab, so Undo works once the user is back there.
    currentTab = 'tab-a';
    assert.equal(await result.undo!(), 'undone');
    assert.deepEqual(enabledCalls, [['forecast', true], ['forecast', false]]);
  });

  it('restores mutually exclusive choropleth layers on set_layers Undo', async () => {
    const ctx = makeCtx();
    ctx.map!.isDeckGLActive = () => true;
    (ctx.mapLayers as unknown as Record<string, boolean>).ciiChoropleth = true;
    (ctx.mapLayers as unknown as Record<string, boolean>).resilienceScore = false;

    const result = await applyAnalystActionWithUndo(
      ctx,
      { type: 'set_layers', layers: { resilienceScore: true } },
      { ...entitled, hasPremiumAccess: () => true },
    );

    assert.equal(result.ok, true);
    assert.equal((ctx.mapLayers as unknown as Record<string, boolean>).resilienceScore, true);
    assert.equal((ctx.mapLayers as unknown as Record<string, boolean>).ciiChoropleth, false);

    const undone = await result.undo!();
    assert.equal(undone, 'undone');
    assert.equal((ctx.mapLayers as unknown as Record<string, boolean>).resilienceScore, false);
    assert.equal((ctx.mapLayers as unknown as Record<string, boolean>).ciiChoropleth, true);
  });

  it('opens settings to a specific section and closes settings on Undo', async () => {
    const openedSections: Array<string | undefined> = [];
    let closeCalls = 0;
    const ctx = makeCtx({
      unifiedSettings: {
        open: (section) => { openedSections.push(section); },
        close: () => { closeCalls += 1; },
      } as never,
    });

    const result = await applyAnalystActionWithUndo(ctx, {
      type: 'open_settings',
      section: 'notifications',
    });

    assert.equal(result.ok, true);
    assert.deepEqual(openedSections, ['notifications']);
    assert.equal(typeof result.undo, 'function');

    const undone = await result.undo!();
    assert.equal(undone, 'undone');
    assert.equal(closeCalls, 1);
  });

  it('opens Notification settings on the web on desktop, where the section does not exist (#12019)', async () => {
    const openedSections: Array<string | undefined> = [];
    const openedUrls: string[] = [];
    const ctx = makeCtx({
      isDesktopApp: true,
      unifiedSettings: {
        open: (section) => { openedSections.push(section); },
        close: () => {},
      } as never,
    });

    const result = await applyAgentBusAction(ctx, { type: 'open_settings', section: 'notifications' }, {
      openExternalUrl: async (url) => { openedUrls.push(url); return 'native'; },
    });

    assert.equal(result.ok, true);
    assert.deepEqual(openedSections, []);
    assert.deepEqual(openedUrls, ['https://worldmonitor.app/dashboard?settings=notifications']);

    const failed = await applyAgentBusAction(ctx, { type: 'open_settings', section: 'notifications' }, {
      openExternalUrl: async () => 'failed',
    });
    assert.equal(failed.ok, false);
  });

  it('keeps other settings sections in the desktop settings overlay', async () => {
    const openedSections: Array<string | undefined> = [];
    const ctx = makeCtx({
      isDesktopApp: true,
      unifiedSettings: { open: (section) => { openedSections.push(section); }, close: () => {} } as never,
    });
    const result = await applyAgentBusAction(ctx, { type: 'open_settings', section: 'display' }, {
      openExternalUrl: async () => { throw new Error('must not open the web'); },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(openedSections, ['display']);
  });

  it('routes open_billing to Account & Plans settings without mutating billing state', async () => {
    const openedSections: Array<string | undefined> = [];
    const ctx = makeCtx({
      unifiedSettings: {
        open: (section) => { openedSections.push(section); },
        close: () => {},
      } as never,
    });

    const result = await applyAgentBusAction(ctx, {
      type: 'open_billing',
      intent: 'upgrade',
    });

    assert.equal(result.ok, true);
    assert.deepEqual(openedSections, ['account']);
  });

  it('snapshots and restores prior map view state on Undo for set_view and set_time_range', async () => {
    const ctx = makeCtx();
    let syncCount = 0;
    (ctx.map as { getState?: () => { view: string; zoom: number } }).getState = () => ({
      view: 'global',
      zoom: 2,
    });
    (ctx.map as { getCenter?: () => { lat: number; lon: number } }).getCenter = () => ({
      lat: 20,
      lon: 10,
    });

    const viewResult = await applyAnalystActionWithUndo(
      ctx,
      { type: 'set_view', view: 'eu' },
      { syncUrlStateNow: () => { syncCount += 1; } },
    );

    assert.equal(viewResult.ok, true);
    assert.equal(typeof viewResult.undo, 'function');
    const calls = (ctx.map as unknown as { _calls: { setCenterCalls: unknown[]; setViewCalls: unknown[]; setTimeRangeCalls: string[] } })._calls;
    assert.deepEqual(calls.setViewCalls, [['eu', undefined]]);

    await viewResult.undo!();
    assert.deepEqual(calls.setViewCalls, [['eu', undefined], ['global', 2]]);
    assert.deepEqual(calls.setCenterCalls, [[20, 10, 2]]);
    assert.equal(syncCount, 1);

    const rangeResult = await applyAnalystActionWithUndo(
      ctx,
      { type: 'set_time_range', timeRange: '24h' },
    );
    assert.equal(rangeResult.ok, true);
    assert.deepEqual(calls.setTimeRangeCalls, ['24h']);
    await rangeResult.undo!();
    assert.deepEqual(calls.setTimeRangeCalls, ['24h', '7d']);
  });

  it('attaches Undo for open_investigation to exit the overlay or restore a prior investigation', async () => {
    const dispatched: Array<{ type: string; detail: unknown }> = [];
    const origWindow = globalThis.window;
    const origCustomEvent = globalThis.CustomEvent;
    globalThis.CustomEvent = class MockCustomEvent {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    } as never;
    let active: { investigationId: string; transient: boolean } | null = null;
    let overlayCtx: AppContext | null = null;
    globalThis.window = {
      dispatchEvent: (ev: { type: string; detail: { investigationId: string; transient: boolean } }) => {
        dispatched.push({ type: ev.type, detail: ev.detail });
        active = ev.detail;
        if (overlayCtx) overlayCtx.activeInvestigationOverlayId = ev.detail.investigationId;
        return true;
      },
    } as never;
    const lookupInvestigation = async () => 'found' as const;

    try {
      let exitCalls = 0;
      const ctx = makeCtx();

      const freshResult = await applyAnalystActionWithUndo(
        ctx,
        { type: 'open_investigation', investigationId: 'inv-suez-2026' },
        {
          getActiveInvestigation: () => active,
          exitInvestigationOverlay: () => { exitCalls += 1; },
          lookupInvestigation,
        },
      );
      assert.equal(freshResult.ok, true);
      assert.equal(typeof freshResult.undo, 'function');
      await freshResult.undo!();
      assert.equal(exitCalls, 1, 'Undo exits transient overlay when no investigation was previously open');

      dispatched.length = 0;
      const callOrder: string[] = [];
      active = { investigationId: 'inv-prev-2026', transient: false };
      const replaceResult = await applyAnalystActionWithUndo(
        ctx,
        { type: 'open_investigation', investigationId: 'inv-new-2026' },
        {
          getActiveInvestigation: () => active,
          exitInvestigationOverlay: () => {
            exitCalls += 1;
            callOrder.push('exitOverlay');
          },
          lookupInvestigation,
        },
      );
      assert.equal(replaceResult.ok, true);
      assert.equal(typeof replaceResult.undo, 'function');
      await replaceResult.undo!();
      assert.equal(callOrder[0], 'exitOverlay', 'exits transient overlay before reopening pinned investigation');
      assert.deepEqual(dispatched.at(-1), {
        type: 'wm:open-investigation',
        detail: { investigationId: 'inv-prev-2026', transient: false },
      });

      // Captures an in-flight loading overlay directly from ctx.activeInvestigationOverlayId.
      dispatched.length = 0;
      const loadingCtx = makeCtx({ activeInvestigationOverlayId: 'inv-loading-a' } as Partial<AppContext>);
      overlayCtx = loadingCtx;
      const loadingOptions = { exitInvestigationOverlay: () => { exitCalls += 1; }, lookupInvestigation };
      const loadingReplace = await applyAnalystActionWithUndo(
        loadingCtx,
        { type: 'open_investigation', investigationId: 'inv-loading-b' },
        loadingOptions,
      );
      const superseded = await applyAnalystActionWithUndo(
        loadingCtx,
        { type: 'open_investigation', investigationId: 'inv-loading-c' },
        loadingOptions,
      );
      assert.equal(await loadingReplace.undo!(), 'superseded', 'a later investigation survives the older Undo');
      assert.equal(loadingCtx.activeInvestigationOverlayId, 'inv-loading-c');
      await superseded.undo!();
      assert.equal(loadingCtx.activeInvestigationOverlayId, 'inv-loading-b');
      dispatched.length = 0;
      assert.equal(loadingReplace.ok, true);
      await loadingReplace.undo!();
      assert.deepEqual(dispatched.at(-1), {
        type: 'wm:open-investigation',
        detail: { investigationId: 'inv-loading-a', transient: true },
      });
    } finally {
      globalThis.window = origWindow;
      globalThis.CustomEvent = origCustomEvent;
    }
  });
  describe('Undo only reverts state its action still owns', () => {
    function makeViewportCtx() {
      let token = 0;
      let view = 'global';
      let center = { lat: 0, lon: 0 };
      let globe = false;
      let timeRange = '7d';
      let humanGestures = 0;
      const setCenterCalls: Array<[number, number, number | undefined]> = [];
      const ctx = makeCtx();
      Object.assign(ctx.map as object, {
        setView: (next: string) => { view = next; return ++token; },
        setCenter: (lat: number, lon: number, zoom?: number) => {
          setCenterCalls.push([lat, lon, zoom]);
          center = { lat, lon };
          return ++token;
        },
        isViewportActionCurrent: (t: number) => t === token,
        getViewportAuthorityToken: () => humanGestures,
        getViewportActionToken: () => token,
        getState: () => ({ view, zoom: 2 }),
        getCenter: () => center,
        setTimeRange: (range: string) => { timeRange = range; },
        getTimeRange: () => timeRange,
        isGlobeMode: () => globe,
        switchToGlobe: () => { globe = true; center = { lat: 0, lon: -4.7082 }; },
        switchToFlat: () => { globe = false; },
      });
      return {
        ctx,
        get view() { return view; },
        get timeRange() { return timeRange; },
        drag: () => { humanGestures += 1; center = { lat: 35, lon: 105 }; },
        tapMapControl: () => { humanGestures += 1; },
        settle: () => { center = { lat: center.lat, lon: center.lon + 0.23 }; },
        setCenterCalls,
      };
    }

    it('refuses an older set_view Undo after a newer action moved the map', async () => {
      const harness = makeViewportCtx();
      const europe = await applyAnalystActionWithUndo(harness.ctx, { type: 'set_view', view: 'eu' });
      const asia = await applyAnalystActionWithUndo(harness.ctx, { type: 'set_view', view: 'asia' });

      assert.equal(await europe.undo!(), 'superseded');
      assert.equal(harness.view, 'asia', 'the newer Asia change survives the older Undo');

      assert.equal(await asia.undo!(), 'undone');
      assert.equal(harness.view, 'eu');
    });

    it('refuses set_view Undo after the user changed the region by hand', async () => {
      const harness = makeViewportCtx();
      const africa = await applyAnalystActionWithUndo(harness.ctx, { type: 'set_view', view: 'africa' });
      harness.ctx.map!.setView('latam' as never);

      assert.equal(await africa.undo!(), 'superseded');
      assert.equal(harness.view, 'latam');
    });

    it('refuses set_view Undo after the user dragged the map', async () => {
      const harness = makeViewportCtx();
      const europe = await applyAnalystActionWithUndo(harness.ctx, { type: 'set_view', view: 'eu' });
      harness.drag();

      assert.equal(await europe.undo!(), 'superseded');
      assert.equal(harness.view, 'eu');
      assert.deepEqual(harness.setCenterCalls, []);
    });

    it('undoes focus_country to the camera it replaced, not the one before geometry loaded', async () => {
      const harness = makeViewportCtx();
      let loaded = false;
      let releaseGeometry!: () => void;
      const geometry = new Promise<void>((resolve) => { releaseGeometry = () => { loaded = true; resolve(); }; });
      const focusing = applyAnalystActionWithUndo(harness.ctx, { type: 'focus_country', iso2: 'JP' }, {
        isCountryGeometryLoaded: () => loaded,
        loadCountryGeometry: () => geometry,
        getCountryMapFocus: (iso2) => ({ iso2, lat: 36, lon: 138, zoom: 4 }),
      });
      harness.ctx.map!.setCenter(10, 20, 2);
      releaseGeometry();
      const japan = await focusing;

      assert.equal(await japan.undo!(), 'undone');
      assert.deepEqual(harness.setCenterCalls.at(-1), [10, 20, 2], 'Undo returns to the move made while geometry loaded');
    });

    it('still undoes set_view after a click on an in-map control that left the camera alone', async () => {
      const harness = makeViewportCtx();
      const europe = await applyAnalystActionWithUndo(harness.ctx, { type: 'set_view', view: 'eu' });
      harness.tapMapControl();

      assert.equal(await europe.undo!(), 'undone');
      assert.equal(harness.view, 'global');
    });

    // The globe animates programmatic moves: getCenter/getState read the live camera,
    // so right after setCenter returns they still report the start of the tween.
    function makeAnimatedGlobeCtx() {
      let token = 0;
      let view = 'global';
      let camera = { lat: 0, lon: 0, zoom: 2 };
      let target: { lat: number; lon: number; zoom: number } | null = null;
      let humanGestures = 0;
      let surfaceGestures = 0;
      let releaseSettle: (() => void) | null = null;
      const ctx = makeCtx();
      Object.assign(ctx.map as object, {
        setView: (next: string) => { view = next; return ++token; },
        setCenter: (lat: number, lon: number, zoom?: number) => {
          target = { lat, lon, zoom: zoom ?? camera.zoom };
          return ++token;
        },
        isViewportActionCurrent: (t: number) => t === token,
        getViewportAuthorityToken: () => humanGestures,
        getMapSurfaceGestureToken: () => surfaceGestures,
        getViewportActionToken: () => token,
        whenViewportSettled: () => new Promise<void>((resolve) => { releaseSettle = resolve; }),
        getState: () => ({ view, zoom: camera.zoom }),
        getCenter: () => ({ lat: camera.lat, lon: camera.lon }),
        isGlobeMode: () => true,
      });
      return {
        ctx,
        get view() { return view; },
        land: async () => {
          if (target) camera = { ...target };
          releaseSettle?.();
          await new Promise((resolve) => setTimeout(resolve, 0));
        },
        autoRotate: () => { camera = { ...camera, lon: camera.lon + 12 }; },
        tapMapControl: () => { humanGestures += 1; },
        tapGlobe: () => { humanGestures += 1; },
        drag: () => { humanGestures += 1; surfaceGestures += 1; camera = { ...camera, lat: camera.lat - 20 }; },
        dragSideways: () => { humanGestures += 1; surfaceGestures += 1; camera = { ...camera, lon: camera.lon - 20 }; },
      };
    }

    it('still undoes set_view on the animated globe after an in-map control tap', async () => {
      const harness = makeAnimatedGlobeCtx();
      const japan = await applyAnalystActionWithUndo(harness.ctx, { type: 'focus_country', iso2: 'JP' }, {
        getCountryMapFocus: (iso2) => ({ iso2, lat: 36, lon: 138, zoom: 4 }),
      });
      await harness.land();
      harness.tapMapControl();

      assert.equal(await japan.undo!(), 'undone');
    });

    it('still undoes on the globe after idle auto-rotation and an in-map control tap', async () => {
      const harness = makeAnimatedGlobeCtx();
      const europe = await applyAnalystActionWithUndo(harness.ctx, { type: 'set_view', view: 'eu' });
      await harness.land();
      harness.autoRotate();
      harness.tapMapControl();

      assert.equal(await europe.undo!(), 'undone');
      assert.equal(harness.view, 'global');
    });

    it('still undoes on the auto-rotating globe after a tap on the globe itself', async () => {
      const harness = makeAnimatedGlobeCtx();
      const europe = await applyAnalystActionWithUndo(harness.ctx, { type: 'set_view', view: 'eu' });
      await harness.land();
      harness.autoRotate();
      harness.tapGlobe();

      assert.equal(await europe.undo!(), 'undone');
    });

    it('refuses globe Undo after the user dragged the globe sideways', async () => {
      const harness = makeAnimatedGlobeCtx();
      const europe = await applyAnalystActionWithUndo(harness.ctx, { type: 'set_view', view: 'eu' });
      await harness.land();
      harness.dragSideways();

      assert.equal(await europe.undo!(), 'superseded');
      assert.equal(harness.view, 'eu');
    });

    it('refuses globe Undo after the user dragged the globe', async () => {
      const harness = makeAnimatedGlobeCtx();
      const japan = await applyAnalystActionWithUndo(harness.ctx, { type: 'focus_country', iso2: 'JP' }, {
        getCountryMapFocus: (iso2) => ({ iso2, lat: 36, lon: 138, zoom: 4 }),
      });
      await harness.land();
      harness.drag();

      assert.equal(await japan.undo!(), 'superseded');
    });

    it('refuses set_layers Undo after the layer was changed again', async () => {
      const harness = makeViewportCtx();
      const layerCalls: Array<[string, boolean]> = [];
      const options = {
        applyLayerChange: (layer: keyof MapLayers, enabled: boolean) => {
          layerCalls.push([layer, enabled]);
          harness.ctx.mapLayers[layer] = enabled;
        },
      };
      harness.ctx.mapLayers.conflicts = false;
      const on = await applyAnalystActionWithUndo(harness.ctx, { type: 'set_layers', layers: { conflicts: true } }, options);
      assert.equal(on.ok, true);
      harness.ctx.mapLayers.conflicts = false;
      layerCalls.length = 0;

      assert.equal(await on.undo!(), 'superseded');
      assert.deepEqual(layerCalls, [], 'no layer is touched by the stale Undo');
      assert.equal(harness.ctx.mapLayers.conflicts, false);
    });

    it('refuses set_map_mode Undo after the renderer was switched back', async () => {
      const harness = makeViewportCtx();
      const toGlobe = await applyAnalystActionWithUndo(harness.ctx, { type: 'set_map_mode', mode: '3d' });
      assert.equal(toGlobe.ok, true);
      harness.ctx.map!.switchToFlat();

      assert.equal(await toGlobe.undo!(), 'superseded');
      assert.equal(harness.ctx.map!.isGlobeMode(), false);
      assert.deepEqual(harness.setCenterCalls, []);
    });

    it('keeps a manual pan when undoing set_map_mode', async () => {
      const harness = makeViewportCtx();
      const toGlobe = await applyAnalystActionWithUndo(harness.ctx, { type: 'set_map_mode', mode: '3d' });
      harness.drag();

      assert.equal(await toGlobe.undo!(), 'undone');
      assert.deepEqual(harness.setCenterCalls, [], 'the pre-action centre does not overwrite the pan');
    });

    it('keeps a later programmatic move when undoing set_map_mode', async () => {
      const harness = makeViewportCtx();
      const toGlobe = await applyAnalystActionWithUndo(harness.ctx, { type: 'set_map_mode', mode: '3d' });
      harness.ctx.map!.setCenter(35, 139, 5);

      assert.equal(await toGlobe.undo!(), 'undone');
      assert.deepEqual(harness.setCenterCalls, [[35, 139, 5]], 'Tokyo survives the mode Undo');
    });

    it('refuses set_time_range Undo after the range changed again', async () => {
      const harness = makeViewportCtx();
      const range = await applyAnalystActionWithUndo(harness.ctx, { type: 'set_time_range', timeRange: '24h' });
      harness.ctx.map!.setTimeRange('48h' as never);

      assert.equal(await range.undo!(), 'superseded');
      assert.equal(harness.timeRange, '48h');
    });

    it('restores the pre-action centre when undoing set_map_mode', async () => {
      const harness = makeViewportCtx();
      const toGlobe = await applyAnalystActionWithUndo(harness.ctx, { type: 'set_map_mode', mode: '3d' });
      assert.equal(toGlobe.ok, true);
      harness.settle();

      assert.equal(await toGlobe.undo!(), 'undone');
      assert.deepEqual(harness.setCenterCalls.at(-1), [0, 0, 2]);
    });
  });

  it('denies open_investigation for an id that does not exist', async () => {
    const dispatched: string[] = [];
    const origWindow = globalThis.window;
    globalThis.window = { dispatchEvent: (ev: { type: string }) => { dispatched.push(ev.type); return true; } } as never;
    try {
      const result = await applyAnalystActionWithUndo(
        makeCtx(),
        { type: 'open_investigation', investigationId: 'inv_does-not-exist-42' },
        { lookupInvestigation: async () => 'missing' },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'investigation_not_found');
      assert.deepEqual(dispatched, []);
    } finally {
      globalThis.window = origWindow;
    }
  });

  it('still opens the War Room when the investigation lookup is inconclusive', async () => {
    const dispatched: string[] = [];
    const origWindow = globalThis.window;
    const origCustomEvent = globalThis.CustomEvent;
    globalThis.CustomEvent = class { detail: unknown; constructor(_t: string, init?: { detail?: unknown }) { this.detail = init?.detail; } } as never;
    globalThis.window = {
      dispatchEvent: (ev: { detail: { investigationId: string } }) => { dispatched.push(ev.detail.investigationId); return true; },
    } as never;
    try {
      const result = await applyAgentBusAction(makeCtx(), { type: 'open_investigation', investigationId: 'inv_a' }, {
        lookupInvestigation: async () => 'unknown',
      });
      assert.equal(result.ok, true);
      assert.deepEqual(dispatched, ['inv_a']);
    } finally {
      globalThis.window = origWindow;
      globalThis.CustomEvent = origCustomEvent;
    }
  });

  it('maps investigation lookups so only a confirmed absence counts as missing', async () => {
    assert.equal(await lookupInvestigationById('inv_a', async () => ({ investigation: { id: 'inv_a' } })), 'found');
    assert.equal(await lookupInvestigationById('inv_a', async () => ({ investigation: undefined, unavailable: true })), 'unknown');
    assert.equal(await lookupInvestigationById('inv_a', async () => { throw new Error('network'); }), 'unknown');
    assert.equal(await lookupInvestigationById('inv_a', async () => ({ investigation: undefined, unavailable: false })), 'missing');
  });

  it('drops an older open_investigation whose lookup finishes after a newer one', async () => {
    const dispatched: string[] = [];
    const origWindow = globalThis.window;
    const origCustomEvent = globalThis.CustomEvent;
    globalThis.CustomEvent = class { detail: unknown; constructor(_t: string, init?: { detail?: unknown }) { this.detail = init?.detail; } } as never;
    globalThis.window = {
      dispatchEvent: (ev: { detail: { investigationId: string } }) => { dispatched.push(ev.detail.investigationId); return true; },
    } as never;
    try {
      let releaseA!: () => void;
      const slowA = new Promise<void>((resolve) => { releaseA = resolve; });
      const ctx = makeCtx();
      const lookupInvestigation = async (id: string) => {
        if (id === 'inv_a') await slowA;
        return 'found' as const;
      };
      const openA = applyAgentBusAction(ctx, { type: 'open_investigation', investigationId: 'inv_a' }, { lookupInvestigation });
      const openB = await applyAgentBusAction(ctx, { type: 'open_investigation', investigationId: 'inv_b' }, { lookupInvestigation });
      releaseA();
      const resultA = await openA;

      assert.equal(openB.ok, true);
      assert.equal(resultA.ok, false);
      assert.equal(resultA.reason, 'superseded');
      assert.deepEqual(dispatched, ['inv_b']);
    } finally {
      globalThis.window = origWindow;
      globalThis.CustomEvent = origCustomEvent;
    }
  });

  it('drops an analyst open_investigation when the user opened a pinned investigation during the lookup', async () => {
    const dispatched: string[] = [];
    const origWindow = globalThis.window;
    const origCustomEvent = globalThis.CustomEvent;
    globalThis.CustomEvent = class { detail: unknown; constructor(_t: string, init?: { detail?: unknown }) { this.detail = init?.detail; } } as never;
    globalThis.window = {
      dispatchEvent: (ev: { detail: { investigationId: string } }) => { dispatched.push(ev.detail.investigationId); return true; },
    } as never;
    try {
      const result = await applyAgentBusAction(makeCtx(), { type: 'open_investigation', investigationId: 'inv_a' }, {
        lookupInvestigation: async () => {
          noteInvestigationOpenRequested();
          return 'found';
        },
      });

      assert.equal(result.ok, false);
      assert.equal(result.reason, 'superseded');
      assert.deepEqual(dispatched, [], 'the pinned investigation stays in the War Room');
    } finally {
      globalThis.window = origWindow;
      globalThis.CustomEvent = origCustomEvent;
    }
  });

  it('drops an analyst open_investigation when the user exited or pinned the overlay during the lookup', async () => {
    const dispatched: string[] = [];
    const origWindow = globalThis.window;
    const origCustomEvent = globalThis.CustomEvent;
    globalThis.CustomEvent = class { detail: unknown; constructor(_t: string, init?: { detail?: unknown }) { this.detail = init?.detail; } } as never;
    globalThis.window = {
      dispatchEvent: (ev: { detail: { investigationId: string } }) => { dispatched.push(ev.detail.investigationId); return true; },
    } as never;
    try {
      const ctx = makeCtx();
      ctx.activeInvestigationOverlayId = 'inv_current';
      const result = await applyAgentBusAction(ctx, { type: 'open_investigation', investigationId: 'inv_a' }, {
        lookupInvestigation: async () => {
          ctx.activeInvestigationOverlayId = null;
          return 'found';
        },
      });

      assert.equal(result.ok, false);
      assert.equal(result.reason, 'superseded');
      assert.deepEqual(dispatched, []);
    } finally {
      globalThis.window = origWindow;
      globalThis.CustomEvent = origCustomEvent;
    }
  });

  it('waits for country geometry before denying focus_country', async () => {
    let loaded = false;
    const result = await applyAgentBusAction(makeCtx(), { type: 'focus_country', iso2: 'FR' }, {
      isCountryGeometryLoaded: () => loaded,
      loadCountryGeometry: async () => { loaded = true; },
      getCountryMapFocus: (iso2) => ({ iso2, lat: 46, lon: 2, zoom: 5 }),
    });
    assert.equal(result.ok, true);
  });

  it('restores scrollable ancestor containers and analyst window placement on open_panel Undo', async () => {
    const scrollContainer = {
      scrollTop: 120,
      scrollHeight: 2400,
      clientHeight: 800,
      parentElement: null,
      scrollTo(opts: { top?: number }) {
        if (typeof opts?.top === 'number') this.scrollTop = opts.top;
      },
    };
    const panelEl = {
      parentElement: scrollContainer,
      classList: { contains: () => false },
      style: { display: '' },
      scrollIntoView(opts?: ScrollIntoViewOptions) {
        scrollContainer.scrollTop = opts?.block === 'start' ? 600 : 780;
      },
    };
    const ctx = makeCtx({
      panels: {
        cii: {
          show: () => {},
          hide: () => {},
          getElement: () => panelEl,
        } as never,
      },
      panelSettings: {
        cii: { name: 'CII', enabled: true, priority: 1 },
      },
    });

    let revealedPanelId: string | null = null;
    let restoredPlacement = 0;
    const result = await applyAnalystActionWithUndo(
      ctx,
      { type: 'open_panel', panelId: 'cii', label: 'Open CII' },
      {
        getPanelConfig: () => ({ name: 'CII', enabled: true, priority: 1 }),
        isPanelAllowed: () => true,
        onRevealPanel: (_el, panelId) => {
          revealedPanelId = panelId;
          return {
            peeked: false,
            restore: () => { restoredPlacement += 1; },
          };
        },
      },
    );

    assert.equal(result.ok, true);
    assert.equal(revealedPanelId, 'cii');
    assert.equal(scrollContainer.scrollTop, 780);
    assert.equal(typeof result.undo, 'function');

    const undone = await result.undo!();
    assert.equal(undone, 'undone');
    assert.equal(scrollContainer.scrollTop, 120, 'Undo must restore the actual scroll container');
    assert.equal(restoredPlacement, 1, 'Undo must restore the analyst floating window placement');
  });

  it('calls onRevealMap for set_view and restores placement on Undo', async () => {
    const ctx = makeCtx();
    (ctx.map as { getState?: () => { view: string; zoom: number } }).getState = () => ({
      view: 'global',
      zoom: 2,
    });
    (ctx.map as { getCenter?: () => { lat: number; lon: number } }).getCenter = () => ({
      lat: 20,
      lon: 0,
    });

    let mapRevealed = 0;
    let mapRestored = 0;
    const result = await applyAnalystActionWithUndo(
      ctx,
      { type: 'set_view', view: 'eu', label: 'Show Europe' },
      {
        onRevealMap: () => {
          mapRevealed += 1;
          return () => { mapRestored += 1; };
        },
      },
    );

    assert.equal(result.ok, true);
    assert.equal(mapRevealed, 1);

    const undone = await result.undo!();
    assert.equal(undone, 'undone');
    assert.equal(mapRestored, 1);
  });

  it('calls onRevealMap for set_layers and set_map_mode and restores placement on Undo', async () => {
    const ctx = makeCtx();
    ctx.map!.isDeckGLActive = () => true;

    let layerReveals = 0;
    let layerRestores = 0;
    const layerResult = await applyAnalystActionWithUndo(
      ctx,
      { type: 'set_layers', layers: { conflicts: true }, label: 'Enable Conflicts' },
      {
        ...entitled,
        onRevealMap: () => {
          layerReveals += 1;
          return () => { layerRestores += 1; };
        },
      },
    );
    assert.equal(layerResult.ok, true);
    assert.equal(layerReveals, 1);
    assert.equal(await layerResult.undo!(), 'undone');
    assert.equal(layerRestores, 1);

    let modeReveals = 0;
    let modeRestores = 0;
    const modeResult = await applyAnalystActionWithUndo(
      ctx,
      { type: 'set_map_mode', mode: '3d', label: 'Switch to 3D Globe' },
      {
        ...entitled,
        onRevealMap: () => {
          modeReveals += 1;
          return () => { modeRestores += 1; };
        },
      },
    );
    assert.equal(modeResult.ok, true);
    assert.equal(modeReveals, 1);
    assert.equal(await modeResult.undo!(), 'undone');
    assert.equal(modeRestores, 1);
  });

  it('restores scrollable ancestor containers on enable_panel Undo', async () => {
    const scrollContainer = {
      scrollTop: 140,
      scrollHeight: 2400,
      clientHeight: 800,
      parentElement: null,
      scrollTo(opts: { top?: number }) {
        if (typeof opts?.top === 'number') this.scrollTop = opts.top;
      },
    };
    const panelEl = {
      parentElement: scrollContainer,
      classList: { contains: () => false },
      style: { display: '' },
      scrollIntoView() {
        scrollContainer.scrollTop = 910;
      },
    };
    const ctx = makeCtx({
      panels: {},
      panelSettings: { forecast: { name: 'Forecasts', enabled: false } },
    });

    const result = await applyAnalystActionWithUndo(
      ctx,
      { type: 'enable_panel', panelId: 'forecast', openAfter: true },
      {
        ...entitled,
        setPanelEnabled: (panelId, enabled) => {
          ctx.panelSettings[panelId] = { name: 'Forecasts', enabled };
          if (enabled) {
            ctx.panels[panelId] = { show: () => {}, hide: () => {}, getElement: () => panelEl } as never;
          }
          return {
            ok: true,
            status: 'applied',
            panelId,
            requestedEnabled: enabled,
            effectiveEnabled: enabled,
            changed: true,
            message: enabled ? 'Enabled' : 'Disabled',
          };
        },
        waitForPanelLive: async () => {},
      },
    );

    assert.equal(result.ok, true);
    assert.equal(scrollContainer.scrollTop, 910, 'enable_panel scrolls the opened panel into view');
    assert.equal(await result.undo!(), 'undone');
    assert.equal(scrollContainer.scrollTop, 140, 'enable_panel Undo must restore the scroll container');
  });

  it('restores enable_panel reveal placement only when Undo succeeds', async () => {
    const panel = makePanel();
    const ctx = makeCtx({
      panels: {},
      panelSettings: { forecast: { name: 'Forecasts', enabled: false } },
    });
    let allowDisable = false;
    let revealRestores = 0;

    const result = await applyAnalystActionWithUndo(
      ctx,
      { type: 'enable_panel', panelId: 'forecast', openAfter: true },
      {
        ...entitled,
        setPanelEnabled: (panelId, enabled) => {
          if (!enabled && !allowDisable) {
            return {
              ok: false,
              status: 'denied',
              panelId,
              requestedEnabled: enabled,
              effectiveEnabled: true,
              changed: false,
              message: 'Blocked',
            };
          }
          ctx.panelSettings[panelId] = { name: 'Forecasts', enabled };
          if (enabled) ctx.panels[panelId] = panel.panel as never;
          return {
            ok: true,
            status: 'applied',
            panelId,
            requestedEnabled: enabled,
            effectiveEnabled: enabled,
            changed: true,
            message: enabled ? 'Enabled' : 'Disabled',
          };
        },
        waitForPanelLive: async () => {},
        onRevealPanel: () => ({
          peeked: false,
          restore: () => { revealRestores += 1; },
        }),
      },
    );

    assert.equal(result.ok, true);
    assert.equal(await result.undo!(), 'failed');
    assert.equal(revealRestores, 0, 'failed Undo must not restore reveal placement');

    allowDisable = true;
    const second = await applyAnalystActionWithUndo(
      makeCtx({ panels: {}, panelSettings: { forecast: { name: 'Forecasts', enabled: false } } }),
      { type: 'enable_panel', panelId: 'forecast', openAfter: true },
      {
        ...entitled,
        setPanelEnabled: (panelId, enabled) => {
          if (enabled) panel.showCalls;
          return {
            ok: true,
            status: 'applied',
            panelId,
            requestedEnabled: enabled,
            effectiveEnabled: enabled,
            changed: true,
            message: enabled ? 'Enabled' : 'Disabled',
          };
        },
        waitForPanelLive: async () => {},
        onRevealPanel: () => ({
          peeked: false,
          restore: () => { revealRestores += 1; },
        }),
      },
    );
    assert.equal(second.ok, true);
    assert.equal(await second.undo!(), 'undone');
    assert.equal(revealRestores, 0, 'panel was not mounted in second ctx so no panel reveal occurred');

    const thirdCtx = makeCtx({ panels: {}, panelSettings: { forecast: { name: 'Forecasts', enabled: false } } });
    const third = await applyAnalystActionWithUndo(
      thirdCtx,
      { type: 'enable_panel', panelId: 'forecast', openAfter: true },
      {
        ...entitled,
        setPanelEnabled: (panelId, enabled) => {
          thirdCtx.panelSettings[panelId] = { name: 'Forecasts', enabled };
          if (enabled) thirdCtx.panels[panelId] = panel.panel as never;
          return {
            ok: true,
            status: 'applied',
            panelId,
            requestedEnabled: enabled,
            effectiveEnabled: enabled,
            changed: true,
            message: enabled ? 'Enabled' : 'Disabled',
          };
        },
        waitForPanelLive: async () => {},
        onRevealPanel: () => ({
          peeked: false,
          restore: () => { revealRestores += 1; },
        }),
      },
    );
    assert.equal(third.ok, true);
    assert.equal(await third.undo!(), 'undone');
    assert.equal(revealRestores, 1, 'successful Undo restores reveal placement once');
  });
});

describe('agent bus applier — actions the analyst server emits', () => {
  function only(query: string) {
    const actions = buildActionEvents(query);
    assert.equal(actions.length, 1, query);
    return actions[0]!;
  }

  it('turns a panel that is switched off into a panel_disabled denial the chat recovers from', () => {
    const ctx = makeCtx({
      panelSettings: { 'market-breadth': { name: 'Market Breadth', enabled: false } },
    });
    const result = applyAgentBusAction(ctx, only('Open Market Breadth'), entitled);

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'panel_disabled');
  });

  it('opens a catalog panel that is live and enabled', () => {
    const panel = makePanel();
    const ctx = makeCtx({
      panels: { 'market-breadth': panel.panel as never },
      panelSettings: { 'market-breadth': { name: 'Market Breadth', enabled: true } },
    });
    const result = applyAgentBusAction(ctx, only('Open Market Breadth'), entitled);

    assert.equal(result.ok, true);
    assert.equal(panel.showCalls, 1);
  });

  it('focuses the country a map command names', async () => {
    const ctx = makeCtx();
    const result = await applyAgentBusAction(ctx, only('Zoom the map to Ukraine'), {
      ...entitled,
      getCountryMapFocus: (iso2) => iso2 === 'UA'
        ? { iso2: 'UA', lat: 48.4, lon: 31.2, zoom: 5, bbox: [22.1, 44.4, 40.2, 52.4] }
        : null,
    });

    assert.equal(result.ok, true);
    assert.deepEqual(
      (ctx.map as { _calls: { setCenterCalls: Array<[number, number, number | undefined]> } })._calls.setCenterCalls,
      [[48.4, 31.2, 5]],
    );
  });

  it('switches the layer a layer command names', () => {
    const ctx = makeCtx();
    const result = applyAgentBusAction(ctx, only('Turn on the Conflict Zones layer'), entitled);

    assert.equal(result.ok, true);
    assert.equal(ctx.mapLayers.conflicts, true);
    assert.deepEqual(result.targets.map((target) => [target.target, target.status]), [['conflicts', 'applied']]);
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_MAP_LAYERS,
  MOBILE_DEFAULT_MAP_LAYERS,
  VARIANT_DEFAULTS,
  countAvailableHiddenPanels,
  getEffectivePanelConfig,
  getInitialPanelSettingsForVariant,
  getVariantPanelCategories,
} from '../src/config/panels.ts';
import {
  applyMissionPresetToState,
  resetMissionPresetState,
} from '../src/services/mission-presets.ts';

describe('first-visit full dashboard layout defaults (#11543)', () => {
  it('trims default-enabled full panels to a curated core set of 12-16 grid panels', () => {
    const initial = getInitialPanelSettingsForVariant('full');
    assert.equal(initial.map?.enabled, true, 'Global Map remains enabled');

    const enabledGridKeys = VARIANT_DEFAULTS.full.filter(
      (key) => key !== 'map' && initial[key]?.enabled,
    );

    assert.ok(
      enabledGridKeys.length >= 12 && enabledGridKeys.length <= 16,
      `expected 12-16 default-enabled grid panels, got ${enabledGridKeys.length}: ${enabledGridKeys.join(', ')}`,
    );

    // Core above-the-fold intents must lead the grid in order.
    assert.deepEqual(
      enabledGridKeys.slice(0, 4),
      ['politics', 'insights', 'cii', 'markets'],
      'World News, AI Insights, Country Instability, and Markets must occupy slots #1-#4',
    );

    // Live News is demoted below readable headlines and core market/energy panels.
    const liveNewsIdx = enabledGridKeys.indexOf('live-news');
    assert.ok(liveNewsIdx > -1, 'live-news remains available in the starter set');
    for (const coreKey of ['politics', 'insights', 'cii', 'markets', 'commodities', 'energy-complex']) {
      const idx = enabledGridKeys.indexOf(coreKey);
      assert.ok(idx !== -1, `${coreKey} must be enabled by default`);
      assert.ok(
        idx < liveNewsIdx,
        `${coreKey} (slot ${idx}) must appear before live-news (slot ${liveNewsIdx})`,
      );
    }

    // Opt-in specialist and webcam panels stay registered in FULL_PANELS but disabled by default.
    const optInPanels = [
      'live-webcams',
      'cascade',
      'military-correlation',
      'escalation-correlation',
      'economic-correlation',
      'disaster-correlation',
      'hormuz-tracker',
      'energy-crisis',
      'pipeline-status',
      'storage-facility-map',
      'fuel-shortages',
      'energy-disruptions',
      'world-clock',
      'national-debt',
      'cross-source-signals',
    ];
    for (const key of optInPanels) {
      assert.ok(VARIANT_DEFAULTS.full.includes(key), `${key} must stay in full catalog`);
      assert.equal(initial[key]?.enabled, false, `${key} should be opt-in by default`);
    }

    // Pro-locked teasers are selective instead of scattering 15 locked panels across the starter grid.
    const enabledLockedTeasers = enabledGridKeys.filter(
      (key) => getEffectivePanelConfig(key, 'full').premium === 'locked',
    );
    assert.ok(
      enabledLockedTeasers.length >= 1 && enabledLockedTeasers.length <= 3,
      `expected 1-3 selective Pro-locked teasers, got ${enabledLockedTeasers.length}: ${enabledLockedTeasers.join(', ')}`,
    );
  });

  it('de-clutters default full desktop and mobile map layers to 5 high-signal layers', () => {
    const expectedOn = ['conflicts', 'hotspots', 'natural', 'sanctions', 'weather'];
    const desktopOn = Object.entries(DEFAULT_MAP_LAYERS)
      .filter(([, enabled]) => enabled)
      .map(([key]) => key)
      .sort();
    const mobileOn = Object.entries(MOBILE_DEFAULT_MAP_LAYERS)
      .filter(([, enabled]) => enabled)
      .map(([key]) => key)
      .sort();

    assert.deepEqual(desktopOn, expectedOn);
    assert.deepEqual(mobileOn, expectedOn);

    for (const denseLayer of ['bases', 'nuclear', 'military', 'waterways', 'outages', 'economic', 'canadaAlerts'] as const) {
      assert.equal(DEFAULT_MAP_LAYERS[denseLayer], false, `desktop ${denseLayer} should be opt-in`);
      assert.equal(MOBILE_DEFAULT_MAP_LAYERS[denseLayer], false, `mobile ${denseLayer} should be opt-in`);
    }
  });

  it('preserves explicit mission presets and restores the curated defaults on reset', () => {
    const initial = getInitialPanelSettingsForVariant('full');
    const crisis = applyMissionPresetToState('crisis-desk', initial, DEFAULT_MAP_LAYERS, 'full');
    assert.equal(crisis.panelSettings['military-correlation']?.enabled, true);
    assert.equal(crisis.panelSettings.cascade?.enabled, true);
    assert.equal(crisis.mapLayers.bases, true);
    assert.equal(crisis.mapLayers.military, true);

    const newsroom = applyMissionPresetToState('osint-newsroom', initial, DEFAULT_MAP_LAYERS, 'full');
    assert.equal(newsroom.panelSettings['live-webcams']?.enabled, true);
    assert.equal(newsroom.panelSettings.africa?.enabled, true);

    const reset = resetMissionPresetState(crisis.panelSettings, DEFAULT_MAP_LAYERS, 'full');
    assert.equal(reset.panelSettings.politics?.enabled, true);
    assert.equal(reset.panelSettings['live-webcams']?.enabled, false);
    assert.equal(reset.panelSettings['military-correlation']?.enabled, false);
    assert.equal(reset.mapLayers.bases, false);
    assert.equal(reset.mapLayers.conflicts, true);
  });

  it('counts hidden catalog panels for the "+ Add panels (N more)" affordance', () => {
    const initial = getInitialPanelSettingsForVariant('full');
    const expectedHidden = VARIANT_DEFAULTS.full.filter(
      (key) => key !== 'map' && !initial[key]?.enabled,
    ).length;
    const hiddenCount = countAvailableHiddenPanels(initial, { isDesktopApp: false });
    assert.ok(hiddenCount >= 70, `expected 70+ opt-in panels available to add, got ${hiddenCount}`);
    assert.equal(hiddenCount, expectedHidden, 'count should match disabled full-variant catalog panels');

    // Cross-variant ALL_PANELS keys and disabled map/cw-* entries do not inflate the count.
    const withCrossVariantAndMapOff = {
      ...initial,
      map: { ...initial.map!, enabled: false },
      'live-webcams': { ...initial['live-webcams']!, enabled: true },
      'cw-custom': { name: 'Custom', enabled: false, priority: 3 },
      'tech-only-probe': { name: 'Other Variant', enabled: false, priority: 3 },
    };
    assert.equal(
      countAvailableHiddenPanels(withCrossVariantAndMapOff, { isDesktopApp: false }),
      hiddenCount - 1,
    );
    // Absent runtime-config is not fabricated even on desktop; disabled runtime-config counts only on desktop.
    assert.equal(
      countAvailableHiddenPanels(withCrossVariantAndMapOff, { isDesktopApp: true }),
      hiddenCount - 1,
    );
    assert.equal(
      countAvailableHiddenPanels(
        {
          ...withCrossVariantAndMapOff,
          'runtime-config': { name: 'Runtime Config', enabled: false, priority: 1 },
        },
        { isDesktopApp: false },
      ),
      hiddenCount - 1,
    );
    assert.equal(
      countAvailableHiddenPanels(
        {
          ...withCrossVariantAndMapOff,
          'runtime-config': { name: 'Runtime Config', enabled: false, priority: 1 },
        },
        { isDesktopApp: true },
      ),
      hiddenCount,
    );
    assert.equal(
      countAvailableHiddenPanels(
        {
          ...withCrossVariantAndMapOff,
          'runtime-config': { name: 'Runtime Config', enabled: true, priority: 1 },
        },
        { isDesktopApp: true },
      ),
      hiddenCount - 1,
    );
  });

  it('exposes opt-in categories in Settings when includeDisabled is true while keeping MobilePanelNav filtered to enabled panels', () => {
    const initial = getInitialPanelSettingsForVariant('full');
    const mobileCategories = getVariantPanelCategories(initial, 'full').map((c) => c.key);
    assert.ok(!mobileCategories.includes('correlation'), 'MobilePanelNav hides categories with zero enabled panels');

    const settingsCategories = getVariantPanelCategories(initial, 'full', { includeDisabled: true }).map((c) => c.key);
    for (const cat of ['core', 'intelligence', 'correlation', 'regionalNews', 'marketsFinance', 'topical', 'dataTracking']) {
      assert.ok(settingsCategories.includes(cat), `Settings must still surface ${cat} so opt-in panels can be browsed`);
    }
  });
});

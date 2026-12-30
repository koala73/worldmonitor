import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  AGENT_BUS_ACTION_TYPES,
  ANALYST_ACTION_EXECUTION_TIER,
  getAnalystActionExecutionTier,
  parseAgentBusAction,
} from '../shared/agent-bus-actions.ts';
import {
  DASHBOARD_BILLING_INTENTS,
  DASHBOARD_MAP_MAX_LATITUDE,
  DASHBOARD_MAP_MODES,
  DASHBOARD_SETTINGS_SECTIONS,
  DASHBOARD_TIME_RANGES,
  DASHBOARD_LAYER_ACTION_TARGET_ID_PATTERN,
  MAX_LAYER_ACTION_TARGET_ID_LENGTH,
  MAX_LAYER_ACTION_TARGETS,
} from '../shared/agent-bus-contract.ts';
import { SETTINGS_SECTION_IDS } from '../src/config/settings-sections.ts';

describe('agent bus action schema', () => {
  it('parses v1 dashboard control actions', () => {
    assert.deepEqual([...AGENT_BUS_ACTION_TYPES], [
      'suggest-widget',
      'open_panel',
      'enable_panel',
      'set_view',
      'set_layers',
      'set_time_range',
      'focus_country',
      'set_map_mode',
      'open_settings',
      'open_billing',
      'open_investigation',
      'pin_investigation',
    ]);

    const openPanel = parseAgentBusAction({
      type: 'open_panel',
      label: 'Open Strategic Risk',
      panelId: 'strategic-risk',
    });
    assert.equal(openPanel.ok, true);
    if (openPanel.ok) {
      assert.equal(openPanel.action.type, 'open_panel');
      assert.equal(openPanel.action.panelId, 'strategic-risk');
    }

    const setView = parseAgentBusAction({
      type: 'set_view',
      view: 'mena',
      zoom: 3,
    });
    assert.equal(setView.ok, true);

    const setLayers = parseAgentBusAction({
      type: 'set_layers',
      layers: { conflicts: true, weather: false },
    });
    assert.equal(setLayers.ok, true);
  });

  it('keeps legacy suggest-widget compatible', () => {
    const parsed = parseAgentBusAction({
      type: 'suggest-widget',
      prefill: 'chart oil prices',
    });
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.action.type, 'suggest-widget');
      assert.equal(parsed.action.label, 'Create chart widget');
      assert.equal(parsed.action.prefill, 'chart oil prices');
    }
  });

  it('rejects malformed, unknown, or overbroad actions', () => {
    const unknown = parseAgentBusAction({ type: 'delete_everything' });
    assert.equal(unknown.ok, false);

    const extraField = parseAgentBusAction({
      type: 'open_panel',
      panelId: 'forecast',
      persist: true,
    });
    assert.equal(extraField.ok, false);

    const badPanelId = parseAgentBusAction({
      type: 'open_panel',
      panelId: '../forecast',
    });
    assert.equal(badPanelId.ok, false);

    for (const panelId of ['regionalStartups', 'gccNews']) {
      const mixedCase = parseAgentBusAction({ type: 'open_panel', panelId });
      assert.equal(mixedCase.ok, true, panelId);
    }
  });

  it('bounds map view targets', () => {
    assert.equal(parseAgentBusAction({ type: 'set_view', view: 'eu', zoom: 4 }).ok, true);
    assert.equal(parseAgentBusAction({ type: 'set_view', lat: 34.5, lon: 39.0, zoom: 5 }).ok, true);
    assert.equal(parseAgentBusAction({
      type: 'set_view',
      view: 'eu',
      lat: 34.5,
      lon: 39.0,
    }).ok, false);
    assert.equal(parseAgentBusAction({ type: 'set_view', view: 'eu', lat: 34.5 }).ok, false);
    assert.equal(parseAgentBusAction({ type: 'set_view', lat: 34.5 }).ok, false);
    assert.equal(parseAgentBusAction({ type: 'set_view', view: 'moon' }).ok, false);
    assert.equal(parseAgentBusAction({
      type: 'set_view',
      lat: DASHBOARD_MAP_MAX_LATITUDE,
      lon: 0,
    }).ok, true);
    assert.equal(parseAgentBusAction({
      type: 'set_view',
      lat: -DASHBOARD_MAP_MAX_LATITUDE,
      lon: 0,
    }).ok, true);
    assert.equal(parseAgentBusAction({ type: 'set_view', lat: 89, lon: 0 }).ok, false);
    assert.equal(parseAgentBusAction({ type: 'set_view', lat: 120, lon: 39.0 }).ok, false);
    assert.equal(parseAgentBusAction({ type: 'set_view', lat: 34.5, lon: 39.0, zoom: 99 }).ok, false);
  });

  it('requires explicit layer changes', () => {
    assert.equal(parseAgentBusAction({ type: 'set_layers', layers: { conflicts: true } }).ok, true);
    assert.equal(parseAgentBusAction({ type: 'set_layers', layers: {} }).ok, false);
    assert.equal(parseAgentBusAction({ type: 'set_layers', layers: { conflicts: 'true' } }).ok, false);

    const maximumLayers = Object.fromEntries(
      Array.from({ length: MAX_LAYER_ACTION_TARGETS }, (_, index) => [`layer-${index}`, true]),
    );
    assert.equal(parseAgentBusAction({ type: 'set_layers', layers: maximumLayers }).ok, true);
    assert.match('conflicts', new RegExp(DASHBOARD_LAYER_ACTION_TARGET_ID_PATTERN));
    assert.equal(parseAgentBusAction({
      type: 'set_layers',
      layers: { ...maximumLayers, overflow: false },
    }).ok, false);
    assert.equal(parseAgentBusAction({
      type: 'set_layers',
      layers: { ['x'.repeat(MAX_LAYER_ACTION_TARGET_ID_LENGTH + 1)]: true },
    }).ok, false);
    for (const unsafeLayerId of [
      `conflicts\u0000suffix`,
      'conflicts"suffix',
      'conflicts\\suffix',
      'conflícts',
      ' conflicts',
      'conflicts ',
      'conflicts\n',
      'conflicts\u2028',
    ]) {
      assert.equal(parseAgentBusAction({
        type: 'set_layers',
        layers: { [unsafeLayerId]: true },
      }).ok, false,       JSON.stringify(unsafeLayerId));
    }
  });

  it('accepts every dashboard time range and map mode and rejects unknown values', () => {
    for (const timeRange of DASHBOARD_TIME_RANGES) {
      assert.equal(parseAgentBusAction({ type: 'set_time_range', timeRange }).ok, true, timeRange);
    }
    assert.equal(parseAgentBusAction({ type: 'set_time_range', timeRange: '12h' }).ok, false);
    assert.equal(parseAgentBusAction({ type: 'set_time_range', timeRange: 'all', extra: true }).ok, false);

    for (const mode of DASHBOARD_MAP_MODES) {
      assert.equal(parseAgentBusAction({ type: 'set_map_mode', mode }).ok, true, mode);
    }
    assert.equal(parseAgentBusAction({ type: 'set_map_mode', mode: 'globe' }).ok, false);
    assert.equal(parseAgentBusAction({ type: 'set_map_mode', mode: 'flat' }).ok, false);

    assert.equal(parseAgentBusAction({ type: 'focus_country', iso2: 'DE' }).ok, true);
    assert.equal(parseAgentBusAction({ type: 'focus_country', iso2: 'de' }).ok, false);
    assert.equal(parseAgentBusAction({ type: 'focus_country', iso2: 'USA' }).ok, false);
    assert.equal(parseAgentBusAction({ type: 'focus_country', iso2: 'XX' }).ok, true);
  });

  it('validates enable_panel, open_settings, and open_billing against canonical contracts', () => {
    assert.deepEqual(
      [...DASHBOARD_SETTINGS_SECTIONS],
      [...SETTINGS_SECTION_IDS],
      'agent-bus settings sections must stay in parity with SETTINGS_SECTION_IDS',
    );

    const enablePanel = parseAgentBusAction({ type: 'enable_panel', panelId: 'forecast' });
    assert.equal(enablePanel.ok, true);
    if (enablePanel.ok && enablePanel.action.type === 'enable_panel') {
      assert.equal(enablePanel.action.openAfter, true);
    }
    assert.equal(parseAgentBusAction({ type: 'enable_panel', panelId: '../forecast' }).ok, false);

    assert.equal(parseAgentBusAction({ type: 'open_settings' }).ok, true);
    for (const section of DASHBOARD_SETTINGS_SECTIONS) {
      assert.equal(parseAgentBusAction({ type: 'open_settings', section }).ok, true, section);
    }
    assert.equal(parseAgentBusAction({ type: 'open_settings', section: 'nonexistent' }).ok, false);

    assert.equal(parseAgentBusAction({ type: 'open_billing' }).ok, true);
    for (const intent of DASHBOARD_BILLING_INTENTS) {
      assert.equal(parseAgentBusAction({ type: 'open_billing', intent }).ok, true, intent);
    }
    assert.equal(parseAgentBusAction({ type: 'open_billing', intent: 'charge_card' }).ok, false);
  });

  it('classifies every action type into an explicit execution trust tier', () => {
    assert.deepEqual(
      Object.keys(ANALYST_ACTION_EXECUTION_TIER).sort(),
      [...AGENT_BUS_ACTION_TYPES].sort(),
    );

    // Ephemeral non-modal view-state actions auto-execute with inline Undo.
    for (const type of ['open_panel', 'set_view', 'focus_country', 'set_time_range', 'open_investigation'] as const) {
      assert.equal(ANALYST_ACTION_EXECUTION_TIER[type], 'auto_undo', type);
    }

    // Persistent workspace mutations always require 1-click confirmation.
    for (const type of ['enable_panel', 'set_layers', 'set_map_mode', 'pin_investigation'] as const) {
      assert.equal(ANALYST_ACTION_EXECUTION_TIER[type], 'confirm', type);
    }

    // Modal product flows (Settings, Account/billing, widget creator) are always user-click handoffs.
    for (const type of ['open_settings', 'open_billing', 'suggest-widget'] as const) {
      assert.equal(ANALYST_ACTION_EXECUTION_TIER[type], 'handoff', type);
    }

    const parsed = parseAgentBusAction({ type: 'enable_panel', panelId: 'forecast' });
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(getAnalystActionExecutionTier(parsed.action), 'confirm');
    }
  });
});

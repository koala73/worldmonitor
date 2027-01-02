import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  countActiveAnalystSources,
  getAnalystBriefPresets,
  getAnalystStripSummary,
} from '../src/components/analyst-hud-presets.ts';

describe('WM Analyst HUD presets & source count (#11508)', () => {
  it('returns three domain-native brief presets for every dashboard variant without competitor copy', () => {
    for (const variant of ['full', 'finance', 'energy', 'commodity', 'tech', 'happy', 'unknown']) {
      const presets = getAnalystBriefPresets(variant);
      assert.equal(presets.length, 3, `${variant} should expose 3 quick-brief chips`);
      for (const preset of presets) {
        assert.ok(preset.label.length > 0 && preset.label.length <= 16, `${variant}:${preset.label}`);
        assert.ok(preset.query.length > 10, `${variant}:${preset.label} query`);
        assert.doesNotMatch(preset.label, /ask (the )?(ai|analyst)/i);
      }
      const summary = getAnalystStripSummary(variant);
      assert.ok(summary.length > 10, `${variant} strip summary`);
      assert.doesNotMatch(summary, /ask (the )?(ai|analyst)/i);
    }
  });

  it('counts enabled intelligence panels while excluding map and chat-analyst', () => {
    assert.equal(
      countActiveAnalystSources({
        map: { enabled: true },
        'chat-analyst': { enabled: true },
        markets: { enabled: true },
        'live-news': { enabled: true },
        cii: { enabled: false },
      }),
      2,
    );
    assert.equal(countActiveAnalystSources({ map: { enabled: true }, 'chat-analyst': { enabled: true } }), 1);
  });
});

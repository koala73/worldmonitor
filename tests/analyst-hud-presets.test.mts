import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import {
  countActiveAnalystSources,
  getAnalystBriefPresets,
  getAnalystStripSummary,
} from '../src/components/analyst-hud-presets.ts';

const css = readFileSync(new URL('../src/styles/main.css', import.meta.url), 'utf8');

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

  it('keeps mobile strip in-flow, hides floating HUD on phones, and clears fullscreen video/map', () => {
    assert.doesNotMatch(css, /\.analyst-hud-dock\s*\{[^}]*position:\s*fixed/, 'the dock sits in the footer, not over the panels');
    assert.match(css, /\.analyst-floating-window\s*\{[^}]*z-index:\s*560/);
    assert.match(css, /body\.live-news-fullscreen-active\s+\.analyst-hud-dock/);
    assert.match(css, /body\.live-news-fullscreen-active\s+\.analyst-mobile-strip/);
    assert.match(css, /@media \(max-width: 768px\)\s*\{[\s\S]*\.analyst-hud-dock\s*\{\s*display:\s*none !important;\s*\}/);
    assert.match(css, /@media \(max-width: 768px\)\s*\{[\s\S]*\.analyst-mobile-strip\s*\{\s*display:\s*flex;\s*\}/);
    assert.match(css, /@media \(max-width: 768px\)\s*\{[\s\S]*\.analyst-floating-window\s*\{[^}]*z-index:\s*10004/);
  });
});

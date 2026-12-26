// An infinite animation with smooth easing makes the compositor draw every
// display frame for as long as its element is on screen, and one is enough to
// keep that cost. Always-on decorative pulses therefore ease with
// --wm-ambient-pulse-easing (a few steps per keyframe interval). Every other
// infinite animation must be listed below with the reason it stays smooth.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const stylesDir = resolve(root, 'src/styles');
const TOKEN = 'var(--wm-ambient-pulse-easing)';

const AMBIENT = [
  '.status-dot',
  '[data-variant="happy"] .status-dot',
  '.alert-tag',
  '.phase-badge.breaking',
  '.velocity-badge.spike',
  '.deviation-indicator.spike',
  '.panel-data-badge.live::before',
  '.panel-live-count::before',
  '.panel-new-badge.pulse',
  '.panel-new-badge.pulse::after',
  '.live-media-shell-dot::before',
  '.webcam-live-dot',
  '.live-indicator',
  '.intel-findings-badge.status-high::before',
  '.findings-badge.critical',
  '.finding-confidence.critical',
  '.globe-beta-badge',
];

// Matched against the selector. Spinners and loading indicators: smooth motion
// is the message. Map markers: time-boxed by #4669 (marker-pulse-settle).
const SMOOTH = [
  [/spinner|spin\b|loading|skeleton|shimmer|radar|streaming|connecting|aria-busy|posture-|tech-indicator|tech-globe|insights-/, 'loading or acquiring-data state'],
  [/marker|cable|hotspot|asset-highlight|breaking-tag|dark-vessel/, 'map marker, settled or hover-bounded'],
  [/oref-pulse/, 'siren alert'],
  [/ticker|tv-mode/, 'continuous scroll or drift, stepping would be visible'],
  [/panel-severity-dot\.severity-|\.live-dot$/, 'dead rule: no code sets this class'],
];

function infiniteRules() {
  const rules = [];
  for (const file of readdirSync(stylesDir).filter((name) => name.endsWith('.css'))) {
    const css = readFileSync(resolve(stylesDir, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      for (const [, value] of body.matchAll(/(?:^|;)\s*animation(?:-iteration-count)?\s*:\s*([^;]*infinite[^;]*)/g)) {
        rules.push({ file, selector: selector.trim().replace(/\s+/g, ' '), value: value.trim() });
      }
    }
  }
  return rules;
}

describe('ambient pulses are stepped', () => {
  const rules = infiniteRules();

  it('steps the shared easing', () => {
    const main = readFileSync(resolve(stylesDir, 'main.css'), 'utf8');
    assert.match(main, /--wm-ambient-pulse-easing:\s*steps\(\d+, end\);/);
  });

  it('eases every ambient pulse with the shared token', () => {
    for (const selector of AMBIENT) {
      const matching = rules.filter((rule) => rule.selector === selector);
      assert.ok(matching.length > 0, `${selector} no longer declares an infinite animation`);
      for (const rule of matching) assert.ok(rule.value.includes(TOKEN), `${selector}: ${rule.value}`);
    }
  });

  it('classifies every other infinite animation', () => {
    const unclassified = rules
      .filter((rule) => !AMBIENT.includes(rule.selector) && !SMOOTH.some(([pattern]) => pattern.test(rule.selector)))
      .map((rule) => `${rule.file}: ${rule.selector} { animation: ${rule.value} }`);
    assert.deepEqual(unclassified, []);
  });

  it('steps the inline cross-source dot', () => {
    const panel = readFileSync(resolve(root, 'src/components/CrossSourceSignalsPanel.ts'), 'utf8');
    assert.ok(panel.includes(`animation:cross-source-pulse-dot 2s ${TOKEN} infinite`));
  });
});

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

// Exact selectors. Spinners and loading indicators: smooth motion is the
// message. Map markers: time-boxed by #4669 (marker-pulse-settle).
const SMOOTH = new Map(Object.entries({
  'loading, spinner or acquiring-data state': [
    '.cdp-loading-line',
    '[data-variant="happy"] .panel-radar-sweep',
    '[data-variant="happy"] .panel-radar-dot',
    '[data-variant="happy"] .posture-radar-sweep',
    '.panel-summarize-spinner',
    '.live-channel-btn.loading::after',
    '.story-spinner',
    '.map-locate-btn[aria-busy=\'true\'] svg',
    '.layer-toggles:not(.deckgl-layer-toggles) .layer-toggle.loading',
    '.loading::after',
    '.panel-radar-sweep',
    '.tech-globe-ring::before',
    '.tech-indicator-item',
    '.tech-indicator-item::before',
    '.tech-indicator-status',
    '.deckgl-layer-toggles .layer-toggle.loading .toggle-label',
    '.ml-loading-inline',
    '.insights-spinner',
    '.insights-status-text',
    '.insights-progress-message',
    '.posture-radar-sweep',
    '.posture-stage.active .posture-stage-dot',
    '.posture-no-data-icon.pulse',
    '.posture-source-icon.connecting',
    '.widget-chat-skeleton-line, .widget-chat-skeleton-card',
    '.auth-signin-btn[aria-busy=\'true\']',
    '.chat-streaming-dot',
    '.wm-follow-btn-spinner',
    '.oiv-skeleton',
    '.ow-tile[data-state="loading"]',
    '.deduction-loading-dots span',
    '.defense-patents-loading .loading-spinner',
  ],
  'map marker, settled or hover-bounded': [
    '.hotspot-marker.high',
    '.hotspot-breaking',
    '.cable-path:hover',
    '.cable-path.cable-health-fault',
    '.asset-highlight',
    '.pipeline-path.asset-highlight',
    '.cable-path.asset-highlight',
    '.cable-advisory-marker.fault',
    '.protest-marker.high',
    '.outage-marker.total',
    '.iran-event-marker',
    '.earthquake-marker',
    '.nuclear-marker.active',
    '.nuclear-marker.contested',
    '.breaking-tag',
    '.weather-marker.extreme .weather-icon',
    '.flight-delay-marker.major',
    '.flight-delay-marker.severe',
    '.military-vessel-marker.dark-vessel',
    '.military-vessel-marker.interesting',
    '.dark-vessel-indicator',
    '.tech-event-marker.upcoming-soon::after',
  ],
  'siren alert': [
    '.oref-pulse',
    '.oref-pulse::after',
  ],
  'continuous scroll or drift': [
    '[data-variant="happy"] .breakthroughs-ticker-track',
    '[data-tv-mode]::before',
    '[data-tv-mode]::after',
  ],
  'dead rule: no code sets this class': [
    '.panel-severity-dot.severity-critical',
    '.panel-severity-dot.severity-high',
    '.panel-severity-dot.severity-medium',
    '.panel-severity-dot.severity-low',
    '.live-dot',
  ],
}).flatMap(([reason, selectors]) => selectors.map((selector) => [selector, reason])));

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
      .filter((rule) => !AMBIENT.includes(rule.selector) && !SMOOTH.has(rule.selector))
      .map((rule) => `${rule.file}: ${rule.selector} { animation: ${rule.value} }`);
    assert.deepEqual(unclassified, []);
  });

  it('steps the inline cross-source dot', () => {
    const panel = readFileSync(resolve(root, 'src/components/CrossSourceSignalsPanel.ts'), 'utf8');
    assert.ok(panel.includes(`animation:cross-source-pulse-dot 2s ${TOKEN} infinite`));
  });
});

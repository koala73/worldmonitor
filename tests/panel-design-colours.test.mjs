/**
 * Panel colours are theme tokens (panel design language, batch 3).
 *
 * These panels painted with a flat-UI palette (#e74c3c, #2ecc71, #e67e22 …)
 * written into TypeScript, so they looked the same in light and dark. Every
 * colour in them is now a token, or a `color-mix()` of a token at one of the
 * three tint strengths:
 *
 * 1. No hex, rgb(), rgba(), hsl() literal, except the listed exceptions.
 * 2. Every `var(--x)` names a custom property a stylesheet defines, or one the
 *    file sets itself, or carries a fallback; a typo would render as nothing.
 * 3. SVG colours go in `style="fill:…"`, not a presentation attribute: an
 *    attribute value is a CSS value with the lowest precedence, and keeping
 *    every colour in `style` gives one place to read and override it.
 * 4. No hex-alpha suffix on an interpolated colour (`${color}22`): the colour
 *    is a `var()` now, and the suffix would make it invalid.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const ROOT = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, ROOT), 'utf8');

const FILES = [
  'src/components/AAIISentimentPanel.ts',
  'src/components/ChokepointStripPanel.ts',
  'src/components/CotPositioningPanel.ts',
  'src/components/CrossSourceSignalsPanel.ts',
  'src/components/DiseaseOutbreaksPanel.ts',
  'src/components/EarningsCalendarPanel.ts',
  'src/components/EconomicCalendarPanel.ts',
  'src/components/EconomicPanel.ts',
  'src/components/EnergyDisruptionsPanel.ts',
  'src/components/EnergyRiskOverviewPanel.ts',
  'src/components/FSIPanel.ts',
  'src/components/FearGreedPanel.ts',
  'src/components/ForecastPanel.ts',
  'src/components/FuelShortagePanel.ts',
  'src/components/GoldIntelligencePanel.ts',
  'src/components/HormuzPanel.ts',
  'src/components/InternetDisruptionsPanel.ts',
  'src/components/MaterialEventsPanel.ts',
  'src/components/PipelineStatusPanel.ts',
  'src/components/PositioningPanel.ts',
  'src/components/SocialVelocityPanel.ts',
  'src/components/StorageFacilityMapPanel.ts',
  'src/components/SupplyChainPanel.ts',
  'src/components/WsbTickerScannerPanel.ts',
  'src/components/YieldCurvePanel.ts',
  'src/embed/panels/fear-greed.ts',
  'src/services/supply-chain/chokepoint-status-color.ts',
];

/** Literals kept on purpose: no token carries these hues, or the text sits on a solid fill. */
const ALLOWED = {
  'src/components/ForecastPanel.ts': { '#bc8cff': 'political and cyber category colour; no purple token' },
  'src/components/EconomicPanel.ts': { '#8e44ad': 'top step of the stress scale; no purple token' },
  'src/components/YieldCurvePanel.ts': { '#9b59b6': 'EURIBOR 6M chart series' },
  'src/components/HormuzPanel.ts': { '#1abc9c': 'chart series', '#9b59b6': 'chart series' },
  'src/components/InternetDisruptionsPanel.ts': { '#b400ff': 'DDoS protocol bar series' },
  'src/components/SupplyChainPanel.ts': { '#fff': 'text on the --red-strong projected-score fill' },
  'src/components/CrossSourceSignalsPanel.ts': { '#fff': 'text on the --red-strong CRITICAL fill' },
  'src/components/ChokepointStripPanel.ts': { '#fff': 'text on the --red-strong warning count' },
};

/** Drop comments and HTML entities (`&#9888;`), which look like hex. */
function code(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1')
    .replace(/&#x?[0-9a-fA-F]+;/g, '');
}

function literals(source) {
  return [...code(source).matchAll(/#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b|\b(?:rgba?|hsla?)\([^)]*\)/g)]
    .map((m) => m[0]);
}

function definedProperties() {
  const names = new Set();
  const dir = new URL('src/styles/', ROOT);
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.css'))) {
    for (const m of readFileSync(new URL(file, dir), 'utf8').matchAll(/(--[\w-]+)\s*:/g)) names.add(m[1]);
  }
  return names;
}

describe('panel colours are theme tokens', () => {
  it('has no colour literal outside the listed exceptions', () => {
    const found = [];
    for (const file of FILES) {
      const allowed = ALLOWED[file] ?? {};
      for (const lit of literals(read(file))) {
        if (!(lit.toLowerCase() in allowed)) found.push(`${file}: ${lit}`);
      }
    }
    assert.deepEqual(found, []);
  });

  it('lists only exceptions that are still in use', () => {
    const stale = [];
    for (const [file, allowed] of Object.entries(ALLOWED)) {
      const used = new Set(literals(read(file)).map((l) => l.toLowerCase()));
      for (const lit of Object.keys(allowed)) if (!used.has(lit)) stale.push(`${file}: ${lit}`);
    }
    assert.deepEqual(stale, []);
  });

  it('names only custom properties that exist', () => {
    const defined = definedProperties();
    const missing = [];
    for (const file of FILES) {
      const source = code(read(file));
      // Properties the file sets itself, inline or in its injected styles.
      const own = new Set([...source.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));
      // A template like var(--semantic-${tone}) resolves at runtime; check its fixed prefix exists.
      for (const m of source.matchAll(/var\((--[\w-]+)(\$\{)?([^)]*)\)?/g)) {
        const [, name, templated, rest] = m;
        if (templated) {
          if (![...defined].some((d) => d.startsWith(name))) missing.push(`${file}: ${name}\${…}`);
          continue;
        }
        if (defined.has(name) || own.has(name) || rest.trimStart().startsWith(',')) continue;
        missing.push(`${file}: ${name}`);
      }
    }
    assert.deepEqual(missing, []);
  });

  it('keeps var() and color-mix() out of SVG presentation attributes', () => {
    const found = [];
    for (const file of FILES) {
      for (const m of code(read(file)).matchAll(/\b(?:fill|stroke|stop-color)="[^"]*(?:var\(|color-mix\(|\$\{)[^"]*"/g)) {
        found.push(`${file}: ${m[0]}`);
      }
    }
    assert.deepEqual(found, []);
  });

  it('puts no hex-alpha suffix on an interpolated colour', () => {
    const found = [];
    for (const file of FILES) {
      for (const m of code(read(file)).matchAll(/\$\{[^}]+\}[0-9a-fA-F]{2}(?=['"`;\s)])/g)) found.push(`${file}: ${m[0]}`);
    }
    assert.deepEqual(found, []);
  });
});

/**
 * War Room state labels stay readable in the dark theme (panel design language, batch 17).
 *
 * A state label draws a semantic colour on a `--tint` fill of the same colour. In the dark
 * theme the `--*-text` tokens are unset, so the text falls back to the base colour. That
 * base must still reach WCAG AA (4.5:1) on the tinted fill over the lightest dark card.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const MAIN = read('src/styles/main.css');
const WAR_ROOM = read('src/styles/investigation-war-room.css');

/** Dark tokens: every bare :root block of main.css (the light theme is [data-theme="light"]). */
const DARK = Object.fromEntries([...MAIN.matchAll(/(?:^|\n):root\s*\{([^}]*)\}/g)]
  .flatMap((b) => [...b[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()])));

const hex = (h) => { const s = h.length === 4 ? [...h.slice(1)].map((c) => c + c).join('') : h.slice(1); return [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16)); };
const lin = (c) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const lum = (rgb) => { const [r, g, b] = rgb.map(lin); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const contrast = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
const mix = (a, b, p) => a.map((v, i) => v * p + b[i] * (1 - p));

/** Resolves `var(--a, var(--b))` against the dark tokens, taking the first defined one. */
function resolve(value) {
  for (const [, name] of value.matchAll(/var\((--[\w-]+)/g)) if (DARK[name]?.startsWith('#')) return DARK[name];
  return null;
}

/** Each War Room rule that sets a text colour on a tinted fill. */
function tintedLabels(css) {
  const out = [];
  for (const m of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const color = /(?:^|;)\s*color:\s*([^;]+)/.exec(m[2])?.[1];
    const fill = /background:\s*color-mix\(in srgb, var\((--[\w-]+)\) var\(--tint\), transparent\)/.exec(m[2])?.[1];
    if (color && fill) out.push({ selector: m[1].trim().replace(/\s+/g, ' '), text: resolve(color), fill: DARK[fill] });
  }
  return out;
}

describe('War Room state labels in the dark theme', () => {
  it('finds the tinted labels', () => {
    assert.ok(tintedLabels(WAR_ROOM).length >= 6);
  });

  it('reach 4.5:1 on their tint over the lightest dark card', () => {
    const tint = parseFloat(DARK['--tint']) / 100;
    const card = hex(DARK['--surface']);
    const low = tintedLabels(WAR_ROOM)
      .map(({ selector, text, fill }) => [selector, Math.round(contrast(hex(text), mix(hex(fill), card, tint)) * 100) / 100])
      .filter(([, ratio]) => ratio < 4.5);
    assert.deepEqual(low, [], 'use a semantic colour whose base reaches AA on its own tint');
  });
});

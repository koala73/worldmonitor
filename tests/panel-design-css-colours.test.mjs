/**
 * Panel stylesheet colours are theme tokens (panel design language, batch 11).
 *
 * A colour written as a literal looks the same in light and dark. Internet
 * Disruptions drew its rows in white-alpha text, so the light theme showed
 * empty rows. Inside a panel, every colour is a token, or a `color-mix()` of
 * one at `--tint-weak`, `--tint` or `--tint-line`.
 *
 * A literal counts when it renders: a `var(--x, #fallback)` fallback counts
 * when no stylesheet defines `--x`, or when a theme resets `--x` to `initial`
 * (the dark `--*-text` tokens), since then the fallback is what shows.
 * Token blocks (`:root`, a bare `[data-theme]`) and custom-property
 * definitions are where tokens are made, so they are skipped; a
 * theme-qualified component rule such as `[data-theme="light"] .id-row` counts.
 *
 * 1. The panel class families below render no literal colour, outside the
 *    listed exceptions.
 * 2. Per stylesheet, the count of rendered literals may only go down.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const ROOT = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, ROOT), 'utf8');
const STYLES = readdirSync(new URL('src/styles/', ROOT)).filter((f) => f.endsWith('.css')).map((f) => `src/styles/${f}`);
const SOURCES = Object.fromEntries(STYLES.map((path) => [path, read(path)]));

const DEFINED = new Set(Object.values(SOURCES).flatMap((s) => [...s.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1])));
/** Properties some theme resets to `initial` (the dark `--*-text` tokens); there the fallback renders. */
const RESET = new Set(Object.values(SOURCES).flatMap((s) => [...s.matchAll(/(--[\w-]+)\s*:\s*initial\s*[;}]/g)].map((m) => m[1])));
const LITERAL = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})\b|\b(?:rgba?|hsla?)\([^)]*\)/g;
/** A token block: a theme root with no class in it. Theme-qualified component rules still count. */
const isTokenBlock = (selector) => /:root|\[data-theme|prefers-color-scheme|^html\b/.test(selector) && !/\.[\w-]/.test(selector);

/** The literals a declaration renders: a fallback renders when its property is undefined or reset to `initial`. */
function renderedLiterals(decl, defined = DEFINED, reset = RESET) {
  let d = decl;
  for (let i = 0; i < 4; i++) {
    d = d.replace(/var\((--[\w-]+)\s*,\s*((?:[^()]|\([^()]*\))*)\)/g, (_, name, fallback) => (defined.has(name) && !reset.has(name) ? `var(${name})` : fallback));
  }
  return d.match(LITERAL) ?? [];
}

/** Each rule outside token blocks as { selector, literals }, comments dropped. */
function ruleLiterals(source, defined = DEFINED, reset = RESET) {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, '');
  const out = [];
  for (const m of text.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
    const selector = m[1].replace(/\s+/g, ' ').trim();
    if (isTokenBlock(selector)) continue;
    const literals = m[2].split(';').filter((d) => !/^\s*--/.test(d)).flatMap((d) => renderedLiterals(d, defined, reset));
    if (literals.length) out.push({ selector, literals });
  }
  return out;
}

/** Class families that only style panel content. */
const FAMILIES = [
  'related-asset', 'news-market-correlation', 'prediction-', 'conviction-', 'radiation-', 'sanctions-pill',
  'economic-warning', 'trade-badge', 'trade-status', 'trade-restriction', 'trade-tariff', 'sc-', 'item-new-highlight',
  'id-row', 'insight-badge', 'insight-sentiment-dot', 'posture-', 'signal-chip', 'badge-bullish', 'badge-bearish',
  'health-label', 'telegram-intel-item', 'x-intel-item', 'cp-', 'gb-', 'bm-', 'fao-', 'chat-analyst-options',
  'chat-msg-body', 'chat-quick-btn', 'chat-source-chip', 'ecp-', 'hub-top-story', 'climate-news-card',
  'latest-brief-share', 'fx-',
];

/** Literals kept on purpose, by selector. */
const ALLOWED = {
  '.news-market-correlation__dot--news': 'legend swatch: the same colour as the chart series it names',
  '.news-market-correlation__dot--market': 'legend swatch: the same colour as the chart series it names',
};

const inFamily = (selector) => FAMILIES.some((f) => new RegExp(`\\.${f.replace(/[-]/g, '\\-')}`).test(selector));

/** Rendered literals per stylesheet. Lower a count when you replace one with a token. */
const PER_FILE = {
  'src/styles/aircraft-emergencies.css': 6,
  'src/styles/country-deep-dive.css': 76,
  'src/styles/embed.css': 3,
  'src/styles/happy-theme.css': 38,
  'src/styles/investigation-war-room.css': 38,
  'src/styles/main.css': 555,
  'src/styles/map-context-menu.css': 1,
  'src/styles/orbital-image-viewer.css': 1,
  'src/styles/orbital-watch.css': 2,
  'src/styles/panels.css': 19,
  'src/styles/route-explorer.css': 58,
  'src/styles/settings-window.css': 37,
};

describe('panel stylesheet colours', () => {
  it('reads rendered literals and resolves fallbacks of defined properties', () => {
    const defined = new Set(['--green']);
    assert.deepEqual(renderedLiterals('color: var(--green, #4ade80)', defined), []);
    assert.deepEqual(renderedLiterals('color: var(--orange, #ffab40)', defined), ['#ffab40']);
    // A token some theme resets to `initial` renders its fallback there.
    assert.deepEqual(renderedLiterals('color: var(--red-text, #fff)', new Set(['--green', '--red-text']), new Set(['--red-text'])), ['#fff']);
    assert.deepEqual(renderedLiterals('color: var(--red-text, var(--green, #4ade80))', new Set(['--green', '--red-text']), new Set(['--red-text'])), []);
    assert.deepEqual(renderedLiterals('background: color-mix(in srgb, var(--green) 12%, transparent)', defined), []);
    assert.deepEqual(renderedLiterals('border: 1px solid rgba(0, 255, 170, 0.2)', defined), ['rgba(0, 255, 170, 0.2)']);
    assert.deepEqual(ruleLiterals(':root { --x: #fff; }\n[data-theme="light"] { --z: #333; }\n[data-theme="light"] .a { color: #000; }\n.b { --y: #111; color: #222; }', defined), [
      { selector: '[data-theme="light"] .a', literals: ['#000'] },
      { selector: '.b', literals: ['#222'] },
    ]);
  });

  it('renders no literal colour in panel class families', () => {
    const offenders = [];
    for (const [path, source] of Object.entries(SOURCES)) {
      for (const { selector, literals } of ruleLiterals(source)) {
        if (!inFamily(selector) || ALLOWED[selector]) continue;
        offenders.push(`${path} ${selector}: ${literals.join(', ')}`);
      }
    }
    assert.deepEqual(offenders, [], 'use a token, or color-mix() of one at --tint-weak / --tint / --tint-line');
  });

  it('keeps rendered literals per stylesheet at or under the baseline', () => {
    const found = Object.fromEntries(Object.entries(SOURCES)
      .map(([path, source]) => [path, ruleLiterals(source).reduce((n, r) => n + r.literals.length, 0)])
      .filter(([, n]) => n > 0));
    assert.deepEqual(found, PER_FILE, 'lower the count when you replace a literal with a token');
  });
});

/**
 * Panel shapes follow the design language (batch 8).
 *
 * The batch 5 render audit found corners from 2 to 16px and pills on cards, chips and buttons,
 * tone bars 3 and 4px wide, tinted and gradient card fills, and solid red and green fills on a
 * badge, a chip and a button. The spec:
 *
 * 1. Corners are `--radius-sm` (3px). Needles, swatches and dots keep their own shape, and
 *    circles stay 50%. A literal corner is counted per file.
 * 4. Bars, tracks and fills have square ends (batch 10, owner call): an element 10px tall or less
 *    with a corner reads as a pill. A rounded thin element is counted per file.
 * 2. A tone bar on a row or card is at most 2px wide. A wider side border is counted per file.
 * 3. A content card's fill is `--overlay-subtle` or none. Its tone sits on the 2px left accent,
 *    the heading or the value, never on the fill.
 *
 * The counts cover everything outside the panels as well (the map, popups, the country page,
 * overlays) and the shapes kept on purpose. A new literal corner or wide bar in any of these
 * files fails until the count is raised, so the reason has to be stated in review.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DIRS = ['src/styles', 'src/components', 'src/utils'];

function walk(dir, out = []) {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(css|ts)$/.test(f)) out.push(p);
  }
  return out;
}

const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '));
// Paths use forward slashes on every platform, to match the keys below.
const FILES = DIRS.flatMap((d) => walk(join(ROOT, d))).map((p) => ({ path: relative(ROOT, p).replaceAll('\\', '/'), source: stripComments(readFileSync(p, 'utf8')) }));

/** Values of a property in CSS (`border-radius: 4px`) and script (`borderRadius = '4px'`) form. */
function values(source, cssName, scriptName) {
  const re = new RegExp(`(?<![-\\w])${cssName}\\s*:\\s*([^;"'\`}\\n]+)|\\b${scriptName}\\s*[:=]\\s*['"\`]?([^;"'\`},\\n]+)`, 'g');
  return [...source.matchAll(re)].map((m) => (m[1] ?? m[2]).trim());
}

const counts = (list) => list.reduce((acc, f) => ({ ...acc, [f]: (acc[f] ?? 0) + 1 }), {});

/** A corner set with a non-zero length (`4px`, `999px`, `0.5rem`) rather than the token or 50%. */
const isLiteralCorner = (v) => /(^|[\s(,])(0?\.\d+|[1-9]\d*(\.\d+)?)(px|rem|em)\b/.test(v);
/** A side border or border width over 2px. */
const isWideBar = (v) => [...v.matchAll(/(\d+(?:\.\d+)?)px/g)].some((m) => Number(m[1]) > 2);

/** Literal corners left per file: the map, popups, overlays, needles, swatches and dots. */
const LITERAL_CORNER = {
  'src/components/BusinessSeatsSection.ts': 3,
  'src/components/CountryDeepDivePanel.ts': 12,
  'src/components/CountryTimeline.ts': 1,
  'src/components/DeckGLMap.ts': 2,
  'src/components/EconomicPanel.ts': 1,
  'src/components/EnterpriseSeatsSection.ts': 4,
  'src/components/GlobeMap.ts': 7,
  'src/components/GoldIntelligencePanel.ts': 1,
  'src/components/Map.ts': 2,
  'src/components/MapPopup.ts': 4,
  'src/components/MarketBreadthPanel.ts': 1,
  'src/components/ProActivationChip.ts': 2,
  'src/components/SignupLifecycleOverlay.ts': 8,
  'src/components/StockAnalysisPanel.ts': 1,
  'src/components/WatchlistEditor.ts': 4,
  'src/components/about-you-card-styles.ts': 5,
  'src/components/checkout-failure-banner.ts': 1,
  'src/components/payment-failure-banner.ts': 3,
  'src/styles/aircraft-emergencies.css': 3,
  'src/styles/country-deep-dive.css': 64,
  'src/styles/embed.css': 4,
  'src/styles/happy-theme.css': 23,
  'src/styles/header.css': 1,
  'src/styles/investigation-war-room.css': 7,
  'src/styles/main.css': 314,
  'src/styles/map-context-menu.css': 1,
  'src/styles/orbital-image-viewer.css': 2,
  'src/styles/orbital-watch.css': 9,
  'src/styles/panels.css': 2, // the map drop-zone placeholder, a legend colour box
  'src/styles/plugin-market.css': 2,
  'src/styles/route-explorer.css': 17,
  'src/styles/settings-window.css': 24,
  'src/utils/desktop-sign-in-waiting.ts': 1,
  'src/utils/transit-chart.ts': 3,
};
/** Side borders over 2px left per file: overlays, the map, its popups and the webcam play icon. */
const WIDE_BAR = {
  'src/components/GlobeMap.ts': 2,
  'src/styles/main.css': 8,
  'src/styles/route-explorer.css': 1,
  'src/styles/settings-window.css': 4,
};

/**
 * Thin elements (10px tall or less, wider than 10px) with a non-zero corner, per file: from a CSS
 * rule, or from an inline style attribute. Every remaining one is outside the panels.
 */
const THIN_ROUNDED = {
  'src/styles/main.css': 7, // map resize grip, panel drop indicator, loading skeleton, map playback slider, sheet handles, country brief bar
  'src/styles/country-deep-dive.css': 7, // the country page
  'src/styles/orbital-image-viewer.css': 2,
  'src/styles/happy-theme.css': 1, // the Happy variant keeps its own theme
  'src/styles/orbital-watch.css': 1,
  'src/styles/plugin-market.css': 1, // a standalone plugin page with its own :root
  'src/components/DeckGLMap.ts': 1, // the map legend's colour ramp
};
const thinHeight = (body) => { const h = /(?:^|[;,\s{"'])height\s*:\s*['"]?(\d+(?:\.\d+)?)px/.exec(body); return !!h && Number(h[1]) <= 10; };
const roundedCorner = (body) => { const r = /(?:border-radius|borderRadius)\s*:\s*['"]?([^;"'},]+)/.exec(body); return !!r && !/^(0|0px|50%)$/.test(r[1].trim()); };
const notDot = (body) => { const w = /(?:^|[;,\s{"'])width\s*:\s*['"]?([^;"'},]+)/.exec(body); const px = w && /^(\d+(?:\.\d+)?)px$/.exec(w[1].trim()); return !px || Number(px[1]) > 10; };
const isThinRounded = (body) => thinHeight(body) && roundedCorner(body) && notDot(body);
/** CSS rules (also those embedded in TS template strings), style objects, and inline style attributes. */
function thinRounded(path, source) {
  const blocks = [...source.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]);
  const attrs = path.endsWith('.css') ? [] : [...source.matchAll(/style="([^"]*)"|style='([^']*)'/g)].map((m) => m[1] ?? m[2]);
  return [...blocks, ...attrs].filter(isThinRounded).length;
}

/** Bars taller than 10px, which the thin check does not reach. */
const SQUARE_BARS = ['.prediction-bar'];
/** Every border-radius declaration in the rule is a plain zero, and there is at least one. */
const isSquare = (body) => {
  const radii = [...body.matchAll(/border-radius\s*:\s*([^;}]+)/g)].map((m) => m[1].trim());
  return radii.length > 0 && radii.every((v) => /^0(px)?$/.test(v));
};

/** Content cards whose fill is --overlay-subtle or none, with the tone on the accent or text. */
const CARDS = {
  'src/styles/main.css': [
    '.panel-summary', '.insights-brief', '.usni-intel-section', '.spending-summary', '.cascade-source',
    '.cascade-redundancy', '.risk-gauge', '.risk-item', '.risk-no-data', '.why-matters-section',
    '.finding-item.critical', '.tech-event.is-today', '.tech-event.is-soon', '.all-operational',
    '.convergence-zone', '.focal-point', '.focal-point.critical', '.focal-point.elevated', '.focal-point.watch',
    '.posture-expanded', '.posture-expanded.critical', '.posture-expanded.elevated', '.macro-verdict',
    '.macro-verdict.verdict-buy', '.macro-verdict.verdict-cash', '.macro-pressure-card', '.macro-pressure-stress',
    '.macro-pressure-watch', '.macro-pressure-steady', '.telegram-intel-preview-card', '.telegram-intel-preview-card.is-error',
  ],
  'src/styles/panels.css': ['.wc-row.wc-home', '.ds-verdict', '.ds-primary'],
};
const NEUTRAL_FILL = /^(var\(--overlay-subtle\)|transparent|none)$/;

/** Each rule headed by exactly this selector, as its body. */
function rules(source, selector) {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return [...source.matchAll(new RegExp(`(?:^|[}\\n])\\s*${esc}\\s*\\{([^{}]*)\\}`, 'g'))].map((m) => m[1]);
}

describe('panel shapes', () => {
  it('reads thin rounded elements from CSS rules and inline styles', () => {
    assert.equal(thinRounded('a.css', '.bar { height: 4px; border-radius: 2px; }\n.dot { width: 6px; height: 6px; border-radius: 2px; }\n.sq { height: 4px; border-radius: 0; }\n.c { height: 8px; border-radius: 50%; }'), 1);
    assert.equal(thinRounded('a.ts', `<div style="height:6px;border-radius:var(--radius-sm)"><div style="height:100%;border-radius:0"></div></div><i style="width:8px;height:3px;border-radius:1px"></i>`), 1);
  });

  it('reads thin rounded elements from CSS embedded in TS and from style objects', () => {
    assert.equal(thinRounded('a.ts', 'const css = `\n  .fc-bar { height: 4px; border-radius: var(--radius-sm); }\n  .fc-ok { height: 4px; border-radius: 0; }\n`;'), 1);
    assert.equal(thinRounded('a.ts', `Object.assign(el.style, { height: '6px', borderRadius: '3px' }); Object.assign(ok.style, { height: '6px', borderRadius: '0' });`), 1);
  });

  it('reads a square rule only when every corner declaration is zero', () => {
    assert.equal(isSquare('height: 28px; border-radius: 0;'), true);
    assert.equal(isSquare('border-radius: 0px'), true);
    assert.equal(isSquare('height: 28px;'), false);
    assert.equal(isSquare('border-radius: 0; border-radius: var(--radius-sm);'), false);
    assert.equal(isSquare('border-radius: 0 3px;'), false);
  });

  it('gives arc gauges and tall split bars square ends', () => {
    const arcs = FILES.filter(({ source }) => /\.cornerRadius\(\s*[1-9]/.test(source)).map(({ path }) => path);
    assert.deepEqual(arcs, [], 'use .cornerRadius(0) on a gauge arc');
    const main = FILES.find((f) => f.path === 'src/styles/main.css').source;
    for (const selector of SQUARE_BARS) {
      assert.ok(isSquare(rules(main, selector).join(';')), `${selector} is a bar: border-radius: 0`);
    }
  });

  it('gives bars, tracks and fills square ends, outside the listed files', () => {
    const found = Object.fromEntries(FILES.map(({ path, source }) => [path, thinRounded(path, source)]).filter(([, n]) => n > 0));
    assert.deepEqual(found, THIN_ROUNDED, 'set border-radius: 0 on a bar, track or fill (10px tall or less), and lower the count when one is fixed');
  });

  it('sets corners with --radius-sm, outside the listed files', () => {
    const found = counts(FILES.flatMap(({ path, source }) => values(source, 'border-radius', 'borderRadius').filter(isLiteralCorner).map(() => path)));
    assert.deepEqual(found, LITERAL_CORNER, 'use var(--radius-sm), or 50% for a circle, and lower the count when one is fixed');
  });

  it('keeps tone bars at 2px or narrower, outside the listed files', () => {
    const found = counts(FILES.flatMap(({ path, source }) => [
      ...values(source, 'border-left', 'borderLeft'), ...values(source, 'border-right', 'borderRight'),
      ...values(source, 'border-left-width', 'borderLeftWidth'), ...values(source, 'border-right-width', 'borderRightWidth'),
      ...values(source, 'border-inline-start', 'borderInlineStart'), ...values(source, 'border-inline-end', 'borderInlineEnd'),
      ...values(source, 'border-inline-start-width', 'borderInlineStartWidth'), ...values(source, 'border-inline-end-width', 'borderInlineEndWidth'),
    ].filter(isWideBar).map(() => path)));
    assert.deepEqual(found, WIDE_BAR, 'a tone bar is 2px; lower the count when one is fixed');
  });

  it('fills content cards with --overlay-subtle or nothing', () => {
    const offenders = [];
    for (const [file, selectors] of Object.entries(CARDS)) {
      const source = FILES.find((f) => f.path === file).source;
      for (const selector of selectors) {
        const bodies = rules(source, selector);
        assert.ok(bodies.length, `${file} has no rule for ${selector}`);
        for (const body of bodies) {
          for (const v of values(body, 'background(?:-color)?', 'background')) {
            if (!NEUTRAL_FILL.test(v)) offenders.push(`${file} ${selector} background: ${v}`);
          }
        }
      }
    }
    assert.deepEqual(offenders, [], 'put the tone on the 2px left accent, the heading or the value');
  });
});

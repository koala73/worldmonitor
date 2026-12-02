/**
 * Panel text sits on the type scale (panel design language, batch 4).
 *
 * A production sweep on 2026-12-01 found panel text at 7 and 8px in 47 panels,
 * fractional sizes from rem and half-pixel values (9.6, 10.4, 10.88, 11.2px),
 * 800 and 900 weights, and caps labels tracked anywhere from 0.18 to 0.9px.
 * Panels now use the tokens:
 *
 * 1. No font-size under 9px (--fs-2xs).
 * 2. No fractional pixel size: px and rem sizes land on whole pixels.
 * 3. No weight above 700 (--fw-numeral).
 * 4. Caps text is tracked with --tracking-caps (0.5px); the panel title keeps 1px.
 * 5. Panel weights are tokens (batch 7): --fw-regular, --fw-strong (600, which 500 maps to)
 *    and --fw-numeral (700, numerals only). A literal 500, 600, 700 or bold is counted per file.
 *
 * 6. Sizes sit on the scale, 9 10 11 12 14 18 24 32 (batch 9), counted per file.
 *
 * SVG `font-size` attributes and d3 `.style`/`.attr('font-size')` count too. Chart viewBoxes are
 * about as wide as the panel draws them, so a 10px label renders at 9px or more.
 *
 * The map, its popups, the country page, the Happy variant and overlays outside
 * the dashboard grid keep their own sizes. They are listed below by selector,
 * so a new panel rule can't hide behind them.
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

/** Pixel size of a font-size value, or null when it is a token or relative. */
function sizePx(value) {
  const m = /(-?\d*\.?\d+)(px|rem)\b/.exec(value);
  if (!m) return null;
  return m[2] === 'rem' ? Number(m[1]) * 16 : Number(m[1]);
}

const SCRIPT_NAMES = { fontSize: 'font-size', fontWeight: 'font-weight', letterSpacing: 'letter-spacing' };

/** The size and weight inside a `font` shorthand: `[style] [weight] size[/line-height] family`. */
function shorthand(value) {
  // Split on spaces outside parentheses, so `calc(8px * var(--s, 1))` stays one token, and stop
  // at the top-level `/`: the line height and family follow it.
  const tokens = [];
  let depth = 0, cur = '';
  for (const ch of value) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === '/' && depth === 0) break;
    if (/\s/.test(ch) && depth === 0) { if (cur) tokens.push(cur); cur = ''; } else cur += ch;
  }
  if (cur) tokens.push(cur);
  // A literal length (or calc of one) is the size; a var() or keyword is only when none is present,
  // since a leading var() can also stand for the style or weight.
  const literal = tokens.findIndex((t) => /^(-?\d*\.?\d+[a-z%]+|(calc|clamp|min|max)\()/.test(t));
  const at = literal !== -1 ? literal : tokens.findIndex((t) => /^(var\(|(xx?-)?(small|large)$|medium$|smaller$|larger$)/.test(t));
  if (at === -1) return [];
  const weight = tokens.slice(0, at).find((t) => /^(bolder|bold|[1-9]00)$/.test(t));
  return [['font-size', tokens[at]], ...(weight ? [['font-weight', weight]] : [])];
}

/**
 * Each font-size, font-weight and letter-spacing declaration with the selector
 * of the rule it sits in, or 'inline' for a style attribute or script style,
 * and the text of that rule (for text-transform). The `font` shorthand and
 * script names (`fontSize: '8px'`, `el.style.fontWeight = 900`) count too.
 */
function declarations(source, isCss) {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '));
  const out = [];
  const found = /(?<![-\w])(font-size|font-weight|letter-spacing|font)\s*:\s*([^\s;"'`}\n][^;"'`}\n]*)|\b(fontSize|fontWeight|letterSpacing|font)\s*[:=]\s*['"`]?([^;"'`}\n,]+)/g;
  for (const m of text.matchAll(found)) {
    // A script `font` is a style when assigned or given a string (`font: '900 8px mono'`), not `font: family`.
    if (m[3] === 'font' && !/^\s*(=|:\s*['"`])/.test(text.slice(m.index + 4))) continue;
    const open = text.lastIndexOf('{', m.index);
    const close = text.lastIndexOf('}', m.index);
    const lineStart = text.lastIndexOf('\n', m.index) + 1;
    const lineEnd = text.indexOf('\n', m.index);
    let selector = 'inline';
    let rule = text.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
    if (open > close) {
      const from = Math.max(text.lastIndexOf('}', open), text.lastIndexOf(';', open), text.lastIndexOf('{', open - 1), text.lastIndexOf('>', open), text.lastIndexOf('`', open)) + 1;
      const head = text.slice(from, open).trim();
      // In TypeScript a `{` also opens template expressions and object literals.
      if (isCss || /^[.#:[\w*][^`'"()=]*$/.test(head)) {
        selector = head.replace(/\s+/g, ' ');
        rule = text.slice(open, text.indexOf('}', m.index));
      }
    }
    const prop = m[1] ?? SCRIPT_NAMES[m[3]] ?? 'font';
    const value = (m[2] ?? m[4]).trim();
    if (prop === 'font') for (const [p, v] of shorthand(value)) out.push({ selector, prop: p, value: v, rule });
    else out.push({ selector, prop, value, rule });
  }
  // SVG presentation attributes (`font-size="8"`, user units) and d3's `.style('font-size', …)` / `.attr('font-size', 8)`.
  if (!isCss) {
    for (const m of text.matchAll(/(?<![-\w])font-size="(\d*\.?\d+)(?:px)?"|\.(?:style|attr)\(\s*['"]font-size['"]\s*,\s*(?:(['"])(.*?)\2|(\d*\.?\d+)\s*\))/g)) {
      // A unitless number is pixels, whether an attribute, a d3 number or a d3 string.
      const raw = m[1] ?? m[3] ?? m[4];
      const value = /^\d*\.?\d+$/.test(raw) ? `${raw}px` : raw;
      out.push({ selector: 'inline', prop: 'font-size', value, rule: '' });
    }
  }
  return out;
}

const FILES = DIRS.flatMap((d) => walk(join(ROOT, d))).map((p) => ({ path: relative(ROOT, p), source: readFileSync(p, 'utf8') }));
const DECLS = FILES.flatMap(({ path, source }) => declarations(source, path.endsWith('.css')).map((d) => ({ ...d, file: path })));

const key = (d) => `${d.file} ${d.selector}`;
const isSmall = (d) => d.prop === 'font-size' && sizePx(d.value) !== null && sizePx(d.value) < 9;
const isFraction = (d) => {
  const px = d.prop === 'font-size' ? sizePx(d.value) : null;
  return px !== null && px >= 9 && Math.abs(px - Math.round(px)) > 0.01;
};
const isHeavy = (d) => d.prop === 'font-weight' && /^(800|900|bolder)$/.test(d.value);
const CAPS_TRACKING = new Set(['0', '0px', 'normal', 'inherit', '1px', 'var(--tracking-caps)']);
const isStrayCapsTracking = (d) =>
  d.prop === 'letter-spacing' && !CAPS_TRACKING.has(d.value) && !d.value.startsWith('-') &&
  /text-transform\s*:\s*uppercase/.test(d.rule);

const MAP = 'map markers, layer controls and legend: not panels';
const POPUP = 'map popups: not panels';
const HAPPY = 'Happy variant: its own theme';
const COUNTRY = 'country page and deep dive: not a dashboard panel';
const OVERLAY = 'outside the dashboard grid (analyst HUD, search, settings, onboarding, toasts)';
const UNUSED = 'no element carries this class';

/** Off-scale sizes and weights kept on purpose, as `file selector` (repeated once per declaration). */
const ALLOWED = {
  small: {
    'src/components/DeckGLMap.ts inline': [MAP, 2],
    'src/styles/country-deep-dive.css .cdp-vulnerability-state': COUNTRY,
    ...Object.fromEntries([
      '.accelerator-label', '.ais-disruption-label', '.apt-label', '.base-label', '.cable-advisory-label', '.cloud-region-label',
      '.datacenter-icon', '.earthquake-label', '.economic-label', '.hotspot-breaking', '.hotspot-label', '.hotspot-subtext',
      '.irradiator-label', '.layer-pro-badge', '.layer-truncation-count', '.map-container.deckgl-mode::after', '.map-grid-label',
      '.military-cluster-marker .cluster-label', '.military-flight-altitude', '.military-flight-label', '.military-vessel-label',
      '.mineral-label', '.nat-event-label', '.nat-event-magnitude', '.notable-label', '.nuclear-label', '.outage-label',
      '.port-label', '.protest-label', '.repair-ship-label', '.spaceport-label', '.startup-hub-label', '.tech-hq-label', '.weather-label',
      '.deckgl-layer-toggles .layer-toggle.zoom-hidden::after', '.deckgl-legend .legend-label-title, .deckgl-legend .legend-label',
      '.layer-toggles:not(.deckgl-layer-toggles) .layer-toggle.auto-hidden::after',
    ].map((s) => [`src/styles/main.css ${s}`, MAP])),
    'src/styles/main.css .datacenter-label': [MAP, 2],
    'src/styles/main.css .popup-section details summary': POPUP,
    'src/styles/main.css .popup-section details summary::before': POPUP,
    'src/styles/main.css .section-label': POPUP,
    'src/styles/main.css .map-popup .stat-label': POPUP,
    'src/styles/main.css .panel-toggle-pro-badge': OVERLAY,
    'src/styles/main.css .search-mobile-ident': OVERLAY,
    'src/styles/main.css .search-result-type': OVERLAY,
    'src/styles/main.css .search-footer kbd': OVERLAY,
    'src/styles/main.css .search-overlay.search-mobile .search-scope': OVERLAY,
    'src/styles/main.css .breaking-tag': UNUSED,
    'src/styles/main.css .insights-provider': UNUSED,
  },
  fraction: {
    ...Object.fromEntries([
      '.cdp-facts-grid .cdp-fact-item', '.cdp-facts-grid .cdp-fact-label', '.cdp-facts-summary', '.country-intel-memory-footer',
      '.country-intel-memory-prefill-btn', '.country-intel-memory-similar-label', '.country-intel-memory-summary',
    ].map((s) => [`src/styles/country-deep-dive.css ${s}`, COUNTRY])),
    ...Object.fromEntries([
      '[data-tv-mode] .counter-label', '[data-tv-mode] .counter-value', '[data-tv-mode] .panel-content', '[data-tv-mode] .panel-title',
      '[data-tv-mode] .positive-card-title', '[data-variant="happy"] .digest-card-number', '[data-variant="happy"] .digest-card-source',
      '[data-variant="happy"] .digest-card-summary', '[data-variant="happy"] .digest-card-title', '[data-variant="happy"] .hero-card-location-btn',
      '[data-variant="happy"] .hero-card-time', '[data-variant="happy"] .hero-card-title', '[data-variant="happy"] .ticker-item',
      "[data-variant='happy'] .counter-icon", "[data-variant='happy'] .counter-label", "[data-variant='happy'] .counter-source",
      "[data-variant='happy'] .progress-chart-badge", "[data-variant='happy'] .progress-chart-container .tick text",
      "[data-variant='happy'] .progress-chart-label", "[data-variant='happy'] .progress-chart-tooltip", "[data-variant='happy'] .progress-chart-unit",
    ].map((s) => [`src/styles/happy-theme.css ${s}`, HAPPY])),
    ...Object.fromEntries([
      '.analyst-floating-intent', '.analyst-floating-loading', '.analyst-floating-status', '.analyst-hud-name', '.analyst-hud-open',
      '.analyst-mobile-strip-cta', '.analyst-mobile-strip-kicker', '.wm-toast',
    ].map((s) => [`src/styles/main.css ${s}`, OVERLAY])),
    'src/styles/main.css .deckgl-webcam-popup-location': POPUP,
    'src/styles/main.css .deckgl-webcam-popup-title': POPUP,
    'src/styles/map-context-menu.css .map-context-menu-item': MAP,
  },
  heavy: {
    'src/styles/main.css .cb-score-value': COUNTRY,
    'src/styles/main.css .mission-preset-card__check': OVERLAY,
    'src/styles/main.css .mission-preset-card__icon': OVERLAY,
    'src/styles/main.css .pro-activation-badge': OVERLAY,
    'src/styles/main.css .pro-activation-pointer-shortcut kbd': OVERLAY,
    'src/styles/panels.css .latest-brief-cover-title': 'Latest Brief cover: reproduces the brief magazine cover in its own typeface',
  },
};

/** Caps text tracked off the token, per file. Every remaining one is outside the panels. */
const STRAY_CAPS_TRACKING = {
  'src/styles/main.css': 62, // map labels, popups, search, settings, header, modals
  'src/styles/country-deep-dive.css': 11,
  'src/styles/happy-theme.css': 6,
  'src/styles/route-explorer.css': 5,
  'src/styles/orbital-watch.css': 5,
  'src/styles/settings-window.css': 4, // the standalone settings window
  'src/styles/reservoir-levels.css': 2, // the reservoir map popup
  'src/styles/orbital-image-viewer.css': 2,
  'src/styles/plugin-market.css': 1,
  'src/components/MapPopup.ts': 3,
  'src/components/SignupLifecycleOverlay.ts': 2,
  'src/utils/widget-sanitizer.ts': 3, // a sandboxed iframe document with its own :root
  'src/utils/export-report.ts': 1,
};

/** Literal 500, 600, 700 or bold weights, per file. Every remaining one is outside the panels. */
const LITERAL_WEIGHT = {
  'src/styles/main.css': 249, // header, map labels and controls, popups, search, settings, modals, toasts, onboarding
  'src/styles/country-deep-dive.css': 59,
  'src/styles/settings-window.css': 23,
  'src/styles/happy-theme.css': 17,
  'src/styles/route-explorer.css': 14,
  'src/styles/embed.css': 7,
  'src/styles/investigation-war-room.css': 7,
  'src/styles/orbital-watch.css': 7,
  'src/styles/orbital-image-viewer.css': 5,
  'src/styles/plugin-market.css': 2,
  'src/styles/orbital-satellite-sites.css': 1,
  'src/styles/panels.css': 1, // .map-bottom-grid::after, the map's overlay caption
  'src/styles/reservoir-levels.css': 1, // the reservoir map popup
  'src/components/GlobeMap.ts': 50,
  'src/components/DeckGLMap.ts': 8,
  'src/components/MapPopup.ts': 7,
  'src/components/SignupLifecycleOverlay.ts': 6,
  'src/components/CountryDeepDivePanel.ts': 3,
  'src/components/about-you-card-styles.ts': 3,
  'src/components/Map.ts': 2,
  'src/components/WatchlistEditor.ts': 2,
  'src/components/payment-failure-banner.ts': 2,
  'src/components/BusinessSeatsSection.ts': 1,
  'src/components/EnterpriseSeatsSection.ts': 1,
  'src/components/ProActivationChip.ts': 1,
  'src/components/checkout-failure-banner.ts': 1,
  'src/components/cross-border-marker.ts': 1,
  'src/components/deckgl-tooltip-renderers.ts': 1,
  'src/components/map/no2-activity-style.ts': 1,
  'src/utils/transit-chart.ts': 1,
  'src/utils/widget-sanitizer.ts': 4, // a sandboxed iframe document with its own :root
};
/** Sizes off the type scale (9 10 11 12 14 18 24 32), per file. The rest are glyphs, icons, the map and overlays. */
const OFF_SCALE = {
  'src/styles/main.css': 132, // map labels and controls, popups, header, search, settings, modals, glyph icons
  'src/styles/country-deep-dive.css': 38,
  'src/styles/happy-theme.css': 25,
  'src/styles/route-explorer.css': 20,
  'src/styles/settings-window.css': 19,
  'src/styles/orbital-watch.css': 5,
  'src/styles/embed.css': 3,
  'src/styles/orbital-image-viewer.css': 3,
  'src/styles/panels.css': 3, // glyphs: the OREF status icon, the world clock gear, the Decision Support bullet
  'src/styles/plugin-market.css': 2,
  'src/styles/map-context-menu.css': 1,
  'src/styles/plugin-country.css': 1,
  'src/styles/supply-chain-panel.css': 1, // the scenario banner's dismiss glyph
  'src/components/AviationCommandBar.ts': 5, // a command overlay, not a panel
  'src/components/SignupLifecycleOverlay.ts': 5,
  'src/components/BusinessSeatsSection.ts': 3,
  'src/components/EnterpriseSeatsSection.ts': 3,
  'src/components/MapPopup.ts': 3,
  'src/components/WatchlistEditor.ts': 2, // a modal
  'src/components/payment-failure-banner.ts': 2,
  'src/components/ProActivationChip.ts': 1,
  'src/components/SpeciesComebackPanel.ts': 1, // the placeholder emoji
  'src/components/TechReadinessPanel.ts': 1, // the loading hourglass glyph
  'src/components/about-you-card-styles.ts': 1,
  'src/components/checkout-failure-banner.ts': 1,
  'src/utils/desktop-sign-in-waiting.ts': 1,
  'src/utils/export-report.ts': 1,
  'src/utils/widget-sanitizer.ts': 1, // a sandboxed iframe document with its own :root
};
/**
 * Literal px or rem font sizes, per file (batch 15). Panels size text with the role tokens
 * (--fs-2xs … --fs-3xl, --fs-body), so a size change or a role decision happens in one place.
 * Every file still listed is outside the panels or not yet migrated; lower its count when one is fixed.
 */
const LITERAL_SIZE = {
  'src/styles/aircraft-emergencies.css': 2,
  'src/styles/country-deep-dive.css': 203,
  'src/styles/embed.css': 12,
  'src/styles/happy-theme.css': 45,
  'src/styles/investigation-war-room.css': 10,
  'src/styles/main.css': 737, // header, map, popups, search, settings, modals; in panels only glyphs, the 13px mobile title and the 16px chat input (no iOS zoom)
  'src/styles/map-context-menu.css': 1,
  'src/styles/orbital-image-viewer.css': 8,
  'src/styles/orbital-satellite-sites.css': 3,
  'src/styles/orbital-watch.css': 38,
  'src/styles/panels.css': 8, // glyphs, the Latest Brief cover (its own typeface), the map overlay caption, the watchlist modal
  'src/styles/plugin-country.css': 1,
  'src/styles/plugin-market.css': 6,
  'src/styles/plugin.css': 2,
  'src/styles/reservoir-levels.css': 5, // the reservoir map popup
  'src/styles/route-explorer.css': 44,
  'src/styles/settings-window.css': 49,
  'src/styles/supply-chain-panel.css': 1, // the scenario banner's dismiss glyph
  'src/components/AviationCommandBar.ts': 22, // a command overlay, not a panel
  'src/components/BusinessSeatsSection.ts': 11,
  'src/components/CountryBriefOutput.ts': 3, // country page
  'src/components/CountryDeepDivePanel.ts': 31, // country page
  'src/components/CountryTimeline.ts': 5, // country page
  'src/components/DeckGLMap.ts': 5,
  'src/components/EnterpriseSeatsSection.ts': 12,
  'src/components/GlobeMap.ts': 76,
  'src/components/LlmStatusIndicator.ts': 1,
  'src/components/Map.ts': 9,
  'src/components/MapPopup.ts': 38,
  'src/components/ProActivationChip.ts': 3,
  'src/components/ProgressChartsPanel.ts': 6, // Happy variant
  'src/components/SignupLifecycleOverlay.ts': 12,
  'src/components/SpeciesComebackPanel.ts': 3, // Happy variant
  'src/components/TechReadinessPanel.ts': 1, // the loading hourglass glyph
  'src/components/WatchlistEditor.ts': 7,
  'src/components/about-you-card-styles.ts': 7,
  'src/components/checkout-failure-banner.ts': 3,
  'src/components/payment-failure-banner.ts': 4,
  'src/components/watchlist-modal.ts': 1,
  'src/utils/desktop-sign-in-waiting.ts': 1,
  'src/utils/export-report.ts': 6,
  'src/utils/terminal-chart.ts': 1, // chart modal and stock research overlay
  'src/utils/widget-sanitizer.ts': 6, // a sandboxed iframe document with its own :root
};
const SCALE = new Set([9, 10, 11, 12, 14, 18, 24, 32]);
const isOffScale = (d) => d.prop === 'font-size' && sizePx(d.value) !== null && sizePx(d.value) >= 9 && !SCALE.has(sizePx(d.value));

const isLiteralWeight = (d) => d.prop === 'font-weight' && /^(500|600|700|bold)$/.test(d.value);

function counts(list) {
  const out = {};
  for (const k of list) out[k] = (out[k] ?? 0) + 1;
  return out;
}
const expected = (dim) => Object.fromEntries(Object.entries(ALLOWED[dim]).map(([k, v]) => [k, Array.isArray(v) ? v[1] : 1]));

describe('panel type scale', () => {
  it('reads selectors and sizes from CSS, injected styles and inline styles', () => {
    const css = declarations('.a .b { font-size: calc(8px * var(--s, 1)); }\n.c{font-weight:900;letter-spacing:.08em;text-transform:uppercase}', true);
    assert.deepEqual(css.map((d) => [d.selector, d.prop, d.value]), [['.a .b', 'font-size', 'calc(8px * var(--s, 1))'], ['.c', 'font-weight', '900'], ['.c', 'letter-spacing', '.08em']]);
    assert.ok(isStrayCapsTracking({ ...css[2], file: 'x' }));
    const ts = declarations("const s = `<span style=\"font-size:calc(7px * var(--s, 1))\">${x}</span>`;\nconst css = `\n  .fc-x { font-size: 0.65rem; }`;", false);
    assert.deepEqual(ts.map((d) => [d.selector, sizePx(d.value)]), [['inline', 7], ['.fc-x', 10.4]]);
  });

  it('reads the font shorthand and script style names', () => {
    const css = declarations('.x { font: 900 calc(8px * var(--s, 1))/1 var(--font-mono, monospace); }\n.y { font: italic 600 0.6rem system-ui, sans-serif; }\n.z { font: inherit; --font: 7px; font-family: a; }', true);
    assert.deepEqual(css.map((d) => [d.selector, d.prop, d.prop === 'font-size' ? sizePx(d.value) : d.value]), [['.x', 'font-size', 8], ['.x', 'font-weight', '900'], ['.y', 'font-size', 9.6], ['.y', 'font-weight', '600']]);
    const ts = declarations("Object.assign(el.style, { fontSize: 'calc(8px * var(--s, 1))', fontWeight: 900, letterSpacing: '0.08em' });\nel.style.fontSize = '7px';\nlabel.style.font = '800 8px monospace';", false);
    assert.deepEqual(ts.map((d) => [d.selector, d.prop, d.prop === 'font-size' ? sizePx(d.value) : d.value]), [['inline', 'font-size', 8], ['inline', 'font-weight', '900'], ['inline', 'letter-spacing', '0.08em'], ['inline', 'font-size', 7], ['inline', 'font-size', 8], ['inline', 'font-weight', '800']]);
    const more = declarations("Object.assign(el.style, { font: '900 8px monospace' });\nel.style.font = '900 var(--fs-sm) monospace';\nconst cfg = { font: family, font2: 'x' };", false);
    assert.deepEqual(more.map((d) => [d.prop, d.prop === 'font-size' ? sizePx(d.value) : d.value]), [['font-size', 8], ['font-weight', '900'], ['font-size', null], ['font-weight', '900']]);
    const lead = declarations('.new { font: var(--style, italic) 800 8px monospace; }', true);
    assert.deepEqual(lead.map((d) => [d.prop, d.prop === 'font-size' ? sizePx(d.value) : d.value]), [['font-size', 8], ['font-weight', '800']]);
    const bold = declarations('.b { font: bold 12px monospace; }', true);
    assert.deepEqual(bold.map((d) => [d.prop, d.value]), [['font-size', '12px'], ['font-weight', 'bold']]);
    const svg = declarations(`const t = '<text font-size="8">a</text><text font-size="13px">b</text>';\nsel.style('font-size', 'calc(7px * var(--s, 1))');\nsel.attr('font-size', 6);\nsel.attr('font-size', '13');`, false);
    assert.deepEqual(svg.map((d) => [d.selector, sizePx(d.value)]), [['inline', 8], ['inline', 13], ['inline', 7], ['inline', 6], ['inline', 13]]);
    const lh = declarations('.lh { font: var(--fs-sm) / 12.5px monospace; }', true);
    assert.deepEqual(lh.map((d) => [d.prop, d.value]), [['font-size', 'var(--fs-sm)']]);
  });

  for (const [dim, test, label] of [['small', isSmall, 'text under 9px'], ['fraction', isFraction, 'fractional pixel size'], ['heavy', isHeavy, 'weight above 700']]) {
    it(`has no ${label} outside the listed exceptions`, () => {
      const found = counts(DECLS.filter(test).map(key));
      const want = expected(dim);
      const extra = Object.entries(found).filter(([k, n]) => n > (want[k] ?? 0)).map(([k, n]) => `${k} (${n})`);
      assert.deepEqual(extra, [], `use the type tokens (--fs-2xs … --fs-3xl, --fw-numeral) instead`);
    });

    it(`lists only ${label} exceptions that still exist`, () => {
      const found = counts(DECLS.filter(test).map(key));
      const stale = Object.entries(expected(dim)).filter(([k, n]) => (found[k] ?? 0) < n).map(([k, n]) => `${k} (listed ${n}, found ${found[k] ?? 0})`);
      assert.deepEqual(stale, []);
    });
  }

  it('tracks caps text with --tracking-caps, outside the listed files', () => {
    const found = counts(DECLS.filter(isStrayCapsTracking).map((d) => d.file));
    assert.deepEqual(found, STRAY_CAPS_TRACKING, 'use letter-spacing: var(--tracking-caps) on uppercase text, and lower the count when one is fixed');
  });

  it('keeps sizes on the type scale, outside the listed files', () => {
    const found = counts(DECLS.filter(isOffScale).map((d) => d.file));
    assert.deepEqual(found, OFF_SCALE, 'use a step of the type scale (--fs-2xs … --fs-3xl), and lower the count when one is fixed');
  });

  it('sizes text with tokens, outside the listed files', () => {
    const found = counts(DECLS.filter((d) => d.prop === 'font-size' && sizePx(d.value) !== null).map((d) => d.file));
    assert.deepEqual(found, LITERAL_SIZE, 'use a role token (calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1))), and lower the count when one is fixed');
  });

  it('sets panel weights with tokens, outside the listed files', () => {
    const found = counts(DECLS.filter(isLiteralWeight).map((d) => d.file));
    assert.deepEqual(found, LITERAL_WEIGHT, 'use var(--fw-strong) for 500 and 600, var(--fw-numeral) for a bold numeral, and lower the count when one is fixed');
  });
});

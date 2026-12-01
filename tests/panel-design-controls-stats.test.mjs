/**
 * Panel form controls and stat tiles share one primitive each (panel design
 * language, batch 5).
 *
 * Thirteen panels drew their selects and inputs at 10 to 13px, with radii from
 * 0 to 8px and heights from 24 to 44px. Seventeen drew their stat tiles with
 * their own fills, borders and figure sizes. They now render:
 *
 * - `.panel-select` / `.panel-input`: 11px, 4px 8px padding, 3px radius,
 *   `--input-bg`, one border, one height for single-line controls.
 * - `.panel-stat`: an overlay tile with an 18px tabular figure
 *   (`.panel-stat-value`) and a 9px caps label (`.panel-stat-label`). A tone
 *   colours the figure only, through a `panel-stat--<tone>` modifier or the
 *   panel's own colour-only rule.
 *
 * Each panel's own class keeps layout only. Exceptions, with reasons:
 * - Composers (chat analyst, deduction) keep the font of the text they
 *   produce, so their textareas keep `font-family`, `font-size`, `line-height`,
 *   `resize` and `min-height`.
 * - The regional select keeps its 32px (44px on touch) `min-height`.
 * - Case and numeral style follow the content: airport-code inputs are caps,
 *   a select inside a caps label resets to none, numeric inputs use tabular
 *   numerals. `text-transform` and `font-variant-numeric` stay allowed.
 * - Thermal escalation's `te-stat` strip (38–61px cells) is not a tile row,
 *   and is out of scope, as are heatmap cells, price cards and hero numerals.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const STYLES = new URL('../src/styles/', import.meta.url);
const COMPONENTS = new URL('../src/components/', import.meta.url);

/** Each panel's own control class, by component, and the primitive it carries. */
const CONTROLS = {
  'AirlineIntelPanel.ts': { 'price-input': /\bpanel-(input|select)\b/ },
  'CascadePanel.ts': { 'cascade-select': 'panel-select' },
  'ChatAnalystPanel.ts': { 'chat-analyst-input': 'panel-input' },
  'ConsumerPricesPanel.ts': { 'cp-world-filter': 'panel-input' },
  'DeductionPanel.ts': { 'deduction-input': 'panel-input', 'deduction-geo-input': 'panel-input' },
  'GlobalProcurementPanel.ts': { 'global-procurement-input': 'panel-input', 'global-procurement-select': 'panel-select' },
  'InvestmentsPanel.ts': { 'fdi-search': 'panel-input', 'fdi-filter': 'panel-select' },
  'MediaPerspectivePanel.ts': { 'media-perspective-select': 'panel-select' },
  'MonitorPanel.ts': { 'monitor-input': 'panel-input' },
  'NationalDebtPanel.ts': { 'debt-search': 'panel-input' },
  'RegionalIntelligenceBoard.ts': { 'rib-region-selector': 'panel-select' },
  'SupplyChainPanel.ts': { 'sc-scenario-country-select': 'panel-select', 'sc-scenario-severity': 'panel-input' },
  'TelegramIntelPanel.ts': { 'telegram-intel-input': 'panel-input' },
  'WatchlistTableView.ts': { 'watchlist-search': 'panel-input', 'watchlist-sort': 'panel-select' },
};
/** Controls with no class of their own, by the markup that renders them. */
const UNCLASSED_CONTROLS = {
  'NewsMarketCorrelationPanel.ts': [/<select\b[^>]*>/g, 3],
  'FoodPricesCard.ts': [/h\('select',\s*\{[^}]*/g, 1],
};

/** Each panel's own tile classes (box, figure, label), by component. */
const TILES = {
  'EnergyCrisisPanel.ts': ['ecp-summary-card', 'ecp-summary-value', 'ecp-summary-label'],
  'RadiationWatchPanel.ts': ['radiation-summary-card', 'radiation-summary-value', 'radiation-summary-label'],
  'SanctionsPressurePanel.ts': ['sanctions-summary-card', 'sanctions-summary-value', 'sanctions-summary-label'],
  'NationalDebtPanel.ts': ['debt-summary-card', 'debt-summary-value', 'debt-summary-label'],
  'MacroTilesPanel.ts': ['macro-summary-card', 'macro-summary-value', 'indicator-name'],
  'macro-tiles-china.ts': ['macro-summary-card', 'macro-summary-value', 'indicator-name'],
  'EconomicPanel.ts': ['macro-summary-card', 'macro-summary-value'],
  'EnergyComplexPanel.ts': ['energy-summary-card', 'energy-summary-value', 'energy-summary-name'],
  'SecurityAdvisoriesPanel.ts': ['sa-summary-item', 'sa-summary-count', 'sa-summary-label'],
  'DisplacementPanel.ts': ['disp-stat-box', 'disp-stat-value', 'disp-stat-label'],
  'giving-renderer.ts': ['giving-stat-box', 'giving-stat-value', 'giving-stat-label'],
  'EnergyRiskOverviewPanel.ts': ['ero-tile', 'ero-tile__value', 'ero-tile__label'],
  'StrategicRiskPanel.ts': ['risk-metric', 'risk-metric-value', 'risk-metric-label'],
  'ThreatTimelinePanel.ts': ['threat-timeline-stat', 'threat-timeline-stat-value', 'threat-timeline-stat-label'],
  'ServiceStatusPanel.ts': ['summary-item', 'summary-count', 'summary-label'],
  'InsightsPanel.ts': ['insight-stat', 'insight-stat-value', 'insight-stat-label'],
};
const PRIMITIVE = ['panel-stat', 'panel-stat-value', 'panel-stat-label'];
/** The rows that hold the tiles: plain rows, never a filled box around boxes. */
const TILE_ROWS = [
  'ecp-summary', 'radiation-summary', 'sanctions-summary', 'debt-summary', 'macro-summary-grid',
  'energy-summary-grid', 'sa-summary', 'disp-stats-grid', 'giving-stats-grid', 'ero-grid',
  'risk-metrics', 'threat-timeline-summary', 'service-status-summary', 'insights-stats',
];

/** Selectors that styled controls by element and must stay layout-only. */
const ELEMENT_CONTROLS = [
  /\.news-market-correlation__controls select\b/,
  /\.food-prices-filter select\b/,
  /\.sc-scenario-trigger (select|input)\b/,
];

const LAYOUT = new Set([
  'display', 'flex', 'flex-shrink', 'flex-grow', 'flex-basis', 'align-self', 'align-items',
  'justify-content', 'order', 'grid-column', 'width', 'min-width', 'max-width',
  'margin', 'margin-top', 'margin-bottom', 'margin-left', 'margin-right', 'margin-inline-start',
  'gap', 'text-align', 'overflow-wrap', 'cursor', 'min-height',
  'text-transform', 'font-variant-numeric',
]);
/** Extra properties a class keeps, with the reason in the header. */
const KEEPS = {
  'chat-analyst-input': ['font-family', 'font-size', 'line-height', 'resize'],
  'deduction-input': ['font-family', 'font-size', 'resize'],
  'deduction-geo-input': ['font-family', 'font-size', 'resize'],
};
/** Tile classes may also colour the figure (its tone) and set a wrapping label's line height. */
const TILE_PROPS = new Set(['color', 'line-height']);

function rules(source) {
  const css = source.replace(/\/\*[\s\S]*?\*\//g, '');
  const out = [];
  const walk = (text) => {
    let i = 0;
    while (i < text.length) {
      const open = text.indexOf('{', i);
      if (open === -1) return;
      const prelude = text.slice(i, open).trim();
      let depth = 1;
      let j = open + 1;
      for (; j < text.length && depth > 0; j++) {
        if (text[j] === '{') depth++;
        else if (text[j] === '}') depth--;
      }
      const body = text.slice(open + 1, j - 1);
      if (prelude.startsWith('@')) walk(body);
      else out.push({ selector: prelude.replace(/\s+/g, ' '), body });
      i = j;
    }
  };
  walk(css);
  return out;
}

function decls(body) {
  return Object.fromEntries(
    body.split(';').map((d) => d.trim()).filter(Boolean).map((d) => {
      const k = d.indexOf(':');
      return [d.slice(0, k).trim(), d.slice(k + 1).trim()];
    }),
  );
}

const read = (url) => readFileSync(url, 'utf8');
const sheets = readdirSync(STYLES).filter((f) => f.endsWith('.css'))
  .map((f) => ({ file: f, rules: rules(read(new URL(f, STYLES))) }));
const components = readdirSync(COMPONENTS).filter((f) => f.endsWith('.ts'))
  .map((f) => ({ file: f, source: read(new URL(f, COMPONENTS)) }));
const source = (file) => {
  const found = components.find((c) => c.file === file);
  assert.ok(found, `src/components/${file} is missing`);
  return found.source;
};
/** CSS inside the components' template strings: injected `<style>` blocks. */
const injected = components.map(({ file, source: src }) => ({
  file,
  rules: [...src.matchAll(/<style>([\s\S]*?)<\/style>|style\.textContent\s*=\s*`([\s\S]*?)`/g)]
    .flatMap((m) => rules(m[1] ?? m[2])),
}));
const allRules = [...sheets, ...injected];
const panels = sheets.find((s) => s.file === 'panels.css');
const rule = (selector) => {
  const found = panels.rules.filter((r) => r.selector === selector);
  assert.equal(found.length, 1, `panels.css needs exactly one \`${selector}\` rule`);
  return decls(found[0].body);
};
const classRe = (cls) => new RegExp(`\\.${cls.replace(/[$]/g, '\\$&')}(?![\\w-])`);
/** Class lists that name `cls`: `class="…"`, `className: '…'`, `className = '…'`. */
const classLists = (src, cls) => [...src.matchAll(
  new RegExp(`class(?:Name)?(?:\\s*=\\s*|:\\s*)[\`'"]([^\`'"]*(?<![\\w-])${cls}(?![\\w-])[^\`'"]*)`, 'g'),
)].map((m) => m[1]);

describe('panel control primitive', () => {
  it('defines the spec shape', () => {
    const base = rule('.panel-select, .panel-input');
    assert.deepEqual(
      {
        padding: base.padding,
        border: base.border,
        'border-radius': base['border-radius'],
        'background-color': base['background-color'],
        color: base.color,
        'font-family': base['font-family'],
        'font-size': base['font-size'],
      },
      {
        padding: '4px 8px',
        border: '1px solid var(--border)',
        'border-radius': 'var(--radius-sm)',
        'background-color': 'var(--input-bg)',
        color: 'var(--text)',
        'font-family': 'inherit',
        'font-size': 'calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1))',
      },
    );
    const select = rule('.panel-select');
    assert.equal(select.appearance, 'none', 'selects draw one chevron, not the native arrow');
    assert.match(select['background-image'] ?? '', /^url\("data:image\/svg\+xml/, 'selects need the shared chevron');
    // Selects ignore line-height: single-line controls share one height.
    assert.ok(rule('.panel-select, input.panel-input').height, 'single-line controls need one explicit height');
    assert.ok(rule('.panel-select:focus-visible, .panel-input:focus-visible').outline, 'the primitive owns the focus ring');
  });

  it("leaves each panel's control class with layout only", () => {
    const keeps = Object.entries(KEEPS);
    const legacy = Object.values(CONTROLS).flatMap((m) => Object.keys(m));
    const offenders = [];
    for (const { file, rules: list } of allRules) {
      for (const r of list) {
        if (/\.panel-(select|input)\b/.test(r.selector)) continue;
        const named = legacy.filter((cls) => classRe(cls).test(r.selector));
        const byElement = ELEMENT_CONTROLS.some((re) => re.test(r.selector));
        if (named.length === 0 && !byElement) continue;
        const extra = new Set(keeps.filter(([cls]) => named.includes(cls)).flatMap(([, props]) => props));
        for (const [prop, value] of Object.entries(decls(r.body))) {
          if (!LAYOUT.has(prop) && !extra.has(prop)) offenders.push(`${file}: ${r.selector} { ${prop}: ${value} }`);
        }
      }
    }
    assert.deepEqual(offenders, []);
  });

  it('puts the primitive on every control, with layout-only inline styles', () => {
    const missing = [];
    for (const [file, map] of Object.entries(CONTROLS)) {
      const src = source(file);
      for (const [cls, primitive] of Object.entries(map)) {
        const lists = classLists(src, cls);
        assert.ok(lists.length > 0, `${file} should render .${cls}`);
        const re = primitive instanceof RegExp ? primitive : new RegExp(`\\b${primitive}\\b`);
        for (const list of lists) if (!re.test(list)) missing.push(`${file}: "${list}"`);
      }
    }
    for (const [file, [re, count]] of Object.entries(UNCLASSED_CONTROLS)) {
      const found = [...source(file).matchAll(re)].map((m) => m[0]);
      assert.equal(found.length, count, `${file} should render ${count} select(s)`);
      for (const tag of found) if (!/\bpanel-select\b/.test(tag)) missing.push(`${file}: ${tag.slice(0, 80)}`);
    }
    // Inline styles beat the primitive: only sizing may ride on a control.
    for (const { file, source: src } of components) {
      for (const [tag] of src.matchAll(/<(?:input|select|textarea)\b[^>]*\bpanel-(?:input|select)\b[^>]*>/g)) {
        const style = tag.match(/\bstyle="([^"]*)"/)?.[1];
        if (!style) continue;
        for (const prop of Object.keys(decls(style))) {
          if (!LAYOUT.has(prop)) missing.push(`${file}: inline ${prop} on ${tag.slice(0, 60)}`);
        }
      }
    }
    assert.deepEqual(missing, []);
  });
});

describe('panel stat tile primitive', () => {
  it('defines the tile, the figure, the label and the tones', () => {
    const tile = rule('.panel-stat');
    assert.deepEqual(
      { padding: tile.padding, border: tile.border, 'border-radius': tile['border-radius'], background: tile.background },
      { padding: '8px', border: '1px solid var(--border)', 'border-radius': 'var(--radius-sm)', background: 'var(--overlay-subtle)' },
    );
    const value = rule('.panel-stat .panel-stat-value');
    assert.deepEqual(
      { 'font-size': value['font-size'], 'font-weight': value['font-weight'], 'font-variant-numeric': value['font-variant-numeric'] },
      { 'font-size': 'calc(var(--fs-xl) * var(--wm-panel-effective-scale, 1))', 'font-weight': 'var(--fw-numeral)', 'font-variant-numeric': 'tabular-nums' },
    );
    const label = rule('.panel-stat .panel-stat-label');
    assert.deepEqual(
      { color: label.color, 'font-size': label['font-size'], 'letter-spacing': label['letter-spacing'], 'text-transform': label['text-transform'] },
      { color: 'var(--text-dim)', 'font-size': 'calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1))', 'letter-spacing': 'var(--tracking-caps)', 'text-transform': 'uppercase' },
    );
    for (const tone of ['positive', 'info', 'caution', 'critical']) {
      const body = rule(`.panel-stat--${tone} .panel-stat-value`);
      assert.deepEqual(Object.keys(body), ['color'], `--${tone} colours the figure only`);
    }
  });

  it("leaves each panel's tile classes with layout and figure colour only", () => {
    const legacy = Object.values(TILES).flat().filter((cls) => !['indicator-name', 'summary-item', 'summary-count', 'summary-label'].includes(cls));
    const offenders = [];
    for (const { file, rules: list } of allRules) {
      for (const r of list) {
        if (r.selector.startsWith('.panel-stat')) continue;
        const scoped = /\.service-status-summary .summary-(item|count|label)\b/.test(r.selector);
        if (!scoped && !legacy.some((cls) => classRe(cls).test(r.selector))) continue;
        for (const [prop, value] of Object.entries(decls(r.body))) {
          if (!LAYOUT.has(prop) && !TILE_PROPS.has(prop)) offenders.push(`${file}: ${r.selector} { ${prop}: ${value} }`);
        }
      }
    }
    assert.deepEqual(offenders, []);
  });

  it('sets tiles in plain rows, not inside another filled box', () => {
    const offenders = [];
    for (const row of TILE_ROWS) {
      // The row must be a rendered <div>, not a same-named SVG or chart class.
      const div = new RegExp(`(<div\\b[^>]*class="|h\\('div',\\s*\\{\\s*className:\\s*')[^"']*(?<![\\w-])${row}(?![\\w-])`);
      if (!components.some(({ source: src }) => div.test(src))) offenders.push(`${row}: no component renders it as a <div>`);
    }
    for (const { file, rules: list } of allRules) {
      for (const r of list) {
        const row = TILE_ROWS.find((cls) => r.selector.split(',').some((s) => new RegExp(`\\.${cls}$`).test(s.trim())));
        if (!row) continue;
        for (const [prop, value] of Object.entries(decls(r.body))) {
          if (/^(background|border|box-shadow)/.test(prop) || (prop.startsWith('padding') && !/^0(px)?$/.test(value))) {
            offenders.push(`${file}: ${r.selector} { ${prop}: ${value} }`);
          }
        }
      }
    }
    assert.deepEqual(offenders, []);
  });

  it('puts the primitive on every tile, figure and label', () => {
    const missing = [];
    for (const [file, classes] of Object.entries(TILES)) {
      const src = source(file);
      classes.forEach((cls, i) => {
        const lists = classLists(src, cls);
        assert.ok(lists.length > 0, `${file} should render .${cls}`);
        // indicator-name is also a plain row label in the Economic panel: only
        // the tile head carries the primitive there.
        const checked = cls === 'indicator-name' ? lists.slice(0, 1) : lists;
        for (const list of checked) {
          if (!new RegExp(`\\b${PRIMITIVE[i]}(?![\\w-])`).test(list)) missing.push(`${file}: "${list}"`);
        }
      });
    }
    const fsi = source('FSIPanel.ts');
    for (const cls of PRIMITIVE) {
      if (!fsi.includes(`class="${cls}"`)) missing.push(`FSIPanel.ts: metric cards need .${cls}`);
    }
    if (/font-size:calc\(16px/.test(fsi)) missing.push('FSIPanel.ts: inline figure size');
    assert.deepEqual(missing, []);
  });
});

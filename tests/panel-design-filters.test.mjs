/**
 * Panel filters share one primitive and view tabs share one tab bar (panel
 * design language, batch 2).
 *
 * Fourteen panels drew their filter chips 13 different ways: white, blue or
 * red active fills, radii from 0 to 10px, sizes from 9 to 11px. They now
 * render `.panel-filter`:
 *
 * 1. `panels.css` defines `.panel-filter` with the spec shape, a quiet active
 *    state and one `--live` modifier that keeps red for Live News and Webcams.
 * 2. Each panel's own filter class keeps only layout and behaviour, in every
 *    stylesheet, including the unlayered ones and injected `<style>` blocks.
 * 3. Every filter button in the components carries `panel-filter`, with no
 *    inline style.
 * 4. View tabs are `.panel-tab`, with no inline or per-panel overrides.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const STYLES = new URL('../src/styles/', import.meta.url);
const COMPONENTS = new URL('../src/components/', import.meta.url);

/** Each panel's own filter class, by component. */
const FILTERS = {
  'LiveNewsPanel.ts': 'live-channel-btn',
  'LiveWebcamsPanel.ts': ['webcam-region-btn', 'webcam-view-btn'],
  'ForecastPanel.ts': 'fc-filter',
  'EnergyCrisisPanel.ts': 'ecp-filter-btn',
  'ServiceStatusPanel.ts': 'status-filter-btn',
  'SecurityAdvisoriesPanel.ts': 'sa-filter',
  'NationalDebtPanel.ts': 'debt-tab',
  'ConsumerPricesPanel.ts': 'cp-market-btn',
  'EnergyDisruptionsPanel.ts': 'ed-chip',
  'ChatAnalystPanel.ts': 'chat-chip',
  'WatchlistTableView.ts': 'watchlist-pill',
  'ChinaCorridorPanel.ts': 'china-corridor-filter',
};
/** The bespoke active classes the shared active rule covers. */
const ACTIVE = ['fc-active', 'ecp-filter-active', 'sa-filter-active', 'ed-chip-active', 'watchlist-pill-active'];
const LEGACY = Object.values(FILTERS).flat();
const LEGACY_RE = new RegExp(`\\.(${[...LEGACY, ...ACTIVE].join('|')})(?![\\w-])`);
/** Panels whose filters had no class of their own; matched by their data attribute. */
const UNCLASSED = {
  'EconomicCalendarPanel.ts': /<button\b[^>]*data-region=/g,
  'DiseaseOutbreaksPanel.ts': /<button\b[^>]*data-filter=/g,
};

/** Properties a panel's filter class may still set: layout and behaviour. */
const ALLOWED = new Set([
  'display', 'flex', 'flex-shrink', 'flex-grow', 'flex-basis', 'align-self', 'order',
  'scroll-snap-align', 'min-width', 'max-width', 'cursor', 'opacity', 'pointer-events',
  'border-style', 'content', 'animation', 'text-transform', 'letter-spacing',
]);

function rules(source) {
  const css = source.replace(/\/\*[\s\S]*?\*\//g, '');
  const out = [];
  const walk = (text, media = '') => {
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
      if (prelude.startsWith('@')) walk(body, prelude.startsWith('@media') ? prelude : media);
      else out.push({ selector: prelude.replace(/\s+/g, ' '), body, media });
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
/** CSS inside the components' template strings: injected `<style>` blocks. */
const injected = components.map(({ file, source }) => ({
  file,
  rules: [...source.matchAll(/<style>([\s\S]*?)<\/style>|style\.textContent\s*=\s*`([\s\S]*?)`/g)]
    .flatMap((m) => rules(m[1] ?? m[2])),
}));
const panels = sheets.find((s) => s.file === 'panels.css');
const rule = (selector, media = '') => {
  const found = panels.rules.filter((r) => r.selector === selector && r.media === media);
  assert.equal(found.length, 1, `panels.css needs exactly one \`${selector}\` rule in ${media || 'base styles'}`);
  return decls(found[0].body);
};

describe('panel filter primitive', () => {
  it('raises the touch target for coarse pointers', () => {
    assert.equal(rule('.panel-filter', '@media (pointer: coarse)')['min-height'], '44px');
  });

  it('defines the spec shape, a quiet active state and the red live modifier', () => {
    const base = rule('.panel-filter');
    assert.deepEqual(
      {
        padding: base.padding,
        border: base.border,
        'border-radius': base['border-radius'],
        background: base.background,
        color: base.color,
        'font-size': base['font-size'],
        'font-weight': base['font-weight'],
      },
      {
        padding: '3px 8px',
        border: '1px solid var(--border)',
        'border-radius': 'var(--radius-sm)',
        background: 'transparent',
        color: 'var(--text-dim)',
        'font-size': 'calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1))',
        'font-weight': 'var(--fw-regular)',
      },
    );
    const activeRule = panels.rules.find((r) => r.selector.startsWith('.panel-filter:is(.active,'));
    assert.ok(activeRule, 'panels.css needs the `.panel-filter:is(.active, …)` rule');
    for (const cls of ['[aria-pressed="true"]', ...ACTIVE.map((c) => `.${c}`)]) {
      assert.ok(activeRule.selector.includes(cls), `the active rule must cover ${cls}`);
    }
    assert.deepEqual(decls(activeRule.body), {
      background: 'var(--overlay-medium)',
      'border-color': 'var(--border-strong)',
      color: 'var(--text)',
    });
    assert.equal(rule('.panel-filter--live.active').background, 'var(--red-strong)');
    const rows = panels.rules.filter((r) => r.selector.includes('panel-filter--live'));
    assert.equal(rows.length, 1, '--live is an active-state modifier only');
  });

  it("leaves each panel's filter class with layout and behaviour only", () => {
    const offenders = [];
    for (const { file, rules: list } of [...sheets, ...injected]) {
      for (const r of list) {
        if (!LEGACY_RE.test(r.selector) || r.selector.startsWith('.panel-filter')) continue;
        for (const [prop, value] of Object.entries(decls(r.body))) {
          if (!ALLOWED.has(prop)) offenders.push(`${file}: ${r.selector} { ${prop}: ${value} }`);
          if (prop === 'letter-spacing' && value !== 'var(--tracking-caps)') offenders.push(`${file}: ${r.selector} { letter-spacing: ${value} }`);
        }
      }
      for (const r of list) {
        if (/\.grid-clock-selector\s+button/.test(r.selector)) offenders.push(`${file}: ${r.selector}`);
      }
    }
    assert.deepEqual(offenders, []);
  });

  it('puts panel-filter on every filter button, with no inline style', () => {
    const missing = [];
    for (const [file, classes] of Object.entries(FILTERS)) {
      const { source } = components.find((c) => c.file === file);
      for (const cls of [classes].flat()) {
        const uses = [...source.matchAll(new RegExp(`class(?:Name)?(?:\\s*=\\s*|:\\s*)[\`'"]([^\`'"]*\\b${cls}\\b[^\`'"]*)`, 'g'))];
        assert.ok(uses.length > 0, `${file} should render .${cls}`);
        for (const [, list] of uses) {
          if (!/\bpanel-filter\b/.test(list)) missing.push(`${file}: "${list}"`);
        }
        // Inline styles beat the primitive, so none may ride on these buttons:
        // an HTML template attribute, an h() `style:` prop, or a `.style.<prop>`
        // write on the element (display alone is behaviour, not look).
        for (const [tag] of source.matchAll(new RegExp(`<button\\b[^>]*\\b${cls}\\b[^>]*>`, 'g'))) {
          if (/\bstyle=/.test(tag)) missing.push(`${file}: inline style on .${cls}: ${tag.slice(0, 80)}`);
        }
        // h('button', { … }) props: up to the brace that closes them on its own line.
        for (const [, props] of source.matchAll(/h\('button',\s*\{([\s\S]*?)\n\s*\}/g)) {
          if (new RegExp(`\\b${cls}\\b`).test(props) && /\bstyle\s*:/.test(props)) missing.push(`${file}: style prop on .${cls}`);
        }
        for (const [, el] of source.matchAll(new RegExp(`(\\w+)\\.className\\s*=\\s*[\`'"][^\`'"]*\\b${cls}\\b`, 'g'))) {
          for (const [write] of source.matchAll(new RegExp(`\\b${el}\\.style\\.(?!display\\b)\\w+\\s*=`, 'g'))) {
            missing.push(`${file}: ${write.trim()} on .${cls}`);
          }
        }
      }
    }
    for (const [file, re] of Object.entries(UNCLASSED)) {
      const { source } = components.find((c) => c.file === file);
      const buttons = [...source.matchAll(re)].map((m) => m[0]);
      assert.ok(buttons.length > 0, `${file} should render filter buttons`);
      for (const b of buttons) {
        if (!/class="panel-filter/.test(b) || /\bstyle=/.test(b)) missing.push(`${file}: ${b.slice(0, 80)}`);
      }
    }
    const grid = components.find((c) => c.file === 'GridDisruptionClockPanel.ts').source;
    if (!/className: 'panel-filter', 'data-region'/.test(grid)) missing.push('GridDisruptionClockPanel.ts: region buttons');
    assert.deepEqual(missing, []);
  });
});

describe('panel view tabs', () => {
  it('renders .panel-tab with no inline style', () => {
    const inline = components.flatMap(({ file, source }) => [...source.matchAll(/<button class="panel-tab\b[^>]*>/g)]
      .filter((m) => /\bstyle=/.test(m[0]))
      .map((m) => `${file}: ${m[0].slice(0, 80)}`));
    assert.deepEqual(inline, []);
  });

  it('has no per-panel .panel-tab overrides outside the shared rules', () => {
    const overrides = sheets.flatMap(({ file, rules: list }) => list
      .filter((r) => /\.panel-tabs?(?![\w-])/.test(r.selector))
      .filter((r) => !/^\.panel-(tabs|tab|content)\b/.test(r.selector) && !r.selector.startsWith('[data-variant="happy"]'))
      .map((r) => `${file}: ${r.selector}`));
    assert.deepEqual(overrides, []);
  });

  it('internet disruptions uses the shared tab bar', () => {
    const { source } = components.find((c) => c.file === 'InternetDisruptionsPanel.ts');
    assert.match(source, /className: 'panel-tabs id-tabs'/);
    assert.match(source, /className: `panel-tab id-tab-btn\$\{/);
    const idRules = sheets.flatMap(({ rules: list }) => list.filter((r) => /\.id-tabs\b|\.id-tab-btn(?![\w-])\s*(:hover)?\s*$|\.id-tab-btn\.active\s*$/.test(r.selector)));
    assert.deepEqual(idRules.map((r) => r.selector), []);
  });
});

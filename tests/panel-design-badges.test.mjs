/**
 * Badges share one primitive (panel design language, batches 1 and 6).
 *
 * A news item's source row used to render 10 badge classes at 7, 8 and 9px,
 * with weights 400 to 700, four letter-spacings, radii 0/2/3/8px and literal
 * rgba tints that ignored the theme. They now take their shape from one
 * `:where()` rule and their colour from the tone tokens:
 *
 * 1. The primitive rule lists `.wm-badge` and every legacy class, and sets the
 *    spec's size, weight, case, tracking, padding and radius.
 * 2. No other rule for these classes sets text under 9px, a radius other than
 *    `--radius-sm`, a bold weight or its own letter-spacing. Panel badges
 *    (batch 6) set no size, weight, padding, radius, case or line height at
 *    all, in stylesheets or in a panel's injected <style>: a 2px 6px badge is
 *    18px tall where the spec is 16.
 * 3. Tints come from tokens, so no rule for these classes carries an rgba() or
 *    a hex colour, and no light-theme rule repaints them.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const STYLES = new URL('../src/styles/', import.meta.url);
const NEWS_BADGES = [
  'alert-tag', 'category-tag', 'source-count', 'corroboration-flag', 'tier-chip',
  'tier-badge', 'velocity-badge', 'new-tag', 'propaganda-badge', 'credibility-score-badge',
];
/** Panel badge families moved onto the primitive in batch 6 (a 2026-12-01 render audit). */
const PANEL_BADGES = [
  'provenance-fact', 'focal-point-urgency', 'signal-badge', 'peg-badge', 'sa-badge', 'status-badge',
  'regulation-type', 'stance-badge', 'te-badge', 'prediction-source', 'ecp-pill', 'ed-asset-type',
  'telegram-intel-topic', 'disp-badge', 'climate-badge', 'id-badge', 'hub-breaking',
];
const BADGES = [...NEWS_BADGES, ...PANEL_BADGES];
const PANEL_BADGE_RE = new RegExp(`\\.(${PANEL_BADGES.join('|')})(?![\\w-])`);
/** The breaking-news toast and the country page are not panels and size their own badges. */
const NOT_A_PANEL = /\.breaking-alert |\.cdp-/;
const BADGE_RE = new RegExp(`\\.(${BADGES.join('|')})(?![\\w-])`);

/** Every style rule in a stylesheet, with nested at-rule blocks flattened. */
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

const sheets = readdirSync(STYLES).filter((f) => f.endsWith('.css'))
  .map((f) => ({ file: f, rules: rules(readFileSync(new URL(f, STYLES), 'utf8')) }));
// Panels that inject a <style> block: those rules are unlayered and beat the primitive.
const COMPONENTS = new URL('../src/components/', import.meta.url);
const injected = readdirSync(COMPONENTS, { recursive: true }).filter((f) => f.endsWith('.ts'))
  .map((f) => ({ file: `components/${f}`, source: readFileSync(new URL(f, COMPONENTS), 'utf8') }))
  .map(({ file, source }) => ({
    file,
    rules: [...source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].flatMap((m) => rules(m[1])),
  }))
  .filter((s) => s.rules.length);
const main = sheets.find((s) => s.file === 'main.css');
const badgeRules = [...sheets, ...injected].flatMap(({ file, rules: list }) => list
  .filter((r) => BADGE_RE.test(r.selector))
  .map((r) => ({ ...r, file, d: decls(r.body) })));

function isPrimitive(rule) {
  return rule.selector.startsWith(':where(') && rule.selector.includes('.wm-badge,');
}

describe('news-row badge primitive', () => {
  it('one :where() rule gives .wm-badge and every legacy badge class the spec shape', () => {
    const primitive = main.rules.filter(isPrimitive).map((r) => ({ ...r, d: decls(r.body) }));
    assert.equal(primitive.length, 1, 'main.css needs exactly one `:where(.wm-badge, …)` shape rule');
    const [rule] = primitive;
    for (const cls of BADGES) {
      assert.match(rule.selector, new RegExp(`\\.${cls}(?![\\w-])`), `the primitive must list .${cls}`);
    }
    assert.deepEqual(
      {
        'font-size': rule.d['font-size'],
        'font-weight': rule.d['font-weight'],
        'text-transform': rule.d['text-transform'],
        'letter-spacing': rule.d['letter-spacing'],
        padding: rule.d.padding,
        border: rule.d.border,
        'border-radius': rule.d['border-radius'],
      },
      {
        'font-size': 'calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1))',
        'font-weight': 'var(--fw-strong)',
        'text-transform': 'uppercase',
        'letter-spacing': 'var(--tracking-caps)',
        padding: '1px 5px',
        border: '1px solid transparent',
        'border-radius': 'var(--radius-sm)',
      },
    );
  });

  it('no other badge rule reintroduces sub-9px text, round corners, bold weight or its own tracking', () => {
    const offenders = [];
    for (const r of badgeRules) {
      if (isPrimitive(r) || NOT_A_PANEL.test(r.selector)) continue;
      const where = `${r.file}: ${r.selector}`;
      const size = r.d['font-size']?.match(/(?:^|calc\()\s*(\d+(?:\.\d+)?)px/);
      if (size && Number(size[1]) < 9) offenders.push(`${where} font-size ${r.d['font-size']}`);
      if ('border-radius' in r.d && r.d['border-radius'] !== 'var(--radius-sm)') offenders.push(`${where} border-radius ${r.d['border-radius']}`);
      if (/^(bold|700|800|900)$/.test(r.d['font-weight'] ?? '')) offenders.push(`${where} font-weight ${r.d['font-weight']}`);
      if ('letter-spacing' in r.d) offenders.push(`${where} letter-spacing ${r.d['letter-spacing']}`);
      if ('font-family' in r.d) offenders.push(`${where} font-family ${r.d['font-family']}`);
    }
    assert.deepEqual(offenders, []);
  });

  it('panel badge rules leave the whole shape to the primitive', () => {
    const OWNED = ['font-size', 'font-weight', 'padding', 'border-radius', 'letter-spacing', 'text-transform', 'line-height', 'font'];
    const offenders = [];
    for (const r of badgeRules) {
      if (isPrimitive(r) || NOT_A_PANEL.test(r.selector)) continue;
      // Only the selectors that end on a panel badge: `.x .signal-badge`, not `.signal-badge .icon`.
      const ends = r.selector.split(',').some((s) => PANEL_BADGE_RE.test(s.trim().split(/[\s>+~]+/).pop()));
      if (!ends) continue;
      for (const prop of OWNED) if (prop in r.d) offenders.push(`${r.file}: ${r.selector} ${prop}: ${r.d[prop]}`);
    }
    assert.deepEqual(offenders, [], 'size, weight, padding, radius, case and line height come from :where(.wm-badge, …)');
  });

  it('lets a long provenance disclosure wrap', () => {
    // The primitive sets white-space: nowrap; a disclosure such as "Israeli-Palestinian
    // human-rights perspective" would overflow a narrow news column.
    const own = badgeRules.filter((r) => r.selector === '.provenance-fact');
    assert.ok(own.some((r) => r.d['white-space'] === 'normal'), '.provenance-fact sets white-space: normal');
  });

  it('reads injected panel styles', () => {
    assert.ok(injected.some((s) => s.file.endsWith('EnergyDisruptionsPanel.ts') && s.rules.some((r) => r.selector.includes('.ed-asset-type'))));
  });

  it('badge colours come from tokens, not literals, and no light-theme rule repaints them', () => {
    // new-tag keeps near-black text on its solid green fill: --bg turns light in
    // the light theme and white on that green is under 4.5:1.
    const ALLOWED = new Set(['.new-tag|color|#0a0a0a']);
    const offenders = [];
    for (const r of badgeRules) {
      for (const [prop, value] of Object.entries(r.d)) {
        if (prop.startsWith('--')) continue;
        const literal = value.match(/rgba?\([^)]*\)|#[0-9a-fA-F]{3,8}\b/);
        const allowed = literal && ALLOWED.has(`${r.selector}|${prop}|${literal[0]}`);
        if ((literal && !allowed) || /gradient\(/.test(value)) offenders.push(`${r.file}: ${r.selector} ${prop}: ${value}`);
      }
      if (/\[data-theme=/.test(r.selector)) offenders.push(`${r.file}: ${r.selector} (theme override)`);
    }
    assert.deepEqual(offenders, []);
  });
});

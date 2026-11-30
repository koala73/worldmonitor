/**
 * News-row badges share one primitive (panel design language, batch 1).
 *
 * A news item's source row used to render 10 badge classes at 7, 8 and 9px,
 * with weights 400 to 700, four letter-spacings, radii 0/2/3/8px and literal
 * rgba tints that ignored the theme. They now take their shape from one
 * `:where()` rule and their colour from the tone tokens:
 *
 * 1. The primitive rule lists `.wm-badge` and every legacy class, and sets the
 *    spec's size, weight, case, tracking, padding and radius.
 * 2. No other rule for these classes sets text under 9px, a radius other than
 *    `--radius-sm`, a bold weight or its own letter-spacing.
 * 3. Tints come from tokens, so no rule for these classes carries an rgba() or
 *    a hex colour, and no light-theme rule repaints them.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const STYLES = new URL('../src/styles/', import.meta.url);
const BADGES = [
  'alert-tag', 'category-tag', 'source-count', 'corroboration-flag', 'tier-chip',
  'tier-badge', 'velocity-badge', 'new-tag', 'propaganda-badge', 'credibility-score-badge',
];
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
const main = sheets.find((s) => s.file === 'main.css');
const badgeRules = sheets.flatMap(({ file, rules: list }) => list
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
      if (isPrimitive(r)) continue;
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

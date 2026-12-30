/**
 * Foundation for the panel design language (batch 0).
 *
 * 1. Form controls inherit the dashboard font. Without this rule, buttons,
 *    selects and inputs that set no font-family render in the browser's own
 *    control font (Arial at 13.333px on macOS Chromium). A production sweep on
 *    2026-11-30 found Arial in 24 panels this way.
 * 2. The type, shape and tint tokens later batches migrate panels onto exist
 *    with the values in the spec.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../src/styles/main.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** Declarations of every top-level rule whose selector list is exactly `selectors` (order-insensitive). */
function rulesFor(selectors) {
  const want = [...selectors].sort().join(',');
  const out = [];
  for (const m of css.matchAll(/(^|\})\s*([^{}@]+)\{([^{}]*)\}/g)) {
    const sel = m[2].split(',').map((s) => s.trim()).filter(Boolean).sort().join(',');
    if (sel === want) out.push(m[3]);
  }
  return out;
}

describe('panel design foundation', () => {
  it('form controls inherit font-family from the page', () => {
    const rules = rulesFor(['button', 'input', 'select', 'textarea']);
    assert.ok(rules.length > 0, 'main.css needs a `button, input, select, textarea` rule');
    const body = rules.join(';');
    assert.match(body, /(^|;|\s)font-family:\s*inherit\s*(;|$)/, 'the rule must set font-family: inherit');
    assert.doesNotMatch(body, /(^|;|\s)font:\s/, 'use font-family, not the font shorthand: the shorthand also resets control font sizes');
  });

  it('defines the type, shape and tint tokens with the spec values', () => {
    const root = css.match(/:root\s*\{([^}]*)\}/)?.[1] ?? '';
    const expected = {
      '--fs-2xs': '9px', '--fs-xs': '10px', '--fs-sm': '11px', '--fs-md': '12px',
      '--fs-lg': '14px', '--fs-xl': '18px', '--fs-2xl': '24px', '--fs-3xl': '32px',
      '--fw-regular': '400', '--fw-strong': '600', '--fw-numeral': '700',
      '--tracking-caps': '0.5px', '--radius-none': '0', '--radius-sm': '3px',
      '--tint-weak': '6%', '--tint': '12%', '--tint-line': '40%',
    };
    for (const [token, value] of Object.entries(expected)) {
      const m = root.match(new RegExp(`(?:^|[;\\s])${token}:\\s*([^;]+);`));
      assert.equal(m?.[1]?.trim(), value, `${token} in the first :root block`);
    }
  });
});

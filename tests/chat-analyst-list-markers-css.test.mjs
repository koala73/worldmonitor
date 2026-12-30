/**
 * Analyst reply lists keep their markers inside the bubble (#11953).
 *
 * The global `* { padding: 0 }` reset strips list padding, and list markers
 * sit outside the list's content box. With no left padding on `ol`, "1."
 * through "10." started about 10px left of the bubble and the panel clipped
 * the digits, leaving a stray ".". Each list type in `.chat-msg-body` must
 * get back enough left padding for a two-digit marker ("10. ").
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../src/styles/main.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** The padding-left the last top-level rule naming `selector` declares, or undefined. */
function paddingLeft(selector) {
  let value;
  for (const m of css.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
    const selectors = m[1].split(',').map((s) => s.replace(/\s+/g, ' ').trim());
    if (!selectors.includes(selector)) continue;
    const decl = m[2].match(/(?:^|;)\s*padding-(?:left|inline-start)\s*:\s*([^;]+)/);
    if (decl) value = decl[1].trim();
  }
  return value;
}

/** A two-digit decimal marker ("10. ") is about 1.5em wide in the body font. */
function holdsTwoDigitMarker(value) {
  const m = value?.match(/^([\d.]+)(px|em|ch)$/);
  if (!m) return false;
  const n = Number(m[1]);
  return m[2] === 'em' ? n >= 1.8 : m[2] === 'ch' ? n >= 3 : n >= 22;
}

describe('analyst reply list markers', () => {
  it('ordered lists get left padding wide enough for "10."', () => {
    const value = paddingLeft('.chat-msg-body ol');
    assert.ok(holdsTwoDigitMarker(value), `.chat-msg-body ol padding-left is ${value ?? 'unset (0 from the reset)'}`);
  });

  it('unordered lists keep their left padding', () => {
    assert.ok(paddingLeft('.chat-msg-body ul'), '.chat-msg-body ul padding-left is unset');
  });
});

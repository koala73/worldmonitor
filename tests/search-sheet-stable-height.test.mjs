import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';

// The phone search sheet is anchored to the bottom of the screen. Sized by its
// content, its top edge (and the input being typed into) moved every time the
// result count changed: 146px to 282px per keystroke at 390x844.
it('phone search sheet has a height that does not depend on its results', () => {
  const css = readFileSync(new URL('../src/styles/main.css', import.meta.url), 'utf8');
  const rule = css.match(/\.search-overlay\.search-mobile \.search-sheet \{([^}]*)\}/)?.[1];
  assert.ok(rule, 'mobile .search-sheet rule not found');
  assert.match(rule, /(?:^|[\s;])height:\s*min\(78vh, 720px\)/, 'the sheet needs a fixed height');
  assert.match(rule, /max-height:\s*min\(78vh, 720px\)/, 'the keyboard handler lowers max-height; keep the cap');
});

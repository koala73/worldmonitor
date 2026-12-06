import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(resolve(root, path), 'utf-8');

function zIndexOf(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rule = css.match(new RegExp(`(?:^|\\n|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`));
  assert.ok(rule, `${selector} rule exists`);
  const z = rule[1].match(/z-index:\s*(\d+)/);
  assert.ok(z, `${selector} sets a z-index`);
  return Number(z[1]);
}

const OPENED_FROM_FULLSCREEN_MAP = [
  ['src/styles/map-context-menu.css', '.map-context-menu'],
  ['src/styles/orbital-watch.css', 'body.map-fullscreen-active .imagery-evidence-sheet'],
  ['src/styles/country-deep-dive.css', 'body.map-fullscreen-active .country-deep-dive'],
];

describe('overlays opened from the fullscreen map', () => {
  const fullscreenMapZ = zIndexOf(read('src/styles/main.css'), '.live-news-fullscreen');
  for (const [file, selector] of OPENED_FROM_FULLSCREEN_MAP) {
    it(`${selector} paints above the fullscreen map`, () => {
      const z = zIndexOf(read(file), selector);
      assert.ok(z > fullscreenMapZ, `${selector} z-index ${z} must exceed fullscreen map z-index ${fullscreenMapZ}`);
    });
  }
});

it('the context menu paints above a Country Brief docked over the fullscreen map', () => {
  const menuZ = zIndexOf(read('src/styles/map-context-menu.css'), '.map-context-menu');
  const briefZ = zIndexOf(read('src/styles/country-deep-dive.css'), 'body.map-fullscreen-active .country-deep-dive');
  assert.ok(menuZ > briefZ, `menu z-index ${menuZ} must exceed fullscreen brief z-index ${briefZ}`);
});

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

describe('map context menu stacking', () => {
  it('paints above the fullscreen map, which is a fixed body child', () => {
    const menuZ = zIndexOf(read('src/styles/map-context-menu.css'), '.map-context-menu');
    const fullscreenMapZ = zIndexOf(read('src/styles/main.css'), '.live-news-fullscreen');
    assert.ok(menuZ > fullscreenMapZ, `menu z-index ${menuZ} must exceed fullscreen map z-index ${fullscreenMapZ}`);
  });
});

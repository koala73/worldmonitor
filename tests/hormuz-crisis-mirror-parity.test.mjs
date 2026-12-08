// Railway's nixpacks-root-scripts seeders package scripts/ only (#3811), so
// seeders import the scripts/shared mirror of shared/hormuz-crisis.js. The two
// must stay byte-identical or the seeders and the edge model date the
// pre-crisis window differently.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('shared/hormuz-crisis.js re-exports the canonical scripts/shared/hormuz-crisis.js', () => {
  const wrapper = readFileSync(new URL('../shared/hormuz-crisis.js', import.meta.url), 'utf8').trim();
  assert.equal(wrapper, "export * from '../scripts/shared/hormuz-crisis.js';");
});

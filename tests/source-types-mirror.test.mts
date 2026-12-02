import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { SOURCE_TYPES } from '../shared/source-provenance.ts';
import { serializeSourceTypes } from '../scripts/sync-source-types.mjs';

// scripts/seed-intelligence-findings.mjs runs on Railway without shared/ or a
// TypeScript loader, so it reads source types from this JSON copy. Regenerate
// with `npm run sync:source-types` (also run by `npm run generate`).
describe('scripts/shared/source-types.json', () => {
  it('matches SOURCE_TYPES in shared/source-provenance.ts', () => {
    const mirror = JSON.parse(readFileSync(new URL('../scripts/shared/source-types.json', import.meta.url), 'utf8'));
    assert.deepEqual(mirror, { ...SOURCE_TYPES });
  });

  it('is byte-identical to what sync:source-types writes', () => {
    const current = readFileSync(new URL('../scripts/shared/source-types.json', import.meta.url), 'utf8');
    assert.equal(current, serializeSourceTypes(SOURCE_TYPES));
  });
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { SOURCE_TYPES } from '../shared/source-provenance.ts';

// scripts/seed-intelligence-findings.mjs runs on Railway without shared/ or a
// TypeScript loader, so it reads source types from this JSON copy. Regenerate:
// node --import tsx -e "import('./shared/source-provenance.ts').then(({SOURCE_TYPES:t})=>require('fs').writeFileSync('scripts/shared/source-types.json',JSON.stringify(Object.fromEntries(Object.keys(t).sort().map(k=>[k,t[k]])),null,2)+'\n'))"
describe('scripts/shared/source-types.json', () => {
  it('matches SOURCE_TYPES in shared/source-provenance.ts', () => {
    const mirror = JSON.parse(readFileSync(new URL('../scripts/shared/source-types.json', import.meta.url), 'utf8'));
    assert.deepEqual(mirror, { ...SOURCE_TYPES });
  });
});

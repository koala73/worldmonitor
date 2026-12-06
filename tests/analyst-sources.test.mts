import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { chipsOnOneLine, parseImageryCredits, sourceChipLabel } from '../src/utils/analyst-sources.ts';
import { SOURCE_LABELS } from '../server/worldmonitor/intelligence/v1/chat-analyst-context.ts';

describe('analyst source chips (#12021)', () => {
  it('gives every source id the server sends a readable name', () => {
    for (const [, id] of SOURCE_LABELS) {
      const label = sourceChipLabel(id);
      if (label === id) assert.ok(['Forecasts', 'Investigations'].includes(id), `${id} has no readable name`);
      // No code-style id ("GasTTF", "COALSPOT", "SPR") reaches the chip.
      assert.doesNotMatch(label, /[a-z][A-Z]|\b[A-Z]{3,}\b/, `${id} → "${label}"`);
    }
  });

  it('shows an unknown id as sent, and never reads the prototype', () => {
    assert.equal(sourceChipLabel('NewFeed'), 'NewFeed');
    assert.equal(sourceChipLabel('constructor'), 'constructor');
  });

  it('fits chips on one line beside a "+N" chip', () => {
    // 300px line, 4px gaps, 30px "+N": 80+4+80+4+80 = 248, plus 4+30 = 282 fits; a fourth does not.
    assert.equal(chipsOnOneLine([80, 80, 80, 80, 80], 300, 4, 30), 3);
    assert.equal(chipsOnOneLine([80, 80, 80], 300, 4, 30), 3, 'all fit: no "+N"');
    assert.equal(chipsOnOneLine([280, 20], 300, 4, 30), 0, 'only the "+N" fits');
    assert.equal(chipsOnOneLine([], 300, 4, 30), 0);
  });
});

describe('analyst imagery credits (#12020)', () => {
  it('keeps every credit the server can send, the orbit credit last', () => {
    // Two countries of eight sites, one scene credit each, then the orbit credit.
    const credits = [...Array.from({ length: 16 }, (_, i) => `Scene credit ${i}`), 'Orbit elements from CelesTrak'];
    assert.deepEqual(parseImageryCredits(credits), credits);
  });

  it('keeps short single-line strings, each once, at most seventeen', () => {
    assert.deepEqual(parseImageryCredits(['Contains modified Copernicus Sentinel data 2026', 'Orbit elements from CelesTrak', 'Orbit elements from CelesTrak']),
      ['Contains modified Copernicus Sentinel data 2026', 'Orbit elements from CelesTrak']);
    assert.deepEqual(parseImageryCredits(['a\nb', 'x'.repeat(161), 7, null, '  ']), ['a b']);
    assert.deepEqual(parseImageryCredits(Array.from({ length: 20 }, (_, i) => String(i))), Array.from({ length: 17 }, (_, i) => String(i)));
    assert.deepEqual(parseImageryCredits('Copernicus'), []);
    assert.deepEqual(parseImageryCredits(undefined), []);
  });
});

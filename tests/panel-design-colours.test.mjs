import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

describe('theme color helpers', () => {
  it('maps a severity token to its darker light-theme text variant', async () => {
    const { semanticText } = await import('../src/utils/theme-colors.ts');
    assert.equal(semanticText('var(--semantic-critical)'), 'var(--semantic-critical-text, var(--semantic-critical))');
    assert.equal(semanticText('var(--semantic-normal)'), 'var(--semantic-normal-text, var(--semantic-normal))');
    assert.equal(semanticText('var(--green)'), 'var(--green-text, var(--green))');
    assert.equal(semanticText('var(--red)'), 'var(--red-text, var(--red))');
    assert.equal(semanticText('var(--yellow)'), 'var(--yellow-text, var(--yellow))');
    for (const v of ['var(--text-dim)', 'var(--semantic-critical-text, var(--semantic-critical))', '#bc8cff']) {
      assert.equal(semanticText(v), v);
    }
  });
});

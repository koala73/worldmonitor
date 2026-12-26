import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  SAFE_PROBES,
  VIOLATION_PROBES,
  scanRepository,
  scanSource,
} from '../scripts/enforce-safe-event-target.mjs';

describe('enforce-safe-event-target AST guard (#12893)', () => {
  for (const [label, probes] of Object.entries(VIOLATION_PROBES)) {
    it(`flags every probe for "${label}"`, () => {
      for (const probe of probes) {
        const hits = scanSource(probe, 'probe.ts');
        assert.ok(
          hits.length >= 1,
          `Expected violation for [${label}] on probe:\n  ${probe}`,
        );
        assert.ok(
          hits.some((h) => h.label === label),
          `Expected label "${label}" on probe:\n  ${probe}\nGot: ${JSON.stringify(hits)}`,
        );
      }
    });
  }

  it('accepts all safe helper and instanceof-Element patterns', () => {
    for (const probe of SAFE_PROBES) {
      const hits = scanSource(probe, 'safe-probe.ts');
      assert.deepEqual(
        hits,
        [],
        `Expected 0 violations on safe probe:\n  ${probe}\nGot: ${JSON.stringify(hits)}`,
      );
    }
  });

  it('finds zero unchecked event.target .closest() calls across src/', () => {
    const violations = scanRepository();
    assert.deepEqual(
      violations,
      [],
      `Found unchecked event.target .closest() call(s):\n${violations
        .map((v) => `  ${v.file}:${v.line} [${v.label}] ${v.snippet}`)
        .join('\n')}`,
    );
  });
});

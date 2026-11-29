import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const VALID_STATUSES = new Set(['active', 'completed', 'aborted']);

const registry = JSON.parse(
  readFileSync(
    new URL('../docs/research/seo-ai-visibility/experiments.json', import.meta.url),
    'utf8',
  ),
);

describe('SEO experiment register and freeze guardrails', () => {
  it('validates schema, required fields, and minimum freeze window', () => {
    assert.equal(registry.schemaVersion, 1);
    assert.match(registry.updatedAt, DATE_PATTERN);
    assert.ok(Array.isArray(registry.experiments) && registry.experiments.length >= 1);
    assert.ok(registry.rules.minFreezeDays >= 14, 'minimum freeze window must be at least 14 days');

    const ids = new Set();
    for (const exp of registry.experiments) {
      assert.ok(typeof exp.id === 'string' && exp.id.length > 0, 'experiment id required');
      assert.ok(!ids.has(exp.id), `duplicate experiment id: ${exp.id}`);
      ids.add(exp.id);
      assert.ok(typeof exp.family === 'string' && exp.family.length > 0, `${exp.id}: family required`);
      assert.ok(VALID_STATUSES.has(exp.status), `${exp.id}: invalid status ${exp.status}`);
      assert.match(exp.shippedAt, DATE_PATTERN, `${exp.id}: shippedAt must be YYYY-MM-DD`);
      assert.match(exp.freezeUntil, DATE_PATTERN, `${exp.id}: freezeUntil must be YYYY-MM-DD`);
      const freezeDays = (Date.parse(exp.freezeUntil) - Date.parse(exp.shippedAt)) / 86_400_000;
      assert.ok(
        freezeDays >= registry.rules.minFreezeDays,
        `${exp.id}: freeze window (${freezeDays}d) is shorter than ${registry.rules.minFreezeDays}d minimum`,
      );
      assert.ok(typeof exp.hypothesis === 'string' && exp.hypothesis.trim().length >= 20, `${exp.id}: hypothesis required`);
      assert.ok(typeof exp.controlFamily === 'string' && exp.controlFamily !== exp.family, `${exp.id}: distinct controlFamily required`);
      assert.ok(typeof exp.primaryMetric === 'string' && exp.primaryMetric.length > 0, `${exp.id}: primaryMetric required`);
      assert.ok(typeof exp.passCriteria === 'string' && exp.passCriteria.trim().length >= 10, `${exp.id}: passCriteria required`);
    }
  });

  it('prevents overlapping active experiments on the same page family', () => {
    const activeByFamily = new Map();
    for (const exp of registry.experiments) {
      if (exp.status !== 'active') continue;
      const list = activeByFamily.get(exp.family) ?? [];
      for (const other of list) {
        const overlaps = !(exp.freezeUntil < other.shippedAt || other.freezeUntil < exp.shippedAt);
        assert.ok(
          !overlaps,
          `overlapping active experiments on family "${exp.family}": ${other.id} (${other.shippedAt}..${other.freezeUntil}) and ${exp.id} (${exp.shippedAt}..${exp.freezeUntil})`,
        );
      }
      list.push(exp);
      activeByFamily.set(exp.family, list);
    }
  });
});

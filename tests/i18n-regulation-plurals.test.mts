/**
 * The AI Regulation panel had one fixed label per count and passed the count as
 * a string, so "1 deadlines" shipped and other languages used one form for every number.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { createI18nEngine } from '../shared/i18n-engine.ts';

function translator(lng: string) {
  const engine = createI18nEngine();
  const bundle = JSON.parse(readFileSync(`src/locales/${lng}.json`, 'utf8')) as Record<string, unknown>;
  engine.init({ lng, fallbackLng: 'en', resources: { [lng]: bundle } });
  return (key: string, count: number) => engine.t(`components.regulation.${key}`, { count });
}

describe('AI Regulation panel counts', () => {
  it('uses the singular for one in English', () => {
    const t = translator('en');
    assert.deepEqual([1, 2, 23].map((n) => t('actionsCount', n)), ['1 action', '2 actions', '23 actions']);
    assert.deepEqual([1, 5].map((n) => t('deadlinesCount', n)), ['1 deadline', '5 deadlines']);
  });

  it('has a separate label for every Arabic plural category', () => {
    const t = translator('ar');
    const label = (key: string, n: number) => t(key, n).replace(String(n), '').trim();
    for (const key of ['actionsCount', 'deadlinesCount']) {
      // one, two, few, many, other
      assert.equal(new Set([1, 2, 3, 11, 100].map((n) => label(key, n))).size, 5, key);
      assert.equal(label(key, 5), label(key, 3), key);
      assert.equal(label(key, 23), label(key, 11), key);
    }
  });

  it('passes the count as a number, which plural selection needs', () => {
    const source = readFileSync('src/components/RegulationPanel.ts', 'utf8');
    const calls = source.match(/t\('components\.regulation\.(?:actions|deadlines)Count', \{[^}]*\}\)/g) ?? [];
    assert.equal(calls.length, 3);
    for (const call of calls) assert.match(call, /\{ count: \w+\.length \}/);
  });
});

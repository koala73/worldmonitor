/**
 * Header findings tooltips and AI Insights focal-point stats used one fixed
 * English noun, so "2 intelligence finding" and "11 news • 1 signals" shipped.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { createI18nEngine } from '../shared/i18n-engine.ts';

const en = JSON.parse(readFileSync('src/locales/en.json', 'utf8')) as Record<string, unknown>;
const enShell = JSON.parse(readFileSync('src/locales/en.shell.json', 'utf8')) as Record<string, unknown>;

function translate(bundle: Record<string, unknown>) {
  const engine = createI18nEngine();
  engine.init({ lng: 'en', fallbackLng: 'en', resources: { en: bundle } });
  return engine.t.bind(engine);
}

describe('intelligence findings and AI Insights signal counts', () => {
  for (const [name, bundle] of [
    ['en.json', en],
    ['en.shell.json', enShell],
  ] as const) {
    it(`${name} pluralizes intelligence findings counts`, () => {
      const t = translate(bundle);
      assert.equal(t('components.intelligenceFindings.count', { count: 1 }), '1 intelligence finding');
      assert.equal(t('components.intelligenceFindings.count', { count: 2 }), '2 intelligence findings');
      assert.equal(t('components.intelligenceFindings.count', { count: 3 }), '3 intelligence findings');
    });

    it(`${name} pluralizes the review-recommended findings label`, () => {
      const t = translate(bundle);
      assert.equal(t('components.intelligenceFindings.reviewRecommended', { count: 1 }), '1 intelligence finding - review recommended');
      assert.equal(t('components.intelligenceFindings.reviewRecommended', { count: 4 }), '4 intelligence findings - review recommended');
    });

    it(`${name} pluralizes AI Insights news • signals counts`, () => {
      const t = translate(bundle);
      assert.equal(
        t('components.insights.newsSignals', { news: 11, count: 1, signals: 1 }),
        '11 news • 1 signal',
      );
      assert.equal(
        t('components.insights.newsSignals', { news: 11, count: 2, signals: 2 }),
        '11 news • 2 signals',
      );
    });
  }
});

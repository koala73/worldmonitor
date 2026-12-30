import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import tiers from '../pro-test/src/generated/tiers.json' with { type: 'json' };
import { answerPricingQuestion } from '../pro-test/src/components/pricing-answers.ts';

test('uses current catalog prices, follows the selected plan and only links to review', () => {
  const catalog = tiers.map(t => t.localeKey === 'proBusiness' ? { ...t, annualPrice: 400 } : t);
  const work = answerPricingQuestion('Can I use Pro for client reports?', catalog);
  assert.match(work.text, /Pro Business/);
  const annual = answerPricingQuestion('How much per year?', catalog, work.plan);
  assert.match(annual.text, /\$400.00/);
  assert.equal(annual.href, '/pro?billing=annual#plan-proBusiness');
  const monthly = answerPricingQuestion('And monthly?', catalog, annual.plan);
  assert.equal(monthly.href, '/pro?billing=monthly#plan-proBusiness');
  assert.match(monthly.text, /\$49.99/);
});

test('distinguishes notifications and OAuth MCP from keyed API access', () => {
  for (const question of ['Can I get Slack alerts?', 'Can I use Claude with MCP?', 'Does Pro support webhooks?']) {
    assert.match(answerPricingQuestion(question, tiers).text, /OAuth MCP/);
  }
  for (const question of ['Does Pro include a REST API key?', 'Python SDK', 'API-managed webhooks']) {
    assert.equal(answerPricingQuestion(question, tiers).href, '/pro?billing=monthly#plan-api');
  }
  assert.equal(answerPricingQuestion('API Business yearly cost?', tiers).href, '/pro?billing=annual#plan-apiBusiness');
});

test('keeps free, enterprise, unavailable and unrelated requests outside the purchase flow', () => {
  assert.equal(answerPricingQuestion('Is there a free Pro trial?', tiers).href, '/dashboard');
  assert.equal(answerPricingQuestion('Enterprise pricing?', tiers).href, '/pro#enterprise-contact');
  assert.equal(answerPricingQuestion('Pro pricing?', []).href, '/pro#pricing');
  const missing = tiers.map(t => ({ ...t, annualProductId: undefined }));
  assert.equal(answerPricingQuestion('Pro annually?', missing).href, '/pro#pricing');
  const unknown = answerPricingQuestion('Give me a stock forecast', tiers);
  assert.match(unknown.text, /pricing/i);
  assert.equal(unknown.href, '/pro#pricing');
});

test('handles buyer questions about discounts, commercial licensing, cancellation and multiple plans', () => {
  assert.match(answerPricingQuestion('How much do I save on annual Pro?', tiers).text, /25%/);
  assert.equal(answerPricingQuestion('Can I use Pro at work?', tiers).plan, 'proBusiness');
  assert.equal(answerPricingQuestion('What does it cost to subscribe to API Business?', tiers).plan, 'apiBusiness');
  assert.match(answerPricingQuestion('Can I cancel my account?', tiers).text, /end of the period/);
  assert.match(answerPricingQuestion('Is Pro free to try?', tiers).text, /Pro trial/);
  assert.match(answerPricingQuestion('Compare Pro and Pro Business', tiers).text, /client work/);
});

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
  assert.equal(annual.href, '/pro?billing=annual&review=proBusiness');
  const monthly = answerPricingQuestion('And monthly?', catalog, annual.plan);
  assert.equal(monthly.href, '/pro?billing=monthly&review=proBusiness');
  assert.match(monthly.text, /\$49.99/);
});

test('billing questions switch to a named plan and otherwise keep the selection', () => {
  const initial = answerPricingQuestion('API Business pricing?', tiers);
  for (const question of ['Can I cancel Pro Business?', 'How do I buy Pro Business?', 'Pro Business monthly or yearly?']) {
    const billing = answerPricingQuestion(question, tiers, initial.plan);
    const annual = answerPricingQuestion('And annually?', tiers, billing.plan);
    assert.equal(annual.href, '/pro?billing=annual&review=proBusiness', question);
    assert.match(annual.text, /Pro Business costs/);
  }
  assert.equal(answerPricingQuestion('How do I subscribe?', tiers, initial.plan).plan, 'apiBusiness');
});

test('upgrades keep the destination for billing while comparisons clear it', () => {
  for (const [source, target, key] of [
    ['API Starter', 'API Business', 'apiBusiness'],
    ['Pro', 'Pro Business', 'proBusiness'],
    ['Free', 'API Starter', 'api'],
  ]) {
    const upgrade = answerPricingQuestion(`Can I upgrade from ${source} to ${target}?`, tiers, 'pro');
    assert.equal(upgrade.plan, key);
    assert.equal(answerPricingQuestion('And annually?', tiers, upgrade.plan).href, '/pro?billing=annual&review=' + key);
    const comparison = answerPricingQuestion(`Compare ${source} and ${target}`, tiers, upgrade.plan);
    assert.equal(comparison.plan, undefined);
    assert.equal(comparison.href, '/pro#pricing');
  }
});

test('neutral replies carry the plan forward until a buyer changes or clears it', () => {
  const initial = answerPricingQuestion('Pro Business pricing?', tiers);
  const unsupported = answerPricingQuestion('Give me a stock forecast', tiers, initial.plan);
  assert.equal(unsupported.href, '/pro#pricing');
  const annual = answerPricingQuestion('And annually?', tiers, unsupported.plan);
  assert.equal(annual.href, '/pro?billing=annual&review=proBusiness');
  const switched = answerPricingQuestion('Can I cancel Pro?', tiers, annual.plan);
  assert.equal(switched.plan, 'pro');
  for (const question of ['Free pricing?', 'Enterprise pricing?', 'Compare Pro and API Starter']) {
    assert.equal(answerPricingQuestion(question, tiers, initial.plan).plan, undefined, question);
  }
});

test('capability follow-ups retain compatible plans and allow explicit switches', () => {
  const api = answerPricingQuestion('API Business pricing?', tiers);
  const sdk = answerPricingQuestion('Does it include Python SDK access?', tiers, api.plan);
  assert.equal(sdk.href, '/pro?billing=monthly&review=apiBusiness');
  assert.match(sdk.text, /API Business costs.*API Business includes REST keys and the Python SDK/);
  assert.equal(answerPricingQuestion('API Starter pricing?', tiers, sdk.plan).plan, 'api');
  assert.match(answerPricingQuestion('Does it include WM Analyst?', tiers, sdk.plan).text, /API Business costs.*WM Analyst/);

  const work = answerPricingQuestion('Pro Business pricing?', tiers);
  const analyst = answerPricingQuestion('Does it include WM Analyst?', tiers, work.plan);
  assert.equal(analyst.href, '/pro?billing=monthly&review=proBusiness');
  assert.match(analyst.text, /Pro Business costs.*Pro Business includes WM Analyst/);
  assert.equal(answerPricingQuestion('Pro pricing?', tiers, analyst.plan).plan, 'pro');
  assert.equal(answerPricingQuestion('Does it include Python SDK access?', tiers, work.plan).plan, 'api');
});

test('distinguishes notifications and OAuth MCP from keyed API access', () => {
  for (const question of ['Can I get Slack alerts?', 'Can I use Claude with MCP?', 'Does Pro support webhooks?']) {
    assert.match(answerPricingQuestion(question, tiers).text, /OAuth MCP/);
  }
  for (const question of ['Does Pro include a REST API key?', 'Python SDK', 'API-managed webhooks']) {
    assert.equal(answerPricingQuestion(question, tiers).href, '/pro?billing=monthly&review=api');
  }
  assert.equal(answerPricingQuestion('API Business yearly cost?', tiers).href, '/pro?billing=annual&review=apiBusiness');
});

test('compatible usage descriptions keep the named plan and its review link', () => {
  for (const [question, name, key] of [
    ['Pro Business pricing for personal use?', 'Pro Business', 'proBusiness'],
    ['API Starter pricing for internal company tools?', 'API Starter', 'api'],
    ['Can I use API Starter at work?', 'API Starter', 'api'],
    ['API Business pricing for personal use?', 'API Business', 'apiBusiness'],
  ]) {
    const answer = answerPricingQuestion(question, tiers, 'proBusiness');
    assert.equal(answer.href, '/pro?billing=monthly&review=' + key);
    assert.ok(answer.text.startsWith(name + ' costs'), answer.text);
    assert.equal(answerPricingQuestion('And annually?', tiers, answer.plan).href, '/pro?billing=annual&review=' + key);
  }
});

test('compares both named plans even when an API or an integration is mentioned', () => {
  for (const [question, first, second] of [
    ['Is Pro cheaper than Pro Business?', 'Pro costs', 'Pro Business costs'],
    ['Is Free cheaper than Pro?', 'free dashboard', 'Pro costs'],
    ['How much are Free and Pro Business?', 'free dashboard costs $0', 'Pro Business costs $49.99'],
    ['API Starter & Free pricing?', 'API Starter costs $99.99', 'free dashboard costs $0'],
    ['Is Pro Business cheaper than Enterprise?', 'Pro Business costs', 'Enterprise has custom pricing'],
    ['Can I try Free or Pro Business?', 'free dashboard', 'Pro Business costs'],
    ['Can I try Pro Business or Free?', 'Pro Business costs', 'free dashboard'],
    ['Can I try the Free plan or Pro?', 'free dashboard', 'Pro costs'],
    ['Pro and Pro Business pricing', 'Pro costs', 'Pro Business costs'],
    ['Compare Pro and API Business', 'Pro costs $39.99', 'API Business costs $299.99'],
    ['API Starter vs Pro Business for Slack', 'API Starter costs $99.99', 'Pro Business costs $49.99'],
    ['Difference between API Starter and API Business?', 'API Starter costs', 'API Business costs'],
  ]) {
    const answer = answerPricingQuestion(question, tiers);
    assert.equal(answer.href, '/pro#pricing');
    assert.equal(answer.plan, undefined, question);
    assert.ok(answer.text.includes(first) && answer.text.includes(second), answer.text);
  }
  assert.equal(answerPricingQuestion('Which plan includes REST API keys?', tiers).plan, 'api');
  assert.equal(answerPricingQuestion('Enterprise with Pro', tiers).href, '/pro#enterprise-contact');
  assert.equal(answerPricingQuestion('Free and Enterprise pricing?', tiers).href, '/pro#enterprise-contact');
  assert.equal(answerPricingQuestion('Do Pro and Pro Business include SSO?', tiers).href, '/pro#enterprise-contact');
  assert.match(answerPricingQuestion('Can I cancel Pro and Pro Business?', tiers).text, /end of the period/);
});

test('free trial wording keeps the paid tier for the next billing question', () => {
  const initial = answerPricingQuestion('Pro Business pricing?', tiers);
  for (const q of [
    'Does Pro Business have a free trial?', 'Is there a free trial?', 'Can I try it free?',
    'Do you have free trials?', 'Are there free demos?', 'Does Pro Business have free trials or demos?',
    'Is there a free trial or demo?', 'Does Pro Business have a free trial or demo?',
  ]) {
    const trial = answerPricingQuestion(q, tiers, initial.plan);
    assert.match(trial.text, /Pro Business trial/);
    assert.equal(trial.href, '/dashboard');
    assert.equal(answerPricingQuestion('And annually?', tiers, trial.plan).href, '/pro?billing=annual&review=proBusiness');
  }
  assert.equal(answerPricingQuestion('Compare Free and Pro', tiers, initial.plan).plan, undefined);
  assert.match(answerPricingQuestion('Free or Pro?', tiers, initial.plan).text, /free dashboard.*Pro costs/i);
  const free = answerPricingQuestion('Can I try the Free dashboard?', tiers, initial.plan);
  assert.equal(free.href, '/dashboard');
  assert.equal(free.plan, undefined);
});

test('feature summaries use the named plan without answering unrelated questions', () => {
  for (const name of ['Pro', 'Pro Business', 'API Starter', 'API Business']) {
    const shortcut = answerPricingQuestion(name + '?', tiers);
    assert.ok(shortcut.href.startsWith('/pro?billing=monthly&review='), name);
    assert.equal(shortcut.plan, tiers.find(t => t.name === name)?.localeKey);
    for (const q of [`What does ${name} include?`, `What's included with ${name}?`, `${name} features`]) {
      assert.deepEqual(answerPricingQuestion(q, tiers, 'api'), shortcut, q);
    }
    for (const q of ['Give me a stock forecast with ' + name, 'Does ' + name + ' offer refunds?', 'Does ' + name + ' include refunds?']) {
      assert.equal(answerPricingQuestion(q, tiers).href, '/pro#pricing', q);
    }
  }
});

test('key questions explain paid API access and keep the named tier for follow-ups', () => {
  assert.match(answerPricingQuestion('Are REST API keys free?', tiers).text, /REST keys require a paid plan.*API Starter/);
  for (const [name, key] of [['API Starter', 'api'], ['API Business', 'apiBusiness']]) {
    const access = answerPricingQuestion(`Does ${name} include keys?`, tiers, 'proBusiness');
    assert.equal(access.href, '/pro?billing=monthly&review=' + key);
    assert.ok(access.text.includes(name + ' includes REST keys'), access.text);
    assert.equal(answerPricingQuestion('And annually?', tiers, access.plan).href, '/pro?billing=annual&review=' + key);
    const answer = answerPricingQuestion(`Are ${name} keys free?`, tiers, 'proBusiness');
    assert.equal(answer.href, '/pro#pricing');
    assert.match(answer.text, /REST keys require a paid plan/);
    assert.ok(answer.text.includes(name), answer.text);
    assert.equal(answerPricingQuestion('And annually?', tiers, answer.plan).href, '/pro?billing=annual&review=' + key);
    assert.ok(answerPricingQuestion(`Is there a free ${name} trial?`, tiers).text.includes(name + ' trial'));
    assert.equal(answerPricingQuestion(`Are ${name} keys free and available now?`, tiers).plan, key);
  }
});

test('answers free-account limits and commercial licensing before offering the dashboard', () => {
  const paid = answerPricingQuestion('What license does Pro Business include?', tiers, 'api');
  assert.match(paid.text, /Pro Business costs.*commercial license/);
  assert.equal(paid.href, '/pro?billing=monthly&review=proBusiness');
  const mcp = answerPricingQuestion('Can I use MCP with Claude on the free plan?', tiers);
  assert.match(mcp.text, /free account.*5 cached MCP calls a day/i);
  const license = answerPricingQuestion('Can I use the free plan commercially?', tiers);
  assert.match(license.text, /Pro Business.*commercial license/);
  assert.equal(license.href, '/pro#pricing');
  assert.equal(answerPricingQuestion('Is Slack free?', tiers).href, '/pro#pricing');
});

test('never preselects a rejected or ambiguous billing period', () => {
  assert.equal(answerPricingQuestion('Can I pay by month instead of annual?', tiers, 'proBusiness').href,
    '/pro?billing=monthly&review=proBusiness');
  assert.equal(answerPricingQuestion('Annually, not monthly', tiers).href, '/pro?billing=annual&review=pro');
  for (const question of ['Monthly or yearly?', 'I do not want annual billing']) {
    assert.equal(answerPricingQuestion(question, tiers).href, '/pro#pricing');
  }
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
  assert.match(answerPricingQuestion('How much do I save on annual Pro?', tiers).text, /50%/);
  assert.equal(answerPricingQuestion('Can I use Pro at work?', tiers).plan, 'proBusiness');
  assert.equal(answerPricingQuestion('What does it cost to subscribe to API Business?', tiers).plan, 'apiBusiness');
  assert.match(answerPricingQuestion('Can I cancel my account?', tiers).text, /end of the period/);
  assert.match(answerPricingQuestion('Is Pro free to try?', tiers).text, /Pro trial/);
  assert.match(answerPricingQuestion('Compare Pro and Pro Business', tiers).text, /client work/);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { proPricePreview } from './_pro-price-preview.js';
import catalog from './product-catalog.js';
import tiers from '../pro-test/src/generated/tiers.json' with { type: 'json' };

const pro = tiers.find(tier => tier.localeKey === 'pro');
const monthly = pro.monthlyProductId;
const annual = pro.annualProductId;
const request = (country, id = monthly) => new Request(
  `https://www.worldmonitor.app/api/product-catalog?preview=${id}&country=FR`,
  { headers: { 'x-vercel-ip-country': country, 'cf-ipcountry': 'FR' } },
);

function fixture(t, override = {}) {
  const original = process.env.DODO_API_KEY;
  process.env.DODO_API_KEY = 'fixture';
  t.after(() => {
    if (original === undefined) delete process.env.DODO_API_KEY;
    else process.env.DODO_API_KEY = original;
  });
  return t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { product_cart, billing_address } = JSON.parse(options.body);
    return Response.json({
      product_cart: [{ ...product_cart[0], currency: 'EUR', is_subscription: true }],
      billing_country: billing_address.country,
      currency: 'EUR',
      current_breakup: { total_amount: 4759, tax: 760, discount: 0 },
      ...override,
    });
  });
}

test('only previews the selected Pro product and trusted country, coalescing identical requests', async t => {
  const provider = fixture(t);
  const limit = t.mock.fn(async () => null);
  const load = (country, id) => proPricePreview(request(country), id, limit);
  const [quote] = await Promise.all([load('DE', monthly), load('DE', monthly)]);
  assert.deepEqual(quote, { productId: monthly, billing: 'monthly', country: 'DE', currency: 'EUR', total: 4759, tax: 760 });
  assert.deepEqual(await load('DE', monthly), quote);
  assert.equal(provider.mock.callCount(), 1);
  const [url, options] = provider.mock.calls[0].arguments;
  assert.match(url, /^https:\/\/(live|test)\.dodopayments\.com\/checkouts\/preview$/);
  assert.equal(options.method, 'POST');
  assert.deepEqual(JSON.parse(options.body), {
    product_cart: [{ product_id: monthly, quantity: 1 }], billing_address: { country: 'DE' },
  });
  assert.equal((await load('DE', annual)).billing, 'annual');
  assert.equal((await load('IT', monthly)).country, 'IT');
  assert.equal(provider.mock.callCount(), 3);
  assert.equal(limit.mock.callCount(), 3);
  assert.equal(limit.mock.calls[0].arguments[2].failClosed, true);
  const response = await catalog(request('DE'));
  assert.match(response.headers.get('cache-control'), /private, no-store/);
  assert.deepEqual(await response.json(), quote);
});

test('invalid geography, another tier and rate denial never reach Dodo', async t => {
  const provider = fixture(t);
  const limit = t.mock.fn(async () => new Response(null, { status: 429 }));
  assert.equal(await proPricePreview(request('XX'), monthly, limit), null);
  assert.equal(await proPricePreview(request('GB'), tiers.find(tier => tier.localeKey === 'proBusiness').monthlyProductId, limit), null);
  assert.equal(await proPricePreview(request('GB'), monthly, limit), null);
  assert.equal(limit.mock.callCount(), 1);
  assert.equal(provider.mock.callCount(), 0);
});

for (const [name, override] of Object.entries({
  discount: { current_breakup: { total_amount: 100, tax: 0, discount: 50 } },
  unknownTax: { current_breakup: { total_amount: 100, discount: 0 } },
  wrongCountry: { billing_country: 'CA' },
  wrongProduct: { product_cart: [{ product_id: annual, currency: 'EUR', quantity: 1, is_subscription: true }] },
})) {
  test(`omit an unreliable estimate: ${name}`, async t => {
    const provider = fixture(t, override);
    assert.equal(await proPricePreview(request('BE'), monthly, async () => null), null);
    assert.equal(provider.mock.callCount(), 1);
  });
}

test('a provider failure leaves USD pricing available and permits recovery', async t => {
  const provider = fixture(t);
  provider.mock.mockImplementationOnce(async () => { throw new Error('timeout'); });
  const load = () => proPricePreview(request('ES'), monthly, async () => null);
  assert.equal(await load(), null);
  assert.equal((await load()).total, 4759);
  assert.equal(provider.mock.callCount(), 2);
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveCheckoutProduct } from '../pro-test/src/components/pricing-billing-mode.ts';

describe('resolveCheckoutProduct', () => {
  const proLike = { monthlyProductId: 'pdt_month', annualProductId: 'pdt_year' };
  const businessLike = { monthlyProductId: 'pdt_month_only' };

  it('annual mode with an annual product resolves annual, no note', () => {
    assert.deepEqual(resolveCheckoutProduct(proLike, 'annual'), {
      productId: 'pdt_year',
      billedMonthlyOnly: false,
    });
  });

  it('annual mode on a monthly-only tier resolves monthly WITH the explicit note flag', () => {
    assert.deepEqual(resolveCheckoutProduct(businessLike, 'annual'), {
      productId: 'pdt_month_only',
      billedMonthlyOnly: true,
    });
  });

  it('monthly mode never sets the note flag', () => {
    assert.deepEqual(resolveCheckoutProduct(proLike, 'monthly'), {
      productId: 'pdt_month',
      billedMonthlyOnly: false,
    });
    assert.deepEqual(resolveCheckoutProduct(businessLike, 'monthly'), {
      productId: 'pdt_month_only',
      billedMonthlyOnly: false,
    });
  });

  it('non-purchasable tiers (free/enterprise) resolve to null', () => {
    assert.equal(resolveCheckoutProduct({}, 'annual'), null);
    assert.equal(resolveCheckoutProduct({}, 'monthly'), null);
  });
});

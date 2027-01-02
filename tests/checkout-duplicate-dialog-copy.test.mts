import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildDuplicateSubscriptionBody } from '../src/services/checkout-duplicate-dialog.ts';

describe('buildDuplicateSubscriptionBody', () => {
  it('interpolates the active plan display name in generic same-family duplicates', () => {
    const body = buildDuplicateSubscriptionBody({ planDisplayName: 'Pro Monthly' });
    assert.ok(body.includes('Pro Monthly'));
    assert.equal(
      body,
      buildDuplicateSubscriptionBody({ planDisplayName: 'Pro Monthly', isProBusinessUpgrade: false }),
    );
  });

  it('produces guided cancel-and-rebuy upgrade instructions for a Pro Business upgrade', () => {
    const generic = buildDuplicateSubscriptionBody({
      planDisplayName: 'Pro Annual',
      isProBusinessUpgrade: false,
    });
    const upgrade = buildDuplicateSubscriptionBody({
      planDisplayName: 'Pro Annual',
      isProBusinessUpgrade: true,
    });
    assert.ok(upgrade.includes('Pro Annual'));
    assert.notEqual(upgrade, generic);
    assert.match(upgrade, /cancel/i);
    assert.match(upgrade, /billing portal/i);
    assert.match(upgrade, /Pro Business/i);
    assert.match(upgrade, /paid|billing cycle/i);
  });

  it('gives paused-subscription payment-recovery guidance precedence over isProBusinessUpgrade', () => {
    const genericActive = buildDuplicateSubscriptionBody({
      planDisplayName: 'Pro Annual',
    });
    const pausedOnly = buildDuplicateSubscriptionBody({
      planDisplayName: 'Pro Annual',
      paused: true,
    });
    const pausedWithUpgrade = buildDuplicateSubscriptionBody({
      planDisplayName: 'Pro Annual',
      paused: true,
      isProBusinessUpgrade: true,
    });
    const activeUpgrade = buildDuplicateSubscriptionBody({
      planDisplayName: 'Pro Annual',
      paused: false,
      isProBusinessUpgrade: true,
    });
    assert.ok(pausedWithUpgrade.trim().length > 0);
    assert.ok(pausedWithUpgrade.includes('Pro Annual'));
    assert.match(pausedWithUpgrade, /payment|billing/i);
    assert.equal(pausedWithUpgrade, pausedOnly);
    assert.notEqual(pausedWithUpgrade, genericActive);
    assert.notEqual(pausedWithUpgrade, activeUpgrade);
  });
});

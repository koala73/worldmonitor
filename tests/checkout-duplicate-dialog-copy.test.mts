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

  it('produces distinct guidance for a Pro Business upgrade than for a generic duplicate', () => {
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
  });

  it('gives paused-subscription guidance precedence over isProBusinessUpgrade', () => {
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
    assert.equal(pausedWithUpgrade, pausedOnly);
    assert.notEqual(pausedWithUpgrade, genericActive);
    assert.notEqual(pausedWithUpgrade, activeUpgrade);
  });
});

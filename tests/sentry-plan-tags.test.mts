/**
 * Sentry events carry the viewer's plan (`plan`, `paid` tags), so an issue's tag breakdown shows whether paying
 * users hit it. The tags come from the entitlement snapshot and follow sign-in and sign-out.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  _resetSentryDeferStateForTests,
  _setSentryLoaderForTests,
  scheduleSentryInit,
} from '../src/bootstrap/sentry-defer';
import { isEntitlementActive, resetEntitlementState, type EntitlementState } from '../src/services/entitlements';
import { sentryPlanTags } from '../src/services/sentry-plan-tags';

const NOW = Date.parse('2026-12-04T12:00:00Z');
const snapshot = (planKey: string, validUntil: number) => ({ planKey, validUntil, features: { tier: planKey === 'free' ? 0 : 1 } }) as unknown as EntitlementState;

describe('Sentry plan tags', () => {
  // Entitlements reduces each snapshot with isEntitlementActive before recording it, so these pair the two.
  const reduce = (state: EntitlementState) => ({ planKey: state.planKey, paid: isEntitlementActive(state, NOW) });

  it('names the plan and whether it is an active paid plan', () => {
    assert.deepEqual(sentryPlanTags(reduce(snapshot('pro_monthly', NOW + 86_400_000)), true), { plan: 'pro_monthly', paid: 'yes' });
    assert.deepEqual(sentryPlanTags(reduce(snapshot('api_starter', NOW + 1)), true), { plan: 'api_starter', paid: 'yes' });
    assert.deepEqual(sentryPlanTags(reduce(snapshot('free', NOW + 86_400_000)), true), { plan: 'free', paid: 'no' });
  });

  it('marks an expired paid plan as not paid', () => {
    assert.deepEqual(sentryPlanTags(reduce(snapshot('pro_annual', NOW - 1)), true), { plan: 'pro_annual', paid: 'no' });
  });

  it('separates signed-out viewers from a signed-in account whose snapshot has not arrived', () => {
    assert.deepEqual(sentryPlanTags(null, false), { plan: 'anonymous', paid: 'no' });
    assert.deepEqual(sentryPlanTags(null, true), { plan: 'unknown', paid: 'unknown' });
  });

  it('sets the tags on the Sentry SDK when the entitlement state changes', async () => {
    _resetSentryDeferStateForTests();
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const previousSetTimeout = Object.getOwnPropertyDescriptor(globalThis, 'setTimeout');
    const tagged: Array<Record<string, string>> = [];
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener() {}, removeEventListener() {} } });
    Object.defineProperty(globalThis, 'setTimeout', { configurable: true, value: (cb: () => void) => { cb(); return 1; } });
    _setSentryLoaderForTests(async () => ({ setTags: (tags: Record<string, string>) => tagged.push(tags) }) as never);
    try {
      resetEntitlementState(); // queued before the SDK loads
      await scheduleSentryInit();
      assert.deepEqual(tagged, [{ plan: 'anonymous', paid: 'no' }]);
      resetEntitlementState(); // applied directly once loaded
      assert.equal(tagged.length, 2);
    } finally {
      _resetSentryDeferStateForTests();
      if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
      else Reflect.deleteProperty(globalThis, 'window');
      if (previousSetTimeout) Object.defineProperty(globalThis, 'setTimeout', previousSetTimeout);
    }
  });
});

/**
 * Sentry events carry the viewer's plan (`plan`, `paid` tags), so an issue's tag breakdown shows whether paying
 * users hit it. One event processor reads the current plan as each event is sent.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  _resetSentryDeferStateForTests,
  _setSentryLoaderForTests,
  scheduleSentryInit,
} from '../src/bootstrap/sentry-defer';
import { isEntitlementActive, resetEntitlementState, type EntitlementState } from '../src/services/entitlements';
import { _resetSentryPlanTagsForTests, recordSentryPlan, sentryPlanTags, tagSentryPlan } from '../src/services/sentry-plan-tags';

const NOW = Date.parse('2026-12-04T12:00:00Z');
const snapshot = (planKey: string, validUntil: number) => ({ planKey, validUntil, features: { tier: planKey === 'free' ? 0 : 1 } }) as unknown as EntitlementState;
// What entitlements records for a snapshot.
const reduce = (state: EntitlementState) => ({ planKey: state.planKey, isPaid: (now: number) => isEntitlementActive(state, now) });

type Processor = (event: { tags?: Record<string, unknown> }) => { tags?: Record<string, unknown> };

/** Loads a fake SDK through the real deferred queue and returns the processors registered with it. */
async function withFakeSentry(run: (processors: Processor[]) => Promise<void> | void): Promise<void> {
  _resetSentryDeferStateForTests();
  _resetSentryPlanTagsForTests();
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousSetTimeout = Object.getOwnPropertyDescriptor(globalThis, 'setTimeout');
  const processors: Processor[] = [];
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener() {}, removeEventListener() {} } });
  Object.defineProperty(globalThis, 'setTimeout', { configurable: true, value: (cb: () => void) => { cb(); return 1; } });
  _setSentryLoaderForTests(async () => ({ addEventProcessor: (p: Processor) => processors.push(p) }) as never);
  try {
    await run(processors);
  } finally {
    _resetSentryDeferStateForTests();
    _resetSentryPlanTagsForTests();
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else Reflect.deleteProperty(globalThis, 'window');
    if (previousSetTimeout) Object.defineProperty(globalThis, 'setTimeout', previousSetTimeout);
  }
}

describe('Sentry plan tags', () => {
  it('names the plan and whether it is an active paid plan', () => {
    assert.deepEqual(sentryPlanTags(reduce(snapshot('pro_monthly', NOW + 86_400_000)), true, NOW), { plan: 'pro_monthly', paid: 'yes' });
    assert.deepEqual(sentryPlanTags(reduce(snapshot('api_starter', NOW + 1)), true, NOW), { plan: 'api_starter', paid: 'yes' });
    assert.deepEqual(sentryPlanTags(reduce(snapshot('free', NOW + 86_400_000)), true, NOW), { plan: 'free', paid: 'no' });
    assert.deepEqual(sentryPlanTags(reduce(snapshot('pro_annual', NOW - 1)), true, NOW), { plan: 'pro_annual', paid: 'no' });
  });

  it('separates signed-out viewers from a signed-in account whose snapshot has not arrived', () => {
    assert.deepEqual(sentryPlanTags(null, false, NOW), { plan: 'anonymous', paid: 'no' });
    assert.deepEqual(sentryPlanTags(null, true, NOW), { plan: 'unknown', paid: 'unknown' });
  });

  it('tags events through the SDK once an entitlement change has been recorded', async () => {
    await withFakeSentry(async (processors) => {
      resetEntitlementState(); // before the SDK loads
      await scheduleSentryInit();
      assert.equal(processors.length, 1);
      const event = processors[0]!({ tags: { kind: 'boot_failure' } });
      assert.deepEqual(event.tags, { kind: 'boot_failure', plan: 'anonymous', paid: 'no' });
    });
  });

  it('registers one processor however often auth or entitlements change, so the pre-init queue keeps its reports', async () => {
    await withFakeSentry(async (processors) => {
      for (let i = 0; i < 100; i += 1) tagSentryPlan();
      resetEntitlementState();
      await scheduleSentryInit();
      assert.equal(processors.length, 1);
    });
  });

  it('reads the plan when each event is sent, so a plan that expires on an open tab stops counting as paid', async () => {
    await withFakeSentry(async (processors) => {
      const expiresAt = Date.now() + 50;
      recordSentryPlan(reduce(snapshot('pro_monthly', expiresAt)));
      await scheduleSentryInit();
      assert.equal(processors[0]!({}).tags?.paid, 'yes');
      while (Date.now() <= expiresAt) await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(processors[0]!({}).tags, { plan: 'pro_monthly', paid: 'no' });
    });
  });
});

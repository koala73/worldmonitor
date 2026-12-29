/**
 * Sentry events carry the viewer's plan (`plan`, `paid` tags), so an issue's tag breakdown shows whether paying
 * users hit it. One event processor reads the current plan as each event is sent, and main.ts registers it ahead
 * of any report queued before Sentry loaded.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  _resetSentryDeferStateForTests,
  _setSentryLoaderForTests,
  addSentryEventProcessor,
  enqueueSentryCall,
  scheduleSentryInit,
} from '../src/bootstrap/sentry-defer';
import { isEntitlementActive, resetEntitlementState, type EntitlementState } from '../src/services/entitlements';
import {
  _resetSentryPlanTagsForTests,
  recordSentryAuth,
  recordSentryPlan,
  sentryPlanTags,
  tagEventWithPlan,
} from '../src/services/sentry-plan-tags';

const NOW = Date.parse('2026-12-04T12:00:00Z');
const snapshot = (planKey: string, validUntil: number) => ({ planKey, validUntil, features: { tier: planKey === 'free' ? 0 : 1 } }) as unknown as EntitlementState;
// What entitlements records for a snapshot.
const reduce = (state: EntitlementState) => ({ planKey: state.planKey, isPaid: (now: number) => isEntitlementActive(state, now) });

type SentryEvent = { message?: string; tags?: Record<string, unknown> };
type Processor = (event: SentryEvent) => SentryEvent;

/**
 * Loads a fake SDK through the real deferred queue. It applies registered processors to captured messages, as
 * the SDK does, so a test sees the tags each report is sent with.
 */
async function withFakeSentry(run: (sent: SentryEvent[], processors: Processor[]) => Promise<void> | void): Promise<void> {
  _resetSentryDeferStateForTests();
  _resetSentryPlanTagsForTests();
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousSetTimeout = Object.getOwnPropertyDescriptor(globalThis, 'setTimeout');
  const processors: Processor[] = [];
  const sent: SentryEvent[] = [];
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener() {}, removeEventListener() {} } });
  Object.defineProperty(globalThis, 'setTimeout', { configurable: true, value: (cb: () => void) => { cb(); return 1; } });
  _setSentryLoaderForTests(async () => ({
    addEventProcessor: (p: Processor) => processors.push(p),
    captureMessage: (message: string) => sent.push(processors.reduce<SentryEvent>((event, p) => p(event), { message })),
  }) as never);
  try {
    addSentryEventProcessor(tagEventWithPlan); // as main.ts does at boot
    await run(sent, processors);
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

  it('says unknown while auth loads or a signed-in snapshot is pending, and anonymous once signed out', () => {
    assert.deepEqual(sentryPlanTags(null, null, NOW), { plan: 'unknown', paid: 'unknown' });
    assert.deepEqual(sentryPlanTags(null, true, NOW), { plan: 'unknown', paid: 'unknown' });
    assert.deepEqual(sentryPlanTags(null, false, NOW), { plan: 'anonymous', paid: 'no' });
  });

  it('tags a report queued before Sentry loaded with the plan known when it is sent', async () => {
    await withFakeSentry(async (sent) => {
      enqueueSentryCall((s) => s.captureMessage('csp violation')); // queued before auth settles
      recordSentryAuth('user_a');
      recordSentryPlan(reduce(snapshot('pro_monthly', Date.now() + 86_400_000)));
      await scheduleSentryInit();
      assert.deepEqual(sent, [{ message: 'csp violation', tags: { plan: 'pro_monthly', paid: 'yes' } }]);
    });
  });

  it('follows sign-out through the entitlement reset', async () => {
    await withFakeSentry(async (sent) => {
      await scheduleSentryInit();
      recordSentryAuth(null);
      resetEntitlementState();
      enqueueSentryCall((s) => s.captureMessage('after sign-out'));
      assert.deepEqual(sent.at(-1)?.tags, { plan: 'anonymous', paid: 'no' });
    });
  });

  it('registers one processor however often auth or entitlements change, so the pre-init queue keeps its reports', async () => {
    await withFakeSentry(async (_sent, processors) => {
      for (let i = 0; i < 100; i += 1) { recordSentryAuth(i % 2 === 0 ? 'user_a' : null); resetEntitlementState(); }
      await scheduleSentryInit();
      assert.equal(processors.length, 1);
    });
  });

  it('drops the previous account\'s plan on sign-out or an account switch, before entitlements resets', async () => {
    await withFakeSentry(async (_sent, processors) => {
      await scheduleSentryInit();
      recordSentryAuth('user_a');
      recordSentryPlan(reduce(snapshot('pro_monthly', Date.now() + 86_400_000)));
      recordSentryAuth('user_a'); // a repeat read of the same session keeps the plan
      assert.deepEqual(processors[0]!({}).tags, { plan: 'pro_monthly', paid: 'yes' });
      recordSentryAuth(null);
      assert.deepEqual(processors[0]!({}).tags, { plan: 'anonymous', paid: 'no' });
      recordSentryAuth('user_a');
      recordSentryPlan(reduce(snapshot('pro_monthly', Date.now() + 86_400_000)));
      recordSentryAuth('user_b');
      assert.deepEqual(processors[0]!({}).tags, { plan: 'unknown', paid: 'unknown' });
    });
  });

  it('reads the plan when each event is sent, so a plan that expires on an open tab stops counting as paid', async () => {
    const realNow = Date.now;
    let clock = NOW;
    Date.now = () => clock;
    try {
      await withFakeSentry(async (_sent, processors) => {
        recordSentryAuth('user_a');
        recordSentryPlan(reduce(snapshot('pro_monthly', NOW + 60_000)));
        await scheduleSentryInit();
        assert.equal(processors[0]!({}).tags?.paid, 'yes');
        clock = NOW + 60_001;
        assert.deepEqual(processors[0]!({}).tags, { plan: 'pro_monthly', paid: 'no' });
      });
    } finally {
      Date.now = realNow;
    }
  });
});

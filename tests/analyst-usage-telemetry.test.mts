import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, afterEach, describe, it } from 'node:test';

import { createChatAnalystPanelHarness } from './helpers/chat-analyst-panel-harness.mjs';

const analyticsSrc = readFileSync(new URL('../src/services/analytics.ts', import.meta.url), 'utf8');
const analyticsMod = await import('../src/services/analytics.ts') as Record<string, unknown>;
const harness = await createChatAnalystPanelHarness();

after(() => {
  harness.cleanup();
});

describe('WM Analyst telemetry registry and bucketing (#11508)', () => {
  it('registers analyst-question-sent and analyst-entry-click in the analytics event catalog', () => {
    assert.ok(analyticsSrc.includes("'analyst-question-sent': true"), 'analyst-question-sent missing from catalog');
    assert.ok(analyticsSrc.includes("'analyst-entry-click': true"), 'analyst-entry-click missing from catalog');
  });

  it('buckets account tiers into a closed privacy-safe vocabulary', () => {
    const bucketAnalystTier = analyticsMod.bucketAnalystTier as (input: {
      planKey?: string | null;
      accessGrant?: string | null;
      hasUser?: boolean;
    }) => string;
    assert.equal(typeof bucketAnalystTier, 'function');

    assert.equal(bucketAnalystTier({ planKey: 'enterprise_annual', hasUser: true }), 'enterprise');
    assert.equal(bucketAnalystTier({ planKey: 'pro_business_monthly', hasUser: true }), 'business');
    assert.equal(bucketAnalystTier({ planKey: 'api_business', hasUser: true }), 'business');
    assert.equal(bucketAnalystTier({ planKey: 'pro_monthly', hasUser: true }), 'pro');
    assert.equal(bucketAnalystTier({ planKey: null, accessGrant: 'api_key', hasUser: false }), 'api_key');
    assert.equal(bucketAnalystTier({ planKey: null, accessGrant: 'self_host_key', hasUser: false }), 'self_host');
    assert.equal(bucketAnalystTier({ planKey: null, accessGrant: 'pro_user', hasUser: true }), 'pro');
    assert.equal(bucketAnalystTier({ planKey: null, accessGrant: 'auth_role', hasUser: true }), 'pro');
    assert.equal(bucketAnalystTier({ planKey: null, accessGrant: 'none', hasUser: true }), 'free');
    assert.equal(bucketAnalystTier({ planKey: null, accessGrant: 'none', hasUser: false }), 'anonymous');
    assert.equal(bucketAnalystTier({ planKey: 'pro_monthly', accessGrant: 'none', hasUser: true }), 'free');
    assert.equal(bucketAnalystTier({ planKey: 'enterprise_annual', accessGrant: 'none', hasUser: false }), 'anonymous');
    assert.equal(bucketAnalystTier({ planKey: 'custom-unmapped-tier', accessGrant: 'none', hasUser: false }), 'anonymous');
  });

  it('emits only closed-vocabulary fields for question-sent and entry-click events', () => {
    const trackAnalystQuestionSent = analyticsMod.trackAnalystQuestionSent as (tier: string) => void;
    const trackAnalystEntryClick = analyticsMod.trackAnalystEntryClick as (props: {
      surface: string;
      angle: string;
      tier: string;
    }) => void;
    assert.equal(typeof trackAnalystQuestionSent, 'function');
    assert.equal(typeof trackAnalystEntryClick, 'function');

    const calls: Array<{ event: string; data?: Record<string, unknown> }> = [];
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        umami: {
          track: (event: string, data?: Record<string, unknown>) => calls.push({ event, data }),
        },
      },
    });

    try {
      trackAnalystQuestionSent('pro');
      trackAnalystQuestionSent('what-happened-in-tehran');
      trackAnalystEntryClick({ surface: 'floating-hud', angle: 'situation', tier: 'free' });
      trackAnalystEntryClick({ surface: 'bad-surface', angle: 'bad-angle', tier: 'bad-tier' });

      assert.deepEqual(calls, [
        { event: 'analyst-question-sent', data: { tier: 'pro' } },
        { event: 'analyst-question-sent', data: { tier: 'unknown' } },
        { event: 'analyst-entry-click', data: { surface: 'floating-hud', angle: 'situation', tier: 'free' } },
        { event: 'analyst-entry-click', data: { surface: 'floating-hud', angle: 'open', tier: 'unknown' } },
      ]);
    } finally {
      if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
      else delete (globalThis as Record<string, unknown>).window;
    }
  });
});

describe('ChatAnalystPanel — question-sent telemetry privacy (#11508 / #5741)', () => {
  afterEach(() => {
    const globals = globalThis as typeof globalThis & { __wmAnalystQuestionTelemetry?: unknown[] };
    globals.__wmAnalystQuestionTelemetry = [];
  });

  it('records one tier-only event per non-empty sent question and never leaks query text', async () => {
    const globals = globalThis as typeof globalThis & { __wmAnalystQuestionTelemetry?: unknown[] };
    globals.__wmAnalystQuestionTelemetry = [];

    const panel = harness.createPanel() as { send: (query: string) => Promise<void> };

    await panel.send('   ');
    assert.equal(globals.__wmAnalystQuestionTelemetry.length, 0, 'empty query must not fire event');

    const secretQuery = 'PRIVATE_ANALYST_PROMPT_DO_NOT_LOG_12345';
    await panel.send(secretQuery);

    assert.equal(globals.__wmAnalystQuestionTelemetry.length, 1, 'non-empty send fires exactly once');
    const recorded = globals.__wmAnalystQuestionTelemetry[0];
    assert.equal(typeof recorded, 'string', 'records only the tier bucket string');
    assert.ok(!JSON.stringify(globals.__wmAnalystQuestionTelemetry).includes(secretQuery));
  });

  it('blocks submitBriefQuery while the panel is locked so non-paying visitors never trigger inference', () => {
    const globals = globalThis as typeof globalThis & { __wmAnalystQuestionTelemetry?: unknown[] };
    globals.__wmAnalystQuestionTelemetry = [];

    const panel = harness.createPanel() as {
      showGatedCta: (reason: string, onAction: () => void) => void;
      submitBriefQuery: (query: string) => void;
    };
    panel.showGatedCta('free_tier', () => {});
    panel.submitBriefQuery('Summarize today geopolitical situation');

    assert.equal(globals.__wmAnalystQuestionTelemetry.length, 0, 'locked panel must never fire question-sent');
  });
});

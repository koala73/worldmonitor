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

      assert.equal(new Set(calls.map(({ data }) => data?.attemptId)).size, 4);
      assert.deepEqual(calls.map(({ event, data }) => {
        const { attemptId, ...dimensions } = data!;
        assert.match(String(attemptId), /^[0-9a-f-]{36}$/i);
        return { event, ...dimensions };
      }), [
        { event: 'analyst-question-sent', surface: 'grid', tier: 'pro', deviceClass: 'desktop' },
        { event: 'analyst-question-sent', surface: 'grid', tier: 'unknown', deviceClass: 'desktop' },
        { event: 'analyst-entry-click', surface: 'floating-hud', angle: 'situation', tier: 'free', deviceClass: 'desktop' },
        { event: 'analyst-entry-click', surface: 'floating-hud', angle: 'open', tier: 'unknown', deviceClass: 'desktop' },
      ]);
    } finally {
      if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
      else delete (globalThis as Record<string, unknown>).window;
    }
  });

  it('deduplicates rendered discovery opportunities within a document', () => {
    const trackDiscovery = analyticsMod.trackAnalystDiscoveryAvailable as (tier: string, surface: string) => void;
    const calls: Array<{ event: string; data?: Record<string, unknown> }> = [];
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const mockWindow = {
      innerWidth: 375,
      umami: { track: (event: string, data?: Record<string, unknown>) => calls.push({ event, data }) },
    };
    Object.defineProperty(globalThis, 'window', { configurable: true, value: mockWindow });
    try {
      trackDiscovery('anonymous', 'mobile-strip');
      trackDiscovery('anonymous', 'mobile-strip');
      trackDiscovery('free', 'mobile-strip');
      trackDiscovery('other', 'mobile-strip');
      trackDiscovery('free', 'other');
      trackDiscovery('free', 'floating-hud');
      trackDiscovery('free', 'floating-hud');
      assert.deepEqual(calls, [
        { event: 'analyst-discovery-available', data: { tier: 'anonymous', deviceClass: 'mobile', surface: 'mobile-strip' } },
        { event: 'analyst-discovery-available', data: { tier: 'free', deviceClass: 'mobile', surface: 'mobile-strip' } },
        { event: 'analyst-discovery-available', data: { tier: 'free', deviceClass: 'desktop', surface: 'floating-hud' } },
      ]);
    } finally {
      if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
      else delete (globalThis as Record<string, unknown>).window;
    }
  });

  it('pairs a send and its result with an opaque ID and fixed cohort dimensions', () => {
    const trackAnalystQuestionSent = analyticsMod.trackAnalystQuestionSent as (
      tier: string, surface: string,
    ) => (outcome: string) => void;
    const calls: Array<{ event: string; data?: Record<string, unknown> }> = [];
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { innerWidth: 375, umami: { track: (event: string, data?: Record<string, unknown>) => calls.push({ event, data }) } },
    });
    try {
      const complete = trackAnalystQuestionSent('pro', 'not-an-entry-surface');
      complete('COMPLETE_ANSWER_TEXT');
      complete('succeeded');
      assert.equal(calls.length, 2);
      assert.deepEqual(calls.map(({ event }) => event), ['analyst-question-sent', 'analyst-question-result']);
      const [sent, result] = calls.map(({ data }) => data!);
      assert.match(String(sent.attemptId), /^[0-9a-f-]{36}$/i);
      assert.equal(result.attemptId, sent.attemptId);
      assert.equal(result.surface, 'grid');
      assert.equal(result.tier, 'pro');
      assert.equal(result.deviceClass, 'mobile');
      assert.equal(result.outcome, 'failed');
      assert.ok(!JSON.stringify(calls).includes('COMPLETE_ANSWER_TEXT'));
      assert.ok(Number.isInteger(result.durationMs) && Number(result.durationMs) >= 0);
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

  it('records exactly one result per send and requires a non-empty answer and done event', async () => {
    const globals = globalThis as typeof globalThis & {
      __wmAnalystFetch?: typeof fetch;
      __wmAnalystQuestionResults?: string[];
    };
    const panel = harness.createPanel() as { send: (query: string) => Promise<void>; clear: () => void };
    const answers = [
      [{ delta: 'PRIVATE_ANSWER' }, { done: true }],
      [{ delta: '  ' }, { done: true }],
      [{ delta: 'partial' }],
      [{ error: 'PRIVATE_ERROR' }],
    ];
    globals.__wmAnalystQuestionResults = [];
    try {
      for (const events of answers) {
        globals.__wmAnalystFetch = async () => new Response(events.map((event) =>
          `data: ${JSON.stringify(event)}\n\n`).join(''));
        await panel.send('A question');
      }
      // Safari may throw AbortError for a deadline on premiumFetch's combined signal.
      globals.__wmAnalystFetch = async (_url, options) => {
        assert.equal(options?.signal?.aborted, false);
        throw new DOMException('Fetch is aborted', 'AbortError');
      };
      await panel.send('Timed-out question');
      globals.__wmAnalystFetch = async (_url, options) => new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(options.signal!.reason), { once: true });
      });
      const pending = panel.send('Cancelled question');
      panel.clear();
      await pending;
      assert.deepEqual(globals.__wmAnalystQuestionResults, ['succeeded', 'failed', 'failed', 'failed', 'failed', 'cancelled']);
    } finally {
      delete globals.__wmAnalystFetch;
      delete globals.__wmAnalystQuestionResults;
    }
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

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DIGEST_TRIAL_DAYS,
  DIGEST_TRIAL_DURATION_MS,
  digestTrialDayNumber,
  formatDigestTrialLabel,
  isDigestTrialActive,
} from '../shared/digest-trial.js';
import { resolveDigestDeliveryAccess } from '../scripts/lib/digest-orchestration-helpers.mjs';
import { renderDigestEmailHtml } from '../scripts/lib/digest-email-html.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('digest-trial helpers (#11548)', () => {
  it('defines a 7-day trial duration', () => {
    assert.equal(DIGEST_TRIAL_DAYS, 7);
    assert.equal(DIGEST_TRIAL_DURATION_MS, 7 * DAY_MS);
  });

  it('isDigestTrialActive honours the exact boundary (nowMs < trialEndsAt)', () => {
    const startedAt = Date.UTC(2026, 11, 1, 12, 0, 0);
    const endsAt = startedAt + DIGEST_TRIAL_DURATION_MS;

    assert.equal(isDigestTrialActive(endsAt, startedAt), true);
    assert.equal(isDigestTrialActive(endsAt, endsAt - 1), true);
    assert.equal(isDigestTrialActive(endsAt, endsAt), false);
    assert.equal(isDigestTrialActive(endsAt, endsAt + 1), false);
    assert.equal(isDigestTrialActive(null, startedAt), false);
    assert.equal(isDigestTrialActive(undefined, startedAt), false);
    assert.equal(isDigestTrialActive(0, startedAt), false);
    assert.equal(isDigestTrialActive(Number.NaN, startedAt), false);
  });

  it('digestTrialDayNumber returns 1..7 across the 7-day window and null after expiry', () => {
    const startedAt = Date.UTC(2026, 11, 1, 0, 0, 0);
    const endsAt = startedAt + DIGEST_TRIAL_DURATION_MS;

    assert.equal(digestTrialDayNumber(endsAt, startedAt), 1);
    assert.equal(digestTrialDayNumber(endsAt, startedAt + DAY_MS - 1), 1);
    assert.equal(digestTrialDayNumber(endsAt, startedAt + DAY_MS), 2);
    assert.equal(digestTrialDayNumber(endsAt, startedAt + 3 * DAY_MS), 4);
    assert.equal(digestTrialDayNumber(endsAt, startedAt + 6 * DAY_MS), 7);
    assert.equal(digestTrialDayNumber(endsAt, endsAt - 1), 7);
    assert.equal(digestTrialDayNumber(endsAt, endsAt), null);
    assert.equal(digestTrialDayNumber(endsAt, endsAt + DAY_MS), null);
    assert.equal(digestTrialDayNumber(null, startedAt), null);
  });

  it('formatDigestTrialLabel produces "trial day N of 7"', () => {
    assert.equal(formatDigestTrialLabel(1), 'trial day 1 of 7');
    assert.equal(formatDigestTrialLabel(7), 'trial day 7 of 7');
  });
});

describe('digest trial delivery gate (#11548)', () => {
  const startedAt = Date.UTC(2026, 11, 1, 8, 0, 0);
  const endsAt = startedAt + DIGEST_TRIAL_DURATION_MS;

  it('delivers to Pro users with no trialDay marker', () => {
    assert.deepEqual(
      resolveDigestDeliveryAccess({ tier: 1, digestTrialEndsAt: null }, startedAt),
      { allowed: true, trialDay: null, trialEndsAt: null, trialLabel: null },
    );
    assert.deepEqual(
      resolveDigestDeliveryAccess({ tier: 2, digestTrialEndsAt: endsAt }, startedAt),
      { allowed: true, trialDay: null, trialEndsAt: null, trialLabel: null },
    );
  });

  it('fails closed when entitlement is unknown or free without a trial', () => {
    const denied = { allowed: false, trialDay: null, trialEndsAt: null, trialLabel: null };
    assert.deepEqual(resolveDigestDeliveryAccess(null, startedAt), denied);
    assert.deepEqual(resolveDigestDeliveryAccess({ tier: null, digestTrialEndsAt: endsAt }, startedAt), denied);
    assert.deepEqual(resolveDigestDeliveryAccess({ tier: 0, digestTrialEndsAt: null }, startedAt), denied);
  });

  it('delivers to free trial users before expiry and stops at the exact boundary', () => {
    const ent = { tier: 0, digestTrialEndsAt: endsAt };
    const denied = { allowed: false, trialDay: null, trialEndsAt: null, trialLabel: null };
    assert.deepEqual(resolveDigestDeliveryAccess(ent, startedAt), {
      allowed: true,
      trialDay: 1,
      trialEndsAt: endsAt,
      trialLabel: 'trial day 1 of 7',
    });
    assert.deepEqual(resolveDigestDeliveryAccess(ent, startedAt + 3 * DAY_MS), {
      allowed: true,
      trialDay: 4,
      trialEndsAt: endsAt,
      trialLabel: 'trial day 4 of 7',
    });
    assert.deepEqual(resolveDigestDeliveryAccess(ent, endsAt - 1), {
      allowed: true,
      trialDay: 7,
      trialEndsAt: endsAt,
      trialLabel: 'trial day 7 of 7',
    });
    assert.deepEqual(resolveDigestDeliveryAccess(ent, endsAt), denied);
    assert.deepEqual(resolveDigestDeliveryAccess(ent, endsAt + 1), denied);
  });
});

describe('digest trial email marker (#11548)', () => {
  const nowMs = Date.UTC(2026, 11, 4, 8, 0, 0);
  const sampleStories = [
    {
      title: 'Regional energy corridor agreement signed',
      severity: 'high',
      sources: ['Reuters'],
      link: 'https://example.com/story-1',
    },
  ];

  it('omits trial marker for Pro digests (unchanged output)', () => {
    const base = renderDigestEmailHtml({ stories: sampleStories, nowMs });
    const withNull = renderDigestEmailHtml({ stories: sampleStories, nowMs, trialDay: null });
    assert.ok(base.html);
    assert.equal(base.html, withNull.html);
    assert.equal(base.html.includes('trial day'), false);
    assert.equal(base.html.includes('data-digest-trial-banner'), false);
  });

  it('stamps "trial day N of 7" into trial digest emails', () => {
    const day1 = renderDigestEmailHtml({ stories: sampleStories, nowMs, trialDay: 1 });
    const day7 = renderDigestEmailHtml({ stories: sampleStories, nowMs, trialDay: 7 });
    assert.ok(day1.html.includes('trial day 1 of 7'));
    assert.ok(day7.html.includes('trial day 7 of 7'));
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeDigestTrialDay,
  evaluateDigestDeliveryAccess,
  formatTrialDayBannerText,
  renderDigestEmailHtml,
} from '../scripts/lib/digest-email-html.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-12-10T08:00:00Z');
const ENDS_AT = T0 + 7 * DAY_MS;

const SAMPLE_STORIES = [
  {
    title: 'Sample geopolitical briefing headline',
    link: 'https://example.org/story-1',
    severity: 'critical',
    sources: ['Reuters'],
    phase: 'developing',
  },
];

describe('7-day Pro digest trial delivery and rendering (#11548)', () => {
  it('computes trial days 1 through 7 and returns null at exact expiry boundary', () => {
    assert.equal(computeDigestTrialDay(T0, ENDS_AT, T0), 1);
    assert.equal(computeDigestTrialDay(T0, ENDS_AT, T0 + 2 * DAY_MS + 60_000), 3);
    assert.equal(computeDigestTrialDay(T0, ENDS_AT, T0 + 6 * DAY_MS + 1000), 7);
    assert.equal(computeDigestTrialDay(T0, ENDS_AT, ENDS_AT - 1), 7);
    assert.equal(computeDigestTrialDay(T0, ENDS_AT, ENDS_AT), null);
    assert.equal(computeDigestTrialDay(T0, ENDS_AT, ENDS_AT + 60_000), null);
  });

  it('evaluates eligibility across free, active trial, expired trial, and mid-trial Pro upgrade', () => {
    assert.deepEqual(
      evaluateDigestDeliveryAccess({ tier: 0, digestTrialStartedAt: null, digestTrialEndsAt: null }, T0),
      { eligible: false, isPro: false, trialDay: null },
    );
    assert.deepEqual(
      evaluateDigestDeliveryAccess({ tier: 0, digestTrialStartedAt: T0, digestTrialEndsAt: ENDS_AT }, T0 + 2 * DAY_MS),
      { eligible: true, isPro: false, trialDay: 3 },
    );
    assert.deepEqual(
      evaluateDigestDeliveryAccess({ tier: 0, digestTrialStartedAt: T0, digestTrialEndsAt: ENDS_AT }, ENDS_AT),
      { eligible: false, isPro: false, trialDay: null },
    );
    // Mid-trial upgrade to Pro immediately drops the trial banner
    assert.deepEqual(
      evaluateDigestDeliveryAccess({ tier: 1, digestTrialStartedAt: T0, digestTrialEndsAt: ENDS_AT }, T0 + 2 * DAY_MS),
      { eligible: true, isPro: true, trialDay: null },
    );
  });

  it('renders "Trial day N of 7" in HTML and plain-text banner during trial and omits it for Pro', () => {
    const trialHtml = renderDigestEmailHtml({
      stories: SAMPLE_STORIES,
      nowMs: T0 + 2 * DAY_MS,
      trialDay: 3,
    });
    assert.match(trialHtml.html, /Trial day 3 of 7/i);
    assert.equal(formatTrialDayBannerText(3), 'Pro Digest — Trial day 3 of 7');

    const proHtml = renderDigestEmailHtml({
      stories: SAMPLE_STORIES,
      nowMs: T0 + 2 * DAY_MS,
      trialDay: null,
    });
    assert.doesNotMatch(proHtml.html, /Trial day \d+ of 7/i);
    assert.equal(formatTrialDayBannerText(null), '');
  });
});

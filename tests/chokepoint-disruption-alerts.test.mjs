import assert from 'node:assert/strict';
import { test } from 'node:test';
import { advance } from '../scripts/lib/chokepoint-disruption-alerts.cjs';

test('losing and regaining warnings cannot re-arm a fired disruption alert', () => {
  const fired = { phase: 'fired', firedAt: 1 };
  const now = 24 * 60 * 60 * 1000;
  const quiet = { warRiskTier: 'WAR_RISK_TIER_CRITICAL', disruptionScore: 40, aisSnapshotAvailable: true };
  const outage = advance(fired, { ...quiet, navigationalWarningsAvailable: false }, now);
  assert.equal(outage.next.phase, 'fired');
  const restored = { ...quiet, navigationalWarningsAvailable: true, activeWarnings: 3, disruptionScore: 55 };
  assert.equal(advance(outage.next, restored, now).publish, null);
  const cleared = advance(fired, { ...quiet, navigationalWarningsAvailable: true }, now);
  assert.equal(cleared.next.phase, 'armed');
  assert.ok(advance(cleared.next, restored, now).publish);
});

test('an AIS outage re-arms like a strait no feed covers, since AIS is not a score input (#13158)', () => {
  const now = 24 * 60 * 60 * 1000;
  const quiet = { warRiskTier: 'WAR_RISK_TIER_CRITICAL', disruptionScore: 40, navigationalWarningsAvailable: true, aisSnapshotAvailable: false };
  for (const previous of [{ phase: 'fired', firedAt: 1 }, { phase: 'pending', crossingAt: new Date(1).toISOString() }]) {
    assert.equal(advance(previous, { ...quiet, aisCoverageGap: true }, now).next.phase, 'armed');
    assert.equal(advance(previous, { ...quiet, aisCoverageGap: false }, now).next.phase, 'armed');
  }
});

test('high AIS congestion does not hide a transit drop in the crossing', () => {
  const now = 24 * 60 * 60 * 1000;
  // 40 standing + 5 for one warning + 10 for the transit anomaly.
  const crossing = {
    warRiskTier: 'WAR_RISK_TIER_CRITICAL', disruptionScore: 55, activeWarnings: 1,
    congestionLevel: 'high', navigationalWarningsAvailable: true, aisSnapshotAvailable: true,
  };
  const result = advance({ phase: 'armed' }, crossing, now);
  assert.ok(result.publish);
  assert.equal(result.next.transitDrop, true);
});

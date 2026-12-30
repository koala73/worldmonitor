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

test('a strait no active AIS feed covers re-arms; an AIS outage does not', () => {
  const now = 24 * 60 * 60 * 1000;
  const quiet = { warRiskTier: 'WAR_RISK_TIER_CRITICAL', disruptionScore: 40, navigationalWarningsAvailable: true, aisSnapshotAvailable: false };
  for (const previous of [{ phase: 'fired', firedAt: 1 }, { phase: 'pending', crossingAt: new Date(1).toISOString() }]) {
    assert.equal(advance(previous, { ...quiet, aisCoverageGap: true }, now).next.phase, 'armed');
    assert.equal(advance(previous, { ...quiet, aisCoverageGap: false }, now).next.phase, previous.phase);
  }
});

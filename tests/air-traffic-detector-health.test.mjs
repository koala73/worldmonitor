import { test } from 'node:test';
import assert from 'node:assert/strict';

const { __testing__ } = await import('../api/health.js');
const { classifyKey, STANDALONE_KEYS, SEED_META } = __testing__;
const name = 'airTrafficDetector';
const key = STANDALONE_KEYS[name];
const now = Date.parse('2026-11-30T12:00:00Z');

function classify(meta, { activated = true, until } = {}) {
  const raw = meta ? JSON.stringify(meta) : null;
  return classifyKey(name, key, { allowOnDemand: true }, {
    keyStrens: new Map(raw ? [[key, raw.length]] : []), keyErrors: new Map(), keyMetaErrors: new Map(),
    keyMetaValues: new Map(raw ? [[SEED_META[name].key, raw]] : []),
    activationStates: new Map([[name, activated]]),
    rolloutPendingUntilMs: new Map(until ? [[name, until]] : []), now,
  });
}

test('the detector heartbeat watches the key the relay writes', async () => {
  const { createRequire } = await import('node:module');
  const detector = createRequire(import.meta.url)('../scripts/shared/air-traffic-detector.cjs');
  assert.equal(key, detector.HEALTH_KEY);
  assert.equal(SEED_META[name].key, detector.HEALTH_KEY);
  assert.equal(SEED_META[name].activationKey, detector.HEALTH_ACTIVATION_KEY);
  assert.equal(SEED_META[name].minRecordCount, detector.MARKETS.length);
});

test('a detector that ran recently with every market judging is OK', () => {
  assert.equal(classify({ fetchedAt: now - 5 * 60_000, recordCount: 6, blind: [] }).status, 'OK');
});

test('a market blind for an hour warns as partial coverage, not an outage', () => {
  assert.equal(classify({ fetchedAt: now - 5 * 60_000, recordCount: 5, blind: [{ market: 'ES', bins: 12 }] }).status, 'COVERAGE_PARTIAL');
});

test('a detector that stopped running goes stale', () => {
  assert.equal(classify({ fetchedAt: now - 21 * 60_000, recordCount: 6, blind: [] }).status, 'STALE_SEED');
});

test('before its first run the detector is pending, then empty past its deadline', () => {
  assert.equal(classify(null, { activated: false, until: now + 1 }).status, 'ROLLOUT_PENDING');
  assert.equal(classify(null, { activated: false, until: now }).status, 'EMPTY');
});

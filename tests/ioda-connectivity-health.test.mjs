import test from 'node:test';
import assert from 'node:assert/strict';

import { __testing__ } from '../api/health.js';
import { IODA_ACTIVATION_KEY, IODA_CONNECTIVITY_KEY } from '../scripts/seed-ioda-connectivity.mjs';

// The seeder is planned until IODA confirms commercial use (#12367): health
// must stay soft until its first publish sets the marker, then grade the key.
test('IODA connectivity health reads the seeder key and its activation marker', () => {
  const { classifyKey, SEED_META, STANDALONE_KEYS, ACTIVATION_MARKERS } = __testing__;
  const name = 'iodaConnectivity';
  const now = Date.parse('2026-12-11T12:00:00Z');
  assert.equal(STANDALONE_KEYS[name], IODA_CONNECTIVITY_KEY);
  assert.equal(SEED_META[name].key, 'seed-meta:infra:ioda-connectivity');
  assert.equal(SEED_META[name].activationKey, IODA_ACTIVATION_KEY);
  assert.equal(ACTIVATION_MARKERS[name], IODA_ACTIVATION_KEY);

  const classify = (active, dataBytes, ageMin = 10) => classifyKey(name, IODA_CONNECTIVITY_KEY, { allowOnDemand: true }, {
    now, activationStates: new Map([[name, active]]), keyErrors: new Map(), keyMetaErrors: new Map(),
    keyStrens: new Map(dataBytes ? [[IODA_CONNECTIVITY_KEY, dataBytes]] : []),
    keyMetaValues: new Map([[SEED_META[name].key, JSON.stringify({ fetchedAt: now - ageMin * 60_000, recordCount: 49 })]]),
  });
  assert.equal(classify(false, 0).status, 'EMPTY_ON_DEMAND');
  assert.equal(classify(true, 0).status, 'EMPTY');
  assert.equal(classify(true, 4000).status, 'OK');
  assert.equal(classify(true, 4000, 121).status, 'STALE_SEED');
});

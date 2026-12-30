import { test } from 'node:test';
import assert from 'node:assert/strict';
const { __testing__ } = await import('../api/health.js');
const { classifyKey, STANDALONE_KEYS, SEED_META, regionalEnergyRolloutCommands } = __testing__;
const name = 'regionalEnergyCammesa';
const key = STANDALONE_KEYS[name];
const now = Date.parse('2031-04-12T09:30:00Z');
function classify(until, meta, activated = false) {
  return classifyKey(name, key, { allowOnDemand: true }, {
    keyStrens: new Map(), keyErrors: new Map(), keyMetaErrors: new Map(),
    keyMetaValues: new Map(meta ? [[SEED_META[name].key, JSON.stringify(meta)]] : []),
    activationStates: new Map([[name, activated]]),
    rolloutPendingUntilMs: new Map(until ? [[name, until]] : []), now,
  });
}
test('scheduled regional feed grace ends at its fixed deadline', () => {
  assert.equal(classify(now + 1).status, 'ROLLOUT_PENDING');
  assert.equal(classify(now).status, 'EMPTY');
  assert.equal(classify(null).status, 'EMPTY');
  assert.equal(classify(now + 1, undefined, true).status, 'EMPTY');
});
test('first fetch error is visible inside rollout grace without a success clock', () => {
  const entry = classify(now + 1, { status: 'error', firstFailureAt: now - 1000, recordCount: 0 });
  assert.equal(entry.status, 'SEED_ERROR');
});
test('regional deadlines use persistent NX and existing budgets capped at one day', () => {
  const commands = regionalEnergyRolloutCommands(now, 'owner', 'production');
  const deadlines = new Map(commands.map(command => [command[4], command[6]]));
  assert.equal(commands.length, 38);
  assert.equal(deadlines.size, commands.length);
  assert.equal(deadlines.get('health:rollout-deadline:seed-meta:aviation:traffic-history-wingbits'), String(now + 60 * 60000));
  assert.equal(deadlines.get('health:rollout-deadline:energy:regional:cammesa:v1'), String(now + 180 * 60000));
  assert.equal(deadlines.get('health:rollout-deadline:energy:regional:anp:v1'), String(now + 1440 * 60000));
  assert.equal(deadlines.get('health:rollout-deadline:orbital:sites:v1:launch'), String(now + 1440 * 60000));
  assert.deepEqual(regionalEnergyRolloutCommands(now, 'owner', 'preview'), []);
});
test('a Wingbits traffic series that never publishes becomes EMPTY at its deadline, despite being on-demand', () => {
  const wingbits = 'airTrafficHistoryWingbits';
  const status = (until) => classifyKey(wingbits, STANDALONE_KEYS[wingbits], { allowOnDemand: true }, {
    keyStrens: new Map(), keyErrors: new Map(), keyMetaErrors: new Map(), keyMetaValues: new Map(),
    activationStates: new Map([[wingbits, false]]),
    rolloutPendingUntilMs: new Map(until ? [[wingbits, until]] : []), now,
  }).status;
  assert.equal(status(now + 1), 'ROLLOUT_PENDING');
  assert.equal(status(now), 'EMPTY');
});

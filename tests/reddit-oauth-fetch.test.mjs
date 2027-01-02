import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const relaySource = readFileSync(resolve(here, '../scripts/ais-relay.cjs'), 'utf8');
const healthSource = readFileSync(resolve(here, '../api/health.js'), 'utf8');
const seedHealthSource = readFileSync(resolve(here, '../api/seed-health.js'), 'utf8');

function evalRelayConst(name) {
  const m = relaySource.match(new RegExp(`const ${name} = ([^;]+);`));
  assert.ok(m, `${name} not found in relay source`);
  return Number(new Function(`return (${m[1]})`)());
}

function healthMaxStaleMin(name) {
  const m = healthSource.match(new RegExp(`${name}:[^}]*maxStaleMin:\\s*(\\d+)`));
  assert.ok(m, `${name}.maxStaleMin not found in api/health.js`);
  return Number(m[1]);
}

test('data-key TTL strictly exceeds health maxStaleMin, so a dead relay reads STALE not EMPTY', () => {
  for (const [ttlConst, intervalConst, healthKey] of [
    ['SOCIAL_VELOCITY_TTL', 'SOCIAL_VELOCITY_INTERVAL_MS', 'socialVelocity'],
    ['WSB_TICKERS_TTL', 'WSB_TICKERS_INTERVAL_MS', 'wsbTickers'],
  ]) {
    const ttlMinutes = evalRelayConst(ttlConst) / 60;
    const staleBudget = healthMaxStaleMin(healthKey);
    assert.ok(
      ttlMinutes > staleBudget,
      `${ttlConst} (${ttlMinutes}min) must outlive ${healthKey}.maxStaleMin (${staleBudget}min), or the key expires to EMPTY before health reports STALE_SEED`,
    );
    const intervalMinutes = evalRelayConst(intervalConst) / 60_000;
    assert.ok(
      staleBudget > intervalMinutes,
      `${healthKey}.maxStaleMin (${staleBudget}min) must exceed one ${intervalMinutes}min cycle`,
    );
  }
});

test('seed-health.js Reddit budget (intervalMin * 2) matches api/health.js maxStaleMin', () => {
  for (const [seedHealthKey, healthKey] of [
    ['social-reddit', 'socialVelocity'],
    ['wsb-tickers', 'wsbTickers'],
  ]) {
    const m = seedHealthSource.match(new RegExp(`intelligence:${seedHealthKey}'[^}]*intervalMin:\\s*(\\d+)`));
    assert.ok(m, `seed-health.js must define intelligence:${seedHealthKey} intervalMin`);
    assert.equal(
      Number(m[1]) * 2,
      healthMaxStaleMin(healthKey),
      `seed-health ${seedHealthKey} intervalMin * 2 must match api/health.js ${healthKey}.maxStaleMin`,
    );
  }
});

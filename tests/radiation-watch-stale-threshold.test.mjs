// radiationWatch runs every 15 minutes and Railway starts a cron tick up to a
// few minutes late. With maxStaleMin at 2x the interval, one skipped tick
// paged (2026-12-07). Health and the seeder's own seed-meta must agree, and
// the threshold must tolerate at least two missed ticks before alarming.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

function cronIntervalMin() {
  const services = JSON.parse(read('scripts/railway-services.json'));
  const list = Array.isArray(services) ? services : services.services;
  const svc = list.find((s) => s?.service === 'seed-radiation-watch');
  assert.ok(svc, 'seed-radiation-watch missing from scripts/railway-services.json');
  const m = /^\*\/(\d+) \* \* \* \*$/.exec(svc.cronSchedule ?? '');
  assert.ok(m, `unexpected cron schedule ${svc.cronSchedule}`);
  return Number(m[1]);
}

test('radiationWatch stale threshold: health and seeder agree and allow two missed ticks', () => {
  const health = /radiationWatch:\s*\{[^}]*maxStaleMin:\s*(\d+)/.exec(read('api/health.js'));
  assert.ok(health, 'radiationWatch SEED_META entry not found in api/health.js');
  const seeder = /maxStaleMin:\s*(\d+)/.exec(read('scripts/seed-radiation-watch.mjs'));
  assert.ok(seeder, 'maxStaleMin not found in scripts/seed-radiation-watch.mjs');

  const healthMin = Number(health[1]);
  assert.equal(Number(seeder[1]), healthMin, 'seeder maxStaleMin must match api/health.js');
  assert.ok(
    healthMin >= 3 * cronIntervalMin(),
    `maxStaleMin ${healthMin} must be at least 3x the ${cronIntervalMin()}-minute cron interval`,
  );
});

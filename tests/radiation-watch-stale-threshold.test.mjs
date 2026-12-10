// radiationWatch runs every 15 minutes and Railway starts a cron tick up to a
// few minutes late. With maxStaleMin at 2x the interval, one skipped tick
// paged (2026-12-07). Health, the seeder's seed-meta, /api/seed-health and the
// MCP tool must agree, and the threshold must tolerate at least two missed
// ticks before alarming.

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

  // Every other reader of the same seed-meta key reports the same budget.
  const seedHealth = /'radiation:observations':\s*\{[^}]*intervalMin:\s*([\d.]+)/.exec(read('api/seed-health.js'));
  assert.ok(seedHealth, 'radiation entry not found in api/seed-health.js');
  assert.equal(Number(seedHealth[1]) * 2, healthMin, 'api/seed-health.js stales at intervalMin*2, which must match');
  // Scope to the get_radiation_data entry: other tools share the wording.
  const mcpAll = read('api/mcp/registry/cache-tools.ts');
  const start = mcpAll.indexOf("name: 'get_radiation_data'");
  assert.ok(start >= 0, 'get_radiation_data not found in api/mcp/registry/cache-tools.ts');
  const end = mcpAll.indexOf('_freshnessChecks', start);
  const mcp = mcpAll.slice(start, mcpAll.indexOf('\n', end));
  const mcpCheck = /'seed-meta:radiation:observations',\s*maxStaleMin:\s*(\d+)/.exec(mcp);
  assert.ok(mcpCheck, 'radiation freshness check not found in the get_radiation_data entry');
  assert.equal(Number(mcpCheck[1]), healthMin, 'MCP radiation freshness check must match');
  assert.match(mcp, new RegExp(`Flagged stale after ${healthMin} minutes`), 'get_radiation_data description must state the same budget');
  assert.ok(
    healthMin >= 3 * cronIntervalMin(),
    `maxStaleMin ${healthMin} must be at least 3x the ${cronIntervalMin()}-minute cron interval`,
  );
});

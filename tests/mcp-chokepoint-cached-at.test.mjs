import assert from 'node:assert/strict';
import { test } from 'node:test';

import { evaluateFreshness } from '../api/mcp/freshness.ts';
import { CACHE_TOOLS } from '../api/mcp/registry/cache-tools.ts';

// Production seed-meta stamps read on 2026-12-05. The EIA baselines registry
// is seeded on a 400-day cadence and last wrote on 2026-04-05, so an envelope
// that reported the oldest stamp said April while `stale` was false.
const NOW = Date.parse('2026-12-05T17:15:00.000Z');
const STAMPS = {
  'seed-meta:supply_chain:transit-summaries': '2026-12-05T17:14:18.260Z',
  'seed-meta:supply_chain:chokepoint_transits': '2026-12-05T17:14:35.426Z',
  'seed-meta:supply_chain:portwatch-ports': '2026-12-05T12:05:00.123Z',
  'seed-meta:energy:chokepoint-baselines': '2026-04-05T18:19:45.192Z',
  'seed-meta:portwatch:chokepoints-ref': '2026-12-03T03:03:01.183Z',
  'seed-meta:energy:chokepoint-flows': '2026-12-05T12:13:39.185Z',
};

const tool = CACHE_TOOLS.find(t => t.name === 'get_chokepoint_status');
const checks = tool._freshnessChecks;
const meta = check => ({
  fetchedAt: Date.parse(STAMPS[check.key]),
  recordCount: check.minRecordCount ?? 13,
  status: 'ok',
});
// Content-freshness requirements are not under test here.
const plain = check => ({ key: check.key, maxStaleMin: check.maxStaleMin, ...(check.referenceData ? { referenceData: true } : {}) });

test('get_chokepoint_status cached_at is the oldest live seed, not the static reference tables', () => {
  const result = evaluateFreshness(checks.map(plain), checks.map(meta), NOW);
  assert.equal(result.stale, false);
  assert.equal(result.cached_at, '2026-12-05T12:05:00.123Z');
});

test('reference tables still count toward stale', () => {
  const expired = checks.map(check => check.key === 'seed-meta:energy:chokepoint-baselines'
    ? { ...meta(check), fetchedAt: NOW - (check.maxStaleMin + 1) * 60_000 }
    : meta(check));
  assert.equal(evaluateFreshness(checks.map(plain), expired, NOW).stale, true);
});

test('a read of only reference tables reports their own stamp', () => {
  const refs = checks.filter(check => check.referenceData);
  assert.deepEqual(refs.map(check => check.key), ['seed-meta:energy:chokepoint-baselines', 'seed-meta:portwatch:chokepoints-ref']);
  assert.equal(evaluateFreshness(refs.map(plain), refs.map(meta), NOW).cached_at, '2026-04-05T18:19:45.192Z');
});

test('a missing reference meta still nulls cached_at and marks stale', () => {
  const metas = checks.map(check => check.key === 'seed-meta:portwatch:chokepoints-ref' ? null : meta(check));
  const result = evaluateFreshness(checks.map(plain), metas, NOW);
  assert.equal(result.cached_at, null);
  assert.equal(result.stale, true);
});

test('every dataset maps to one of the tool\'s freshness checks', async () => {
  const { CHOKEPOINT_DATASET_FRESHNESS_KEYS } = await import('../api/mcp/_chokepoint-snapshot.ts');
  const datasets = tool.inputSchema.properties.dataset.items.enum;
  assert.deepEqual(Object.keys(CHOKEPOINT_DATASET_FRESHNESS_KEYS).sort(), [...datasets].sort());
  assert.deepEqual(Object.values(CHOKEPOINT_DATASET_FRESHNESS_KEYS).sort(), checks.map(check => check.key).sort());
});

test('a fetchedAt beyond the Date range reads as missing instead of throwing', () => {
  const metas = checks.map(check => check.key === 'seed-meta:supply_chain:transit-summaries'
    ? { ...meta(check), fetchedAt: 8.64e15 + 1 }
    : meta(check));
  const result = evaluateFreshness(checks.map(plain), metas, NOW);
  assert.equal(result.cached_at, null);
  assert.equal(result.stale, true);
});

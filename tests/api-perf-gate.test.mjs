import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkPerformance } from '../perf/check-perf-gate.mjs';
import budgets from '../perf/latency-budgets.json' with { type: 'json' };

function recordedRun() {
  const endpoints = {};
  for (const [name, b] of Object.entries(budgets.endpoints)) {
    endpoints[name] = {
      count: b.samples, p50: 14, p95: b.currentP95Ms, p99: b.currentP95Ms + 15, errPct: 0,
      distinctPaths: b.distinctPaths, paidSamples: [9, 9],
    };
  }
  return { endpoints, droppedIterations: 0, backendStats: { redisHttpCalls: 1205 } };
}

test('performance gate accepts the measured run and rejects each original p95', () => {
  assert.deepEqual(checkPerformance(recordedRun()), []);
  for (const [name, b] of Object.entries(budgets.endpoints)) {
    const run = recordedRun();
    run.endpoints[name].p95 = b.baselineP95Ms;
    assert.ok(checkPerformance(run).some(reason => reason.startsWith(name + ': p95')), name);
  }
});

test('performance gate tolerates a single-request p99 spike when p95 stays within budget', () => {
  const run = recordedRun();
  run.endpoints['list-ucdp-events'].p50 = 12.28;
  run.endpoints['list-ucdp-events'].p95 = 34.62;
  run.endpoints['list-ucdp-events'].p99 = 63.31;
  assert.deepEqual(checkPerformance(run), []);
});

test('performance gate requires both accounts, distinct URLs, full volume, finite percentiles and bounded Redis calls', () => {
  const run = recordedRun();
  run.endpoints['list-acled-events'].paidSamples = [18, 0];
  run.endpoints['get-pizzint-status'].distinctPaths = 1;
  run.endpoints['list-ucdp-events'].p99 = null;
  run.endpoints.ALL.count--;
  run.backendStats.redisHttpCalls += 125;
  const failures = checkPerformance(run).join('\n');
  assert.match(failures, /list-acled-events: wrong paid account mix/);
  assert.match(failures, /get-pizzint-status: expected 2 distinct paths/);
  assert.match(failures, /list-ucdp-events: missing\/non-finite latency percentiles/);
  assert.match(failures, /ALL: expected 750 samples/);
  assert.match(failures, /Redis HTTP calls/);
});

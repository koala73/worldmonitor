import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkPerformance } from '../perf/check-perf-gate.mjs';
import budgets from '../perf/p99-budgets.json' with { type: 'json' };

function recordedRun() {
  const endpoints = {};
  for (const [name, b] of Object.entries(budgets.endpoints)) {
    endpoints[name] = {
      count: b.samples, p50: 14, p95: 38, p99: b.currentP99Ms, errPct: 0,
      distinctPaths: b.distinctPaths, paidSamples: [9, 9],
    };
  }
  return { endpoints, droppedIterations: 0, backendStats: { redisHttpCalls: 1205 } };
}

test('performance gate accepts the measured run and rejects each original p99', () => {
  assert.deepEqual(checkPerformance(recordedRun()), []);
  for (const [name, b] of Object.entries(budgets.endpoints)) {
    const run = recordedRun();
    run.endpoints[name].p99 = b.baselineP99Ms;
    assert.ok(checkPerformance(run).some(reason => reason.startsWith(name + ': p99')), name);
  }
});

test('performance gate requires both accounts, distinct URLs, full volume and bounded Redis calls', () => {
  const run = recordedRun();
  run.endpoints['list-acled-events'].paidSamples = [18, 0];
  run.endpoints['get-pizzint-status'].distinctPaths = 1;
  run.endpoints.ALL.count--;
  run.backendStats.redisHttpCalls += 125;
  const failures = checkPerformance(run).join('\n');
  assert.match(failures, /list-acled-events: wrong paid account mix/);
  assert.match(failures, /get-pizzint-status: expected 2 distinct paths/);
  assert.match(failures, /ALL: expected 750 samples/);
  assert.match(failures, /Redis HTTP calls/);
});

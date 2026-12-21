#!/usr/bin/env node
/** Run the contract lock and a fixed-arrival-rate benchmark against the same build. */
import { readFileSync } from 'node:fs';
import { buildHotDomains } from './build-api.mjs';
import { runContractLock } from './contract-lock.mjs';
import { runLoadtest } from './run-loadtest.mjs';

const budgets = JSON.parse(readFileSync(new URL('./latency-budgets.json', import.meta.url), 'utf8'));

export function checkPerformance(summary) {
  const failures = [];
  if (summary.droppedIterations !== 0) {
    failures.push(`loadtest: droppedIterations=${String(summary.droppedIterations)}`);
  }
  const calls = summary.backendStats?.redisHttpCalls;
  if (!Number.isInteger(calls) || calls <= 0 || calls > budgets.maxRedisHttpCalls) {
    failures.push(`Redis HTTP calls: expected 1 to ${budgets.maxRedisHttpCalls}, got ${calls}`);
  }

  for (const [ep, budget] of Object.entries(budgets.endpoints)) {
    const actual = summary.endpoints[ep];
    if (!actual) {
      failures.push(`${ep}: missing from k6 summary`);
      continue;
    }
    if (actual.count !== budget.samples) {
      failures.push(`${ep}: expected ${budget.samples} samples, got ${actual.count}`);
    }
    if (budget.distinctPaths !== undefined) {
      if (actual.distinctPaths !== budget.distinctPaths) {
        failures.push(`${ep}: expected ${budget.distinctPaths} distinct paths, got ${actual.distinctPaths}`);
      }
      if (actual.paidSamples?.length !== 2 || !actual.paidSamples.every(n => n === budgets.paidSamplesPerAccountPerRoute)) {
        failures.push(`${ep}: wrong paid account mix (${actual.paidSamples})`);
      }
    }
    if (actual.errPct !== 0) {
      failures.push(`${ep}: error rate ${actual.errPct}%`);
    }
    if (![actual.p50, actual.p95, actual.p99].every(Number.isFinite)) {
      failures.push(`${ep}: missing/non-finite latency percentiles`);
      continue;
    }
    // Gate on p95 (p99 over 125 samples rests on the 2nd-slowest request and
    // swings on shared-runner scheduling jitter; p99 stays reported in stdout).
    if (!(budget.maxP95Ms < budget.baselineP95Ms) || actual.p95 > budget.maxP95Ms) {
      failures.push(`${ep}: p95 ${actual.p95}ms, limit ${budget.maxP95Ms}ms, baseline ${budget.baselineP95Ms}ms`);
    }
  }
  return failures;
}

if (import.meta.main) {
  await buildHotDomains();
  for (const concurrent of [false, true]) {
    const contract = await runContractLock({ mode: 'verify', concurrent, rebuild: false });
    if (!contract.ok) process.exit(1);
  }

  const summary = await runLoadtest({ ...budgets.loadProfile, label: 'perf-gate', rebuild: false });
  const failures = checkPerformance(summary);
  if (failures.length > 0) {
    console.error('\n[perf:gate] FAILED');
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exit(1);
  }
  console.log('\n[perf:gate] PASS — contract lock, request mix, Redis call count and p95 budgets');
}

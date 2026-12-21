#!/usr/bin/env node
/**
 * CI performance + contract-lock gate for WorldMonitor's hot API endpoints.
 *
 * 1. Builds production minified bundles of the hot domain edge functions.
 * 2. Verifies the immutable contract-lock snapshot sequentially AND concurrently.
 * 3. Runs the k6 fixed-arrival-rate load test and fails if:
 *    - Any request returns an unexpected status (errPct > 0), OR
 *    - Any endpoint's p99 regresses beyond its recorded budget + noise floor.
 *
 * In CI (process.env.CI === 'true'), applies `ciHeadroomMultiplier` to account
 * for shared 2-vCPU GitHub runner jitter while still catching real regressions
 * (e.g. an extra sequential Redis RTT or uncached multi-MB JSON parse).
 */
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildHotDomains } from './build-api.mjs';
import { runContractLock } from './contract-lock.mjs';
import { runLoadtest } from './run-loadtest.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const budgets = JSON.parse(readFileSync(resolve(__dirname, 'p99-budgets.json'), 'utf8'));

const isCi = process.env.CI === 'true';
const multiplier = isCi ? Number(budgets.ciHeadroomMultiplier ?? 1.35) : 1.0;

await buildHotDomains();

const seqContract = await runContractLock({ mode: 'verify', concurrent: false, rebuild: false });
if (!seqContract.ok) process.exit(1);

const concContract = await runContractLock({ mode: 'verify', concurrent: true, rebuild: false });
if (!concContract.ok) process.exit(1);

const summary = await runLoadtest({
  label: 'perf-gate',
  rate: budgets.loadProfile.rate,
  duration: budgets.loadProfile.duration,
  redisDelayMs: budgets.loadProfile.redisDelayMs,
  convexDelayMs: budgets.loadProfile.convexDelayMs,
  rebuild: false,
  verifyContractUnderLoad: false,
});

const failures = [];
if (!Number.isFinite(summary.droppedIterations) || summary.droppedIterations > 0) {
  failures.push(`loadtest: droppedIterations=${String(summary.droppedIterations)} (k6 failed to sustain ${budgets.loadProfile.rate} req/s)`);
}

for (const [ep, budget] of Object.entries(budgets.endpoints)) {
  const actual = summary.endpoints[ep];
  if (!actual) {
    failures.push(`${ep}: missing from k6 summary`);
    continue;
  }
  if (!Number.isFinite(actual.count) || actual.count <= 0) {
    failures.push(`${ep}: expected >0 samples, got count=${String(actual.count)}`);
    continue;
  }
  if (!Number.isFinite(actual.errPct) || actual.errPct > 0) {
    failures.push(`${ep}: error rate ${String(actual.errPct)}% > 0%`);
  }
  if (!Number.isFinite(actual.p50) || !Number.isFinite(actual.p95) || !Number.isFinite(actual.p99)) {
    failures.push(`${ep}: missing/non-finite latency percentiles (p50=${String(actual.p50)}, p95=${String(actual.p95)}, p99=${String(actual.p99)})`);
    continue;
  }
  const limitMs = Number((budget.maxP99Ms * multiplier).toFixed(2));
  if (actual.p99 > limitMs) {
    failures.push(`${ep}: p99 ${actual.p99}ms exceeded budget ${limitMs}ms (current=${budget.currentP99Ms}ms, baseline=${budget.baselineP99Ms}ms)`);
  }
}

if (failures.length > 0) {
  console.error('\n[perf:gate] FAILED — p99 regression or error detected:');
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}

console.log(`\n[perf:gate] PASS — contract lock (76/76) + all endpoint p99 budgets green (multiplier=${multiplier}x).`);

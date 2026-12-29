#!/usr/bin/env node
// Uphill synthetic metrics: the latest DebugBear synthetic test of each monitored page.
//
// DebugBear loads each page once a day on a throttled device (mobile: 4x CPU,
// 150 ms RTT, 1.6 Mbps; desktop: 40 ms RTT, 8 Mbps) from a fixed region. Unlike
// CrUX this isolates the page from the visitor's device and cache, so it shows
// main-thread and payload cost that fast field devices hide. It still measures
// production, not the checked-out revision.

import { appendFileSync } from 'node:fs';
import { loadEnvFile } from '../../../scripts/_env-file.mjs';

const PROJECT_ID = '103025';
// The daily schedule runs every 24 hours; two missed runs make a result stale.
const STALE_AFTER_MS = 48 * 60 * 60 * 1000;

const out = process.env.UPHILL_METRICS;
if (!out) {
  console.error('synthetic: UPHILL_METRICS is not set; run this through `npx uphill`.');
  process.exit(2);
}

loadEnvFile(import.meta.url, { only: ['DEBUGBEAR_API_KEY'] });
const key = process.env.DEBUGBEAR_API_KEY;
if (!key) {
  console.error('synthetic: DEBUGBEAR_API_KEY is not set (env or .env.local; WM_SEED_ENV_FILE points elsewhere).');
  process.exit(2);
}

const res = await fetch(`https://www.debugbear.com/api/v1/projects/${PROJECT_ID}/pageMetrics`, {
  headers: { 'x-api-key': key, 'User-Agent': 'worldmonitor-uphill/1' },
  signal: AbortSignal.timeout(30_000),
});
if (!res.ok) {
  console.error(`synthetic: DebugBear ${res.status}: ${(await res.text()).slice(0, 200)}`);
  process.exit(2);
}
const results = await res.json();
if (!Array.isArray(results) || results.length === 0) {
  console.error('synthetic: DebugBear returned no monitored pages.');
  process.exit(2);
}

const lines = [];
const seen = new Set();
// Dashboard items for the north-star metric; see the `skip` fallback below.
const firstDataItems = [];
for (const { page, metrics } of results) {
  const subject = page.formFactor === 'mobile' ? 'mobile' : 'desktop';
  const item = `"${new URL(page.url).pathname} ${page.region}"`;
  const id = `${subject} ${item}`;
  if (seen.has(id)) {
    console.error(`synthetic: two DebugBear pages share ${id}; give one a different URL or region.`);
    process.exit(2);
  }
  seen.add(id);

  // The baseline's default targets are Lighthouse's mobile control points. A
  // desktop line carries Lighthouse's desktop target, and Uphill scales `poor`
  // by the same ratio.
  const desktop = subject === 'desktop';
  const values = {
    lcp: [metrics['performance.largestContentfulPaint'], 'ms', desktop ? '1200ms' : null],
    tbt: [metrics['performance.totalBlockingTime'], 'ms', desktop ? '100ms' : null],
    cls: [metrics['performance.cumulativeLayoutShift'], '', null],
    'script-bytes': [metrics['pageWeight.script'], 'B', null],
  };
  // The north star (src/bootstrap/first-data-mark.ts): when the first real data
  // is on screen. Only the dashboard records it, so only the dashboard needs it.
  const dashboard = new URL(page.url).pathname === '/dashboard';
  if (dashboard) {
    values['first-data'] = [metrics['mark.wm:first-data'], 'ms', desktop ? '1s' : null];
    firstDataItems.push(`${subject}: first-data ${item}`);
  }
  // A metric cannot mix `skip` with values, so a missing value writes no line.
  // The coverage check is where a stale or incomplete test shows: without it a
  // dropped worst item would raise the score.
  const problems = [];
  const analyzedAt = Date.parse(metrics['analysis.date']);
  if (!Number.isFinite(analyzedAt)) problems.push('no test date');
  else if (Date.now() - analyzedAt > STALE_AFTER_MS) {
    problems.push(`latest test is ${Math.round((Date.now() - analyzedAt) / 3_600_000)} h old`);
  }
  const missing = Object.keys(values).filter((name) => typeof values[name][0] !== 'number');
  if (missing.length > 0) problems.push(`no ${missing.join(', ')} in the latest test`);
  lines.push(problems.length === 0
    ? `${subject}: coverage ${item} pass`
    : `${subject}: coverage ${item} fail note "${problems.join('; ')}"`);

  for (const [name, [value, unit, target]] of Object.entries(values)) {
    if (typeof value !== 'number') continue;
    lines.push(`${subject}: ${name} ${item} ${value}${unit}${target ? ` target ${target}` : ''}`);
  }
}

// A metric with no line at all is an Uphill error, and `skip` cannot mix with
// values. So only when no dashboard test has the mark yet, as before it first
// shipped, does every item read `skip`; the coverage checks above still fail.
if (!lines.some((line) => firstDataItems.some((prefix) => line.startsWith(`${prefix} `)))) {
  for (const prefix of firstDataItems) lines.push(`${prefix} skip`);
}

appendFileSync(out, `${lines.join('\n')}\n`);

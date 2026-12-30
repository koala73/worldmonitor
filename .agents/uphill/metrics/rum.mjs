#!/usr/bin/env node
// Uphill RUM metrics: the dashboard north star, time until real data is on
// screen, as sampled visitors saw it.
//
// src/bootstrap/first-data-mark.ts reports it to DebugBear RUM as `metric4`
// (ms from navigation start) on the 10% of page views the collector samples.
// CrUX has no custom timings, so this is the only field source for it. Like
// field.mjs it describes production, not the checked-out revision.

import { appendFileSync } from 'node:fs';
import { loadEnvFile } from '../../../scripts/_env-file.mjs';

const PROJECT_ID = '103025';
const PAGE = '/dashboard';
const WINDOW_DAYS = 7;
// Fewer samples than this make the p75 too noisy to score a change by.
const MIN_SAMPLES = 50;
const SUBJECTS = { mobile: 'phone', desktop: 'desktop' };

const out = process.env.UPHILL_METRICS;
if (!out) {
  console.error('rum: UPHILL_METRICS is not set; run this through `npx uphill`.');
  process.exit(2);
}

loadEnvFile(import.meta.url, { only: ['DEBUGBEAR_API_KEY'] });
const key = process.env.DEBUGBEAR_API_KEY;
if (!key) {
  console.error('rum: DEBUGBEAR_API_KEY is not set (env or .env.local; WM_SEED_ENV_FILE points elsewhere).');
  process.exit(2);
}

const to = new Date();
const from = new Date(to.getTime() - WINDOW_DAYS * 24 * 60 * 60 * 1000);
// Filters are flat query parameters; a `filters` JSON parameter is a 400.
const params = new URLSearchParams({
  from: from.toISOString(),
  to: to.toISOString(),
  metrics: 'metric4',
  groupBy: 'device',
  stat: 'p75',
  urlPath: PAGE,
});
const res = await fetch(`https://www.debugbear.com/api/v1/project/${PROJECT_ID}/rumMetrics?${params}`, {
  headers: { 'x-api-key': key, 'User-Agent': 'worldmonitor-uphill/1' },
  signal: AbortSignal.timeout(30_000),
});
if (!res.ok) {
  console.error(`rum: DebugBear ${res.status}: ${(await res.text()).slice(0, 200)}`);
  process.exit(2);
}
const body = await res.json();
const rows = Array.isArray(body?.metric4) ? body.metric4 : [];

const lines = [];
const timings = [];
for (const [device, subject] of Object.entries(SUBJECTS)) {
  const row = rows.find((r) => r?.device === device);
  const count = typeof row?.count === 'number' ? row.count : 0;
  if (count < MIN_SAMPLES || typeof row?.value !== 'number') {
    lines.push(`${subject}: coverage ${PAGE} fail note "${count} first-data samples in ${WINDOW_DAYS} days; need ${MIN_SAMPLES}"`);
    continue;
  }
  lines.push(`${subject}: coverage ${PAGE} pass`);
  timings.push(`${subject}: first-data ${PAGE} ${Math.round(row.value)}ms`);
}
// A metric cannot mix `skip` with values, so a thin device writes no timing
// line and the coverage check carries the gap. Only when no device has enough
// samples, as before the mark first shipped, does the metric read `skip`.
if (timings.length === 0) {
  for (const subject of Object.values(SUBJECTS)) timings.push(`${subject}: first-data ${PAGE} skip`);
}
lines.push(...timings);

appendFileSync(out, `${lines.join('\n')}\n`);

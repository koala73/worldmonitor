#!/usr/bin/env node
// Uphill data-health metrics: live production cache freshness and seeder health.
//
// Reads the public compact snapshot at `/api/health?compact=1` (overrideable via
// WM_HEALTH_URL). Surfaces creeping staleness and warning counts across all
// ~450 tracked Redis data keys before keys hit critical failure. Measures
// production, not the checked-out revision.

import { appendFileSync } from 'node:fs';

const out = process.env.UPHILL_METRICS;
if (!out) {
  console.error('data-health: UPHILL_METRICS is not set; run this through `npx uphill`.');
  process.exit(2);
}

const url = process.env.WM_HEALTH_URL || 'https://www.worldmonitor.app/api/health?compact=1';
const MAX_SNAPSHOT_AGE_MS = 15 * 60 * 1000;

const res = await fetch(url, {
  headers: { 'User-Agent': 'worldmonitor-uphill/1', Accept: 'application/json' },
  signal: AbortSignal.timeout(15_000),
});
if (!res.ok) {
  console.error(`data-health: ${url} returned ${res.status}: ${(await res.text()).slice(0, 200)}`);
  process.exit(2);
}

const payload = await res.json();
const summary = payload?.summary;
const checkedAtMs = Date.parse(payload?.checkedAt ?? '');
const lines = [];

const isFiniteCount = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;

const coverageProblems = [];
if (!summary || typeof summary.total !== 'number' || !Number.isFinite(summary.total) || summary.total <= 0) {
  coverageProblems.push('missing summary.total');
}
for (const field of ['ok', 'warn', 'crit', 'staleContent']) {
  if (!summary || !isFiniteCount(summary[field])) {
    coverageProblems.push(`missing summary.${field}`);
  }
}
if (!Number.isFinite(checkedAtMs)) {
  coverageProblems.push('missing checkedAt');
} else if (Date.now() - checkedAtMs > MAX_SNAPSHOT_AGE_MS) {
  coverageProblems.push(`snapshot is ${Math.round((Date.now() - checkedAtMs) / 60_000)}m old`);
}

lines.push(
  coverageProblems.length === 0
    ? 'coverage pass'
    : `coverage fail note "${coverageProblems.join('; ').replace(/[\r\n]+/g, ' ').replace(/"/g, '\\"')}"`,
);

if (
  summary
  && typeof summary.total === 'number'
  && Number.isFinite(summary.total)
  && summary.total > 0
  && isFiniteCount(summary.ok)
  && isFiniteCount(summary.warn)
  && isFiniteCount(summary.crit)
  && isFiniteCount(summary.staleContent)
) {
  const { ok, warn, crit, staleContent } = summary;
  const freshPct = Number(((ok / summary.total) * 100).toFixed(2));
  const unhealthy = warn + crit;

  lines.push(`fresh-pct ${freshPct}`);
  lines.push(`unhealthy-keys ${unhealthy}`);
  lines.push(
    crit === 0
      ? 'crit-zero pass'
      : `crit-zero fail note "${crit} critical data key(s)"`,
  );
  lines.push(
    staleContent === 0
      ? 'stale-content-zero pass'
      : `stale-content-zero fail note "${staleContent} stale-content key(s)"`,
  );
}

appendFileSync(out, `${lines.join('\n')}\n`);

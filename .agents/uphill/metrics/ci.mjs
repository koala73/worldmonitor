#!/usr/bin/env node
// Uphill CI metrics: main-branch Test workflow duration and pass rate.
//
// Queries the last 20 completed runs of `.github/workflows/test.yml` on `main`
// via `gh api`. Surfaces creeping test-suite latency and flaky main-branch
// failures. Measures GitHub Actions history, not the checked-out revision.

import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const out = process.env.UPHILL_METRICS;
if (!out) {
  console.error('ci: UPHILL_METRICS is not set; run this through `npx uphill`.');
  process.exit(2);
}

const REPO = process.env.WM_UPHILL_REPO || 'koala73/worldmonitor';
const SAMPLE_SIZE = 20;

let raw;
try {
  raw = execFileSync(
    'gh',
    ['api', `repos/${REPO}/actions/workflows/test.yml/runs?branch=main&status=completed&per_page=${SAMPLE_SIZE}`],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
} catch (err) {
  console.error(`ci: gh api failed: ${err.stderr || err.message}`);
  process.exit(2);
}

const data = JSON.parse(raw);
const runs = Array.isArray(data?.workflow_runs)
  ? data.workflow_runs.filter((run) => run.conclusion && run.conclusion !== 'cancelled' && run.conclusion !== 'skipped')
  : [];

const lines = [];
if (runs.length < 5) {
  lines.push(`coverage fail note "only ${runs.length} completed main Test runs found"`);
  appendFileSync(out, `${lines.join('\n')}\n`);
  process.exit(0);
}
lines.push('coverage pass');

const durationsSec = runs
  .map((run) => {
    const start = Date.parse(run.run_started_at || run.created_at || '');
    const end = Date.parse(run.updated_at || '');
    return Number.isFinite(start) && Number.isFinite(end) && end > start ? Math.round((end - start) / 1000) : null;
  })
  .filter((v) => v !== null)
  .sort((a, b) => a - b);

if (durationsSec.length > 0) {
  const p50 = durationsSec[Math.floor((durationsSec.length - 1) * 0.5)];
  const p90 = durationsSec[Math.min(durationsSec.length - 1, Math.ceil(durationsSec.length * 0.9) - 1)];
  lines.push(`test-p50 ${p50}s`);
  lines.push(`test-p90 ${p90}s`);
}

const passed = runs.filter((run) => run.conclusion === 'success').length;
const passPct = Number(((passed / runs.length) * 100).toFixed(1));
lines.push(`main-pass-pct ${passPct}`);

appendFileSync(out, `${lines.join('\n')}\n`);

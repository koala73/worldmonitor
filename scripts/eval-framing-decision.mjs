#!/usr/bin/env node
// Decision models against the media-framing judged set. The question, arms,
// runs and verdict are frozen in scripts/lib/framing-decision-eval.mjs.
//
//   node scripts/eval-framing-decision.mjs                  # score the captured runs offline, print the verdict
//   node scripts/eval-framing-decision.mjs --shas           # print the question, rule and fixture SHAs
//   node --env-file=.env.local scripts/eval-framing-decision.mjs --run incumbent-1
//   node --env-file=.env.local scripts/eval-framing-decision.mjs --run jev-1
//
// --run makes paid calls (about $0.005 for a candidate run) and appends the run
// to docs/research/media-framing-eval/decision-runs.json. It refuses a run name
// outside the frozen list, a run already captured, a 401/402/403, and a
// candidate run with more than 5% of rows unanswered.
import { renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  ARMS, CANDIDATE_RUNS, CAPTURE_URL, DECISIONS_ENDPOINT, FROZEN, INCUMBENT_RUNS, MAX_UNANSWERED_SHARE,
  QUESTION_SHA, RULE_SHA, buildFramingDecisionRequest, fixtureShaOf, loadEvalSet, parseFramingDecision,
  lockCapture, readCapture, readCaptureFile, scoreRun, verdict, withFallback,
} from './lib/framing-decision-eval.mjs';

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] ?? '' : null; };
const rows = loadEvalSet();

if (args.includes('--shas')) {
  console.log(JSON.stringify({ questionSha: QUESTION_SHA, ruleSha: RULE_SHA, fixtureSha: fixtureShaOf(rows) }, null, 2));
  process.exit(0);
}

for (const [key, actual] of Object.entries({ questionSha: QUESTION_SHA, ruleSha: RULE_SHA, fixtureSha: fixtureShaOf(rows) })) {
  if (actual !== FROZEN[key]) { console.error(`${key} is ${actual}, frozen at ${FROZEN[key]}`); process.exit(2); }
}

const TIMEOUT_MS = 4_000;
const CONCURRENCY = 6;

async function mapPool(items, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

// One request per row, one attempt, as a production caller on a budget would make it.
async function runCandidate(model, apiKey) {
  const statuses = new Map();
  const servedModels = new Set();
  let costUsd = 0;
  const latencies = [];
  const labels = await mapPool(rows, async (row) => {
    const started = performance.now();
    try {
      const response = await fetch(DECISIONS_ENDPOINT, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'User-Agent': 'WorldMonitor-Eval/1.0' },
        body: JSON.stringify(buildFramingDecisionRequest(row, model)),
      });
      statuses.set(response.status, (statuses.get(response.status) || 0) + 1);
      if (!response.ok) return '';
      const body = await response.json();
      latencies.push(Math.round(performance.now() - started));
      if (typeof body?.model === 'string') servedModels.add(body.model);
      if (Number.isFinite(body?.usage?.cost)) costUsd += body.usage.cost;
      return parseFramingDecision(body) ?? '';
    } catch {
      statuses.set('error', (statuses.get('error') || 0) + 1);
      return '';
    }
  });
  latencies.sort((a, b) => a - b);
  return {
    labels,
    meta: {
      model, servedModels: [...servedModels], costUsd: Math.round(costUsd * 1e6) / 1e6, statuses: Object.fromEntries(statuses),
      p50Ms: latencies[Math.floor(latencies.length / 2)] ?? null, p95Ms: latencies[Math.floor(latencies.length * 0.95)] ?? null,
    },
  };
}

// The production labeller, called as the seeder calls it: per subject, 25 headlines a call.
async function runIncumbent() {
  const { classifyFramingBatch, HEADLINES_PER_CALL } = await import('./seed-media-framing.mjs');
  const byId = new Map();
  const models = new Set();
  for (const [subject, items] of Map.groupBy(rows, (row) => row.subject)) {
    for (let index = 0; index < items.length; index += HEADLINES_PER_CALL) {
      for (const { item, framing, model } of await classifyFramingBatch(subject, items.slice(index, index + HEADLINES_PER_CALL))) {
        byId.set(item.id, framing);
        models.add(model);
      }
    }
  }
  return { labels: rows.map((row) => byId.get(row.id) ?? ''), meta: { model: [...models].join(','), batch: HEADLINES_PER_CALL } };
}

const runName = flag('--run');
if (runName !== null) {
  const arm = ARMS.find((a) => CANDIDATE_RUNS[a.name].includes(runName));
  if (!arm && !INCUMBENT_RUNS.includes(runName)) { console.error(`--run must be one of ${[...INCUMBENT_RUNS, ...Object.values(CANDIDATE_RUNS).flat()].join(', ')}`); process.exit(2); }
  const apiKey = (process.env.OPENROUTER_API_KEY ?? '').trim();
  if (!apiKey) { console.error('missing OPENROUTER_API_KEY'); process.exit(2); }
  // Held from the already-captured check to the write, and released on any exit.
  process.on('exit', lockCapture());
  const existing = readCapture();
  if (existing.runs[runName]) { console.error(`${runName} is already captured; a captured run is never replaced`); process.exit(2); }

  const { labels, meta } = arm ? await runCandidate(arm.model, apiKey) : await runIncumbent();
  const unanswered = labels.filter((label) => !label).length;
  const refused = [401, 402, 403].filter((status) => meta.statuses?.[status]);
  if (refused.length) { console.error(`refusing to capture: HTTP ${refused.join(', ')}`); process.exit(1); }
  // The incumbent reports no statuses, so a run cut short by a refused key shows only as unlabelled rows.
  if (unanswered / rows.length > MAX_UNANSWERED_SHARE) { console.error(`refusing to capture: ${unanswered} of ${rows.length} rows unanswered (${JSON.stringify(meta.statuses)})`); process.exit(1); }

  // Re-read before writing: the lock keeps other collections out, not a hand edit.
  const path = fileURLToPath(CAPTURE_URL);
  const capture = readCaptureFile() ?? { frozen: FROZEN, runs: {} };
  if (capture.runs[runName]) { console.error(`${runName} was captured meanwhile; a captured run is never replaced`); process.exit(2); }
  capture.runs[runName] = { capturedAt: new Date().toISOString(), ...meta, unanswered, labels };
  writeFileSync(`${path}.tmp`, `${JSON.stringify(capture, null, 1)}\n`);
  renameSync(`${path}.tmp`, path);
  console.log(`captured ${runName}: ${rows.length - unanswered} of ${rows.length} labelled`, JSON.stringify(meta));
}

const { runs, meta } = readCapture();
const reference = rows.map((row) => row.reference);
const pct = (value) => `${(value * 100).toFixed(1)}%`;
console.log('\nrun            acc     macroF1  falseSlant  missedSlant  hostile  unanswered');
for (const name of [...INCUMBENT_RUNS, ...Object.values(CANDIDATE_RUNS).flat()]) {
  if (!runs[name]) continue;
  const pairIndex = Object.values(CANDIDATE_RUNS).map((list) => list.indexOf(name)).find((i) => i >= 0);
  const paired = pairIndex === undefined ? null : runs[INCUMBENT_RUNS[pairIndex]];
  const s = scoreRun(reference, paired ? withFallback(runs[name], paired) : runs[name]);
  console.log(`${name.padEnd(14)} ${pct(s.accuracy).padEnd(7)} ${s.macroF1.toFixed(3).padEnd(8)} ${String(s.falseSlant).padEnd(11)} ${String(s.missedSlant).padEnd(12)} ${`${s.hostileCaught}/3`.padEnd(8)} ${meta[name]?.unanswered ?? 0}`);
}
for (const arm of ARMS) {
  const v = verdict(reference, runs, arm.name);
  const role = arm.primary ? 'PRIMARY' : 'diagnostic, decides nothing';
  if (!v.complete) { console.log(`\n${arm.name} (${role}): INCOMPLETE, ${v.reason}`); continue; }
  console.log(`\n${arm.name} (${role}): ${v.pass ? 'GO' : 'NO-GO'}  ${JSON.stringify(v.conditions)}`);
}

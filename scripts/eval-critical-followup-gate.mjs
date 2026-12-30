#!/usr/bin/env node
// Scores the critical follow-up gate (scripts/lib/critical-followup-gate.cjs)
// on 399 production headlines the classifier labelled critical, 2026-12-22 to
// 12-30: all 129 broadcasts and 270 others that matched a realtime rule. Two
// labellers judged them without seeing each other's or the models' answers.
//
//   node scripts/eval-critical-followup-gate.mjs            score the stored runs
//   node scripts/eval-critical-followup-gate.mjs --capture  ask both models twice (about $0.02)
//
// GO needs both runs to pass every line of RULE, fixed before the first run:
// a wrongly demoted event is a missed alert, so that side is nearly zero.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const { checkFollowUp } = createRequire(import.meta.url)('./lib/critical-followup-gate.cjs');
const FIXTURE = new URL('../tests/fixtures/critical-followup-heldout.json', import.meta.url);

export const RULE = {
  // Headlines both labellers call an event, with no doubt from either.
  maxClearEventsDemoted: 1,
  // The same, among those that were broadcast to 15 or more subscribers.
  maxBroadcastEventsDemoted: 0,
  // Share of headlines both labellers call a follow-up, with no doubt.
  minClearFollowUpsCaught: 0.4,
  maxUnanswered: 0.02,
};
export const RUNS = ['run-1', 'run-2'];

export function score(rows, run) {
  const at = (keep) => rows.filter(keep);
  const demoted = (r) => r.runs[run].followUp;
  const clearEvents = at((r) => r.labels.every((l) => l === 'E'));
  const clearFollowUps = at((r) => r.labels.every((l) => l === 'N'));
  const unanswered = at((r) => r.runs[run].jev?.error || r.runs[run].gemini?.error);
  return {
    clearEvents: clearEvents.length,
    clearEventsDemoted: clearEvents.filter(demoted).map((r) => r.title),
    broadcastEventsDemoted: clearEvents.filter((r) => r.sent >= 15 && demoted(r)).map((r) => r.title),
    clearFollowUps: clearFollowUps.length,
    clearFollowUpsCaught: clearFollowUps.filter(demoted).length,
    unclearDemoted: at((r) => demoted(r) && !clearEvents.includes(r) && !clearFollowUps.includes(r)).map((r) => r.title),
    unanswered: unanswered.length / rows.length,
  };
}

export function verdict(rows) {
  const results = RUNS.map((run) => score(rows, run));
  const go = results.every((s) => s.clearEventsDemoted.length <= RULE.maxClearEventsDemoted
    && s.broadcastEventsDemoted.length <= RULE.maxBroadcastEventsDemoted
    && s.clearFollowUpsCaught / s.clearFollowUps >= RULE.minClearFollowUpsCaught
    && s.unanswered <= RULE.maxUnanswered);
  return { go, results };
}

async function capture(rows) {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error('OPENROUTER_API_KEY is not set');
  for (const run of RUNS) {
    if (rows.some((r) => r.runs?.[run])) throw new Error(`${run} is already recorded`);
    let next = 0;
    await Promise.all(Array.from({ length: 10 }, async () => {
      while (next < rows.length) {
        const row = rows[next++];
        row.runs = { ...row.runs, [run]: await checkFollowUp(row.title, { apiKey }) };
      }
    }));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const rows = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  if (process.argv.includes('--capture')) {
    await capture(rows);
    writeFileSync(FIXTURE, `${JSON.stringify(rows, null, 1)}\n`);
  }
  const { go, results } = verdict(rows);
  results.forEach((s, i) => console.log(RUNS[i], JSON.stringify(s, null, 2)));
  console.log(`VERDICT: ${go ? 'GO' : 'NO-GO'}`);
}

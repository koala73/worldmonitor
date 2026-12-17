#!/usr/bin/env node
// Decision models asked yes/no questions, many in one request (#8336).
// Questions, split and scoring: scripts/lib/decision-yesno-eval.mjs.
//
//   node scripts/eval-decision-yesno.mjs framing            # score the captured runs, offline
//   node scripts/eval-decision-yesno.mjs framing-valence    # favorable/critical read as good or bad news for the country
//   node scripts/eval-decision-yesno.mjs country
//   node --env-file=.env.local scripts/eval-decision-yesno.mjs framing --capture
//   node --env-file=.env.local scripts/eval-decision-yesno.mjs country --capture
//
// --capture makes paid calls (framing about $0.02, country about $1.60) for
// every run not yet stored, and keeps each answer's probability.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FRAMING_MODELS, HEADLINES_PER_CALL, buildFramingPrompt, parseFramingReply } from './seed-media-framing.mjs';
import {
  ARMS, COUNTRY_CAPTURE_URL, COUNTRY_SHAPES, DECISIONS_ENDPOINT, FRAMING_CAPTURE_URL, FRAMING_INCUMBENT_URL, FRAMING_QUESTIONS,
  FRAMING_VALENCE_CAPTURE_URL, FRAMING_VALENCE_INCUMBENT_URL, FRAMING_VALENCE_QUESTIONS, FRAMING_VALENCE_SET_URL, FRAMING_VALENCE_SYSTEM_PROMPT,
  PLAIN_FRAMING_THRESHOLDS, RUNS_PER_ARM, agreedLabel, buildCountryRequest, buildFramingRequest, countriesOf, countrySet, framingLabel, loadCountrySet, loadFramingSet,
  parseCountryAnswers, parseFramingAnswers, pickCountryThreshold, pickFramingThresholds, readCaptureFile, scoreCountry, scoreFraming, splitRows,
} from './lib/decision-yesno-eval.mjs';

const [task, ...flags] = process.argv.slice(2);
if (!['framing', 'framing-valence', 'country'].includes(task)) { console.error('usage: eval-decision-yesno.mjs framing|framing-valence|country [--capture] [--dev-only]'); process.exit(2); }

async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } }));
  return out;
}

// One request per row, one attempt, as a production caller on a budget would make it.
async function collect(rows, build, parse, { apiKey, timeoutMs, concurrency }) {
  const meta = { requests: 0, statuses: {}, costUsd: 0, inputTokens: 0, served: new Set(), ms: [] };
  const answers = await mapPool(rows, concurrency, async (row) => {
    const started = performance.now();
    meta.requests += 1;
    try {
      const response = await fetch(DECISIONS_ENDPOINT, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'User-Agent': 'WorldMonitor-Eval/1.0' },
        body: JSON.stringify(build(row)),
      });
      meta.statuses[response.status] = (meta.statuses[response.status] || 0) + 1;
      if (!response.ok) return null;
      const body = await response.json();
      meta.ms.push(Math.round(performance.now() - started));
      if (typeof body?.model === 'string') meta.served.add(body.model);
      meta.costUsd += body?.usage?.cost ?? 0;
      meta.inputTokens += body?.usage?.input_tokens ?? 0;
      return parse(body);
    } catch {
      meta.statuses.error = (meta.statuses.error || 0) + 1;
      return null;
    }
  });
  meta.ms.sort((a, b) => a - b);
  return {
    answers,
    meta: {
      capturedAt: new Date().toISOString(), requests: meta.requests, statuses: meta.statuses, served: [...meta.served],
      costUsd: Math.round(meta.costUsd * 1e6) / 1e6, inputTokens: meta.inputTokens,
      p50Ms: meta.ms[Math.floor(meta.ms.length / 2)] ?? null, p95Ms: meta.ms[Math.floor(meta.ms.length * 0.95)] ?? null,
      unanswered: answers.filter((answer) => !answer).length,
    },
  };
}

async function capture(url, runs, rowCount) {
  const apiKey = (process.env.OPENROUTER_API_KEY ?? '').trim();
  if (!apiKey) { console.error('missing OPENROUTER_API_KEY'); process.exit(2); }
  const path = fileURLToPath(url);
  mkdirSync(dirname(path), { recursive: true });
  for (const { name, run } of runs) {
    const stored = readCaptureFile(url) ?? { runs: {} };
    if (stored.runs[name]) continue;
    const { answers, meta } = await run(apiKey);
    if ([401, 402, 403].some((status) => meta.statuses[status])) { console.error(`${name}: refused, not stored ${JSON.stringify(meta.statuses)}`); process.exit(1); }
    if (meta.unanswered / rowCount > 0.05) { console.error(`${name}: ${meta.unanswered} of ${rowCount} unanswered, not stored ${JSON.stringify(meta.statuses)}`); process.exit(1); }
    stored.runs[name] = { ...meta, answers };
    writeFileSync(`${path}.tmp`, `${JSON.stringify(stored)}\n`);
    renameSync(`${path}.tmp`, path);
    console.log(`captured ${name}`, JSON.stringify({ ...meta, answers: undefined }));
  }
}

const pct = (value) => `${(value * 100).toFixed(1)}%`;
const runNames = ARMS.flatMap((arm) => Array.from({ length: RUNS_PER_ARM }, (_, i) => ({ arm, name: `${arm.name}-${i + 1}` })));

// The batched LLM under the good/bad rubric: the production call shape (25 headlines a call, one subject a call, temperature 0).
async function captureValenceIncumbent(rows) {
  const apiKey = (process.env.OPENROUTER_API_KEY ?? '').trim();
  const stored = readCaptureFile(FRAMING_VALENCE_INCUMBENT_URL) ?? { note: 'deepseek/deepseek-v4.1-flash under FRAMING_VALENCE_SYSTEM_PROMPT, 25 headlines a call, two runs, in file order.', runs: {} };
  for (const name of ['incumbent-1', 'incumbent-2']) {
    if (stored.runs[name]) continue;
    const labels = new Array(rows.length).fill('');
    const batches = [...Map.groupBy(rows.map((row, i) => ({ row, i })), ({ row }) => row.subject).entries()]
      .flatMap(([subject, items]) => Array.from({ length: Math.ceil(items.length / HEADLINES_PER_CALL) }, (_, k) => ({ subject, items: items.slice(k * HEADLINES_PER_CALL, (k + 1) * HEADLINES_PER_CALL) })));
    await mapPool(batches, 4, async ({ subject, items }) => {
      const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST', signal: AbortSignal.timeout(60_000),
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'User-Agent': 'WorldMonitor-Eval/1.0' },
        body: JSON.stringify({
          model: FRAMING_MODELS.openrouter, temperature: 0, reasoning: { enabled: false },
          messages: [{ role: 'system', content: FRAMING_VALENCE_SYSTEM_PROMPT }, { role: 'user', content: buildFramingPrompt(subject, items.map(({ row }) => row)) }],
        }),
      });
      if (!response.ok) { console.error(`${name}: HTTP ${response.status}, not stored`); process.exit(1); }
      const text = (await response.json())?.choices?.[0]?.message?.content ?? '';
      for (const [index, framing] of parseFramingReply(text, items.length)) labels[items[index].i] = framing;
    });
    const blank = labels.filter((label) => !label).length;
    if (blank / rows.length > 0.05) { console.error(`${name}: ${blank} of ${rows.length} unlabelled, not stored`); process.exit(1); }
    stored.runs[name] = { capturedAt: new Date().toISOString(), model: FRAMING_MODELS.openrouter, labels };
    writeFileSync(fileURLToPath(FRAMING_VALENCE_INCUMBENT_URL), `${JSON.stringify(stored)}\n`);
    console.log(`captured ${name}: ${blank} unlabelled`);
  }
}

if (task === 'framing' || task === 'framing-valence') {
  const valence = task === 'framing-valence';
  const allRows = loadFramingSet();
  // Under the good/bad reading the reference is the label two annotators agree on; rows they split on are not scored.
  const judged = valence ? Object.fromEntries(JSON.parse(readFileSync(FRAMING_VALENCE_SET_URL, 'utf8')).rows.map((row) => [row.id, agreedLabel(row.annotators)])) : null;
  const allReference = allRows.map((row) => (valence ? judged[row.id] : row.reference));
  const scored = allReference.map((label) => label !== '');
  const kept = (values) => values.filter((_, i) => scored[i]);
  const rows = kept(allRows);
  const reference = kept(allReference);
  const half = splitRows(rows.map((row, i) => ({ id: row.id, label: reference[i] })), (row) => row.label);
  const captureUrl = valence ? FRAMING_VALENCE_CAPTURE_URL : FRAMING_CAPTURE_URL;
  const incumbentUrl = valence ? FRAMING_VALENCE_INCUMBENT_URL : FRAMING_INCUMBENT_URL;
  const questions = valence ? FRAMING_VALENCE_QUESTIONS : FRAMING_QUESTIONS;
  if (flags.includes('--capture')) {
    if (valence) await captureValenceIncumbent(allRows);
    await capture(captureUrl, runNames.map(({ arm, name }) => ({
      name, run: (apiKey) => collect(allRows, (row) => buildFramingRequest(row, arm.model, questions), parseFramingAnswers, { apiKey, timeoutMs: 6_000, concurrency: 6 }),
    })), allRows.length);
  }
  const incumbent = readCaptureFile(incumbentUrl)?.runs ?? {};
  const stored = readCaptureFile(captureUrl)?.runs ?? {};
  const only = (values, which) => values.filter((_, i) => which === 'all' || half[i] === which);
  const line = (name, s, extra = '') => console.log(`  ${name.padEnd(12)} ${pct(s.accuracy).padEnd(7)} ${s.macroF1.toFixed(3).padEnd(8)} ${String(s.falseSlant).padEnd(11)} ${String(s.missedSlant).padEnd(12)} ${String(s.hostileCaught).padEnd(8)} ${extra}`);
  if (valence) console.log(`Good/bad-for-the-country reading: ${rows.length} of ${allRows.length} headlines scored, the two annotators split on ${allRows.length - rows.length}.`);
  const table = (title, which, thresholdsOf) => {
    const ref = only(reference, which);
    console.log(`\n${title}: ${ref.length} rows (${ref.filter((v) => v !== 'neutral').length} not neutral)\n  run          acc     macroF1  falseSlant  missedSlant  hostile  thresholds (critical/favorable/hostile)`);
    const inc = Object.entries(incumbent).map(([name, run]) => { const s = scoreFraming(ref, only(kept(run.labels), which)); line(name, s); return s; });
    const verdicts = {};
    for (const arm of ARMS) {
      const scores = runNames.filter((r) => r.arm === arm && stored[r.name]).map(({ name }) => {
        const answers = kept(stored[name].answers);
        const t = thresholdsOf(answers);
        const s = scoreFraming(ref, only(answers.map((p) => framingLabel(p, t)), which));
        line(name, s, `${t.critical}/${t.favorable}/${t.hostile}`);
        return s;
      });
      if (scores.length === RUNS_PER_ARM && inc.length) {
        verdicts[arm.name] = Math.min(...scores.map((s) => s.macroF1)) > Math.max(...inc.map((s) => s.macroF1))
          && Math.max(...scores.map((s) => s.falseSlant)) <= Math.max(...inc.map((s) => s.falseSlant))
          && Math.max(...scores.map((s) => s.missedSlant)) <= Math.max(...inc.map((s) => s.missedSlant));
      }
    }
    return verdicts;
  };
  const tunedOnDev = (answers) => pickFramingThresholds(only(reference, 'dev'), only(answers, 'dev'));
  if (flags.includes('--dev-only')) {
    table('Dev half, every threshold 0.5', 'dev', () => PLAIN_FRAMING_THRESHOLDS);
    table('Dev half, thresholds picked on the dev half (fitted, not a result)', 'dev', tunedOnDev);
    process.exit(0);
  }
  const plain = table('All rows, every threshold 0.5', 'all', () => PLAIN_FRAMING_THRESHOLDS);
  const tuned = table('Holdout half, thresholds picked on the dev half', 'holdout', tunedOnDev);
  console.log('\nBeats the batched LLM (worst run above its best macro-F1, no more false or missed slants than its worst run):');
  for (const arm of ARMS) console.log(`  ${arm.name.padEnd(8)} all rows at 0.5: ${plain[arm.name] ?? 'not run'}   holdout, tuned: ${tuned[arm.name] ?? 'not run'}`);
  for (const { name } of runNames) if (stored[name]) console.log(`  ${name}: p50 ${stored[name].p50Ms}ms, $${(stored[name].costUsd / allRows.length * 1000).toFixed(3)} per 1,000, ${Math.round(stored[name].inputTokens / stored[name].requests)} input tokens a request`);
}

if (task === 'country') {
  const set = loadCountrySet();
  const { rows } = set;
  const half = splitRows(rows, (row) => (row.annotators.first.length ? 'some' : 'none'));
  const names = (shape) => countriesOf(set, shape);
  if (flags.includes('--capture')) {
    await capture(COUNTRY_CAPTURE_URL, COUNTRY_SHAPES.flatMap((shape) => runNames.map(({ arm, name }) => ({
      name: `${shape}:${name}`,
      run: (apiKey) => collect(rows, (row) => buildCountryRequest(row, arm.model, names(shape)), (body) => parseCountryAnswers(body, Object.keys(names(shape))), { apiKey, timeoutMs: 15_000, concurrency: 4 }),
    }))), rows.length);
  }
  const stored = readCaptureFile(COUNTRY_CAPTURE_URL)?.runs ?? {};
  const only = (values, which) => values.filter((_, i) => which === 'all' || half[i] === which);
  const line = (name, s, extra = '') => console.log(`  ${name.padEnd(14)} ${String(s.correct).padEnd(8)} ${String(s.wrong).padEnd(6)} ${String(s.missed).padEnd(7)} ${extra}`);
  const beats = {};
  for (const shape of COUNTRY_SHAPES) {
    const universe = Object.keys(names(shape));
    const matcher = shape === 'panel' ? 'panel' : 'mention';
    for (const [title, which] of [['all rows, threshold 0.5', 'all'], ['holdout half, threshold picked on the dev half', 'holdout']]) {
      const subset = only(rows, which);
      console.log(`\n${shape === 'panel' ? '23 panel countries' : 'All 249 countries'}, ${title}: ${subset.length} headlines\n  arm            correct  wrong  missed  threshold`);
      const incumbents = Object.fromEntries(['panel', 'mention'].map((m) => [m, scoreCountry(subset, subset.map((row) => row.matchers[m]), universe)]));
      for (const [m, s] of Object.entries(incumbents)) line(`${m} matcher`, s, m === matcher ? '(to beat)' : '');
      for (const arm of ARMS) {
        const scores = runNames.filter((r) => r.arm === arm && stored[`${shape}:${r.name}`]).map(({ name }) => {
          const answers = stored[`${shape}:${name}`].answers;
          const t = which === 'all' ? 0.5 : pickCountryThreshold(only(rows, 'dev'), only(answers, 'dev'), universe);
          const s = scoreCountry(subset, only(answers, which).map((p) => countrySet(p, t)), universe);
          line(name, s, String(t));
          return s;
        });
        if (scores.length === RUNS_PER_ARM) {
          beats[`${arm.name} ${shape} ${which}`] = Math.min(...scores.map((s) => s.correct)) > incumbents[matcher].correct && Math.max(...scores.map((s) => s.wrong)) <= incumbents[matcher].wrong;
        }
      }
    }
  }
  console.log('\nBeats the matcher (worst run has more correct rows and no more wrong ones):');
  for (const [key, value] of Object.entries(beats)) console.log(`  ${key}: ${value}`);
  for (const [name, run] of Object.entries(stored)) console.log(`  ${name}: p50 ${run.p50Ms}ms, $${(run.costUsd / rows.length * 1000).toFixed(2)} per 1,000, ${Math.round(run.inputTokens / run.requests)} input tokens a request, unanswered ${run.unanswered}`);
}

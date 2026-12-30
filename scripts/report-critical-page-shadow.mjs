#!/usr/bin/env node
/**
 * Does the two-model page decision beat today's label and rules? Read-only.
 *
 *   node scripts/report-critical-page-shadow.mjs                    # tallies
 *   node scripts/report-critical-page-shadow.mjs --export <dir>     # blind.txt to label, key.json to score
 *   node scripts/report-critical-page-shadow.mjs --score <dir> <labels-a> <labels-b>
 *
 * The rows come from scripts/lib/critical-page-shadow.cjs. The labelling brief
 * and the rule that decides the trial, both fixed before any live row was read,
 * are in docs/research/critical-page-decision/README.md.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getRedisCredentials, loadEnvFile, redisCommand } from './_seed-utils.mjs';

const { COUNTS_KEY, LOG_KEY, QUESTION_SET, pageDecision, pageVote, pagesToday } = createRequire(import.meta.url)('./lib/critical-page-shadow.cjs');

const DAY_MS = 86_400_000;
const MIN_DAYS = 7;
const MIN_PAGES = 100;
const MAX_FAILED = 0.05;
const GATE_PRECISION = 0.9;
/** Labelled headlines per group. Every group is weighted back to its full size. */
const SAMPLE = { bothPage: 150, todayOnly: 250, modelsOnly: 250, oneModel: 150, nobody: 100 };

export function groupOf(row) {
  const models = pageDecision(row);
  if (models === null) return 'failed';
  const today = pagesToday(row);
  if (today && models) return 'bothPage';
  if (today) return 'todayOnly';
  if (models) return 'modelsOnly';
  return pageVote(row.jev) || pageVote(row.gemini) ? 'oneModel' : 'nobody';
}

/** The first row of each title in this question set, by group. */
export function groupRows(rows) {
  const groups = { bothPage: [], todayOnly: [], modelsOnly: [], oneModel: [], nobody: [], failed: [] };
  const seen = new Set();
  for (const row of [...rows].sort((a, b) => a.at - b.at)) {
    if (row.q !== QUESTION_SET || seen.has(row.title)) continue;
    seen.add(row.title);
    groups[groupOf(row)].push(row);
  }
  return groups;
}

const order = (title) => createHash('sha256').update(title).digest('hex');
const byHash = (a, b) => (order(a.title) < order(b.title) ? -1 : 1);

/** The rows to label, in an order that says nothing about their group. */
export function sampleToLabel(groups) {
  return Object.entries(SAMPLE).flatMap(([group, size]) => {
    const picked = [...groups[group]].sort(byHash).slice(0, size);
    return picked.map((row) => ({ title: row.title, group, weight: groups[group].length / picked.length, today: pagesToday(row), models: pageDecision(row) }));
  }).sort((a, b) => (order(`x${a.title}`) < order(`x${b.title}`) ? -1 : 1));
}

export function parseLabels(text, size) {
  const labels = new Array(size);
  for (const line of text.split('\n').map((l) => l.trim()).filter(Boolean)) {
    const [, index, label] = /^(\d+)\|([PN]\??)$/.exec(line) ?? [];
    if (label === undefined || Number(index) >= size || labels[index]) throw new Error(`Bad label line: ${line.slice(0, 80)}`);
    labels[index] = label;
  }
  const missing = Array.from(labels).filter((label) => !label).length;
  if (missing) throw new Error(`${missing} headlines have no label`);
  return labels;
}

function errors(rows, arm) {
  let missed = 0;
  let wrong = 0;
  for (const row of rows) {
    if (row.page && !row[arm]) missed += row.weight;
    if (!row.page && row[arm]) wrong += row.weight;
  }
  return { missed, wrong };
}

function seededRandom(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 95% interval of (models' errors - today's errors), resampling inside each group. */
function differenceInterval(rows, rounds = 2_000) {
  const random = seededRandom(1);
  const groups = Object.values(Object.groupBy(rows, (row) => row.group));
  const differences = Array.from({ length: rounds }, () => {
    let total = 0;
    for (const group of groups) {
      for (let i = 0; i < group.length; i++) {
        const row = group[Math.floor(random() * group.length)];
        total += row.weight * ((row.models !== row.page) - (row.today !== row.page));
      }
    }
    return total;
  }).sort((a, b) => a - b);
  return [differences[Math.floor(rounds * 0.025)], differences[Math.ceil(rounds * 0.975) - 1]];
}

/**
 * The verdict. Only headlines both labellers marked the same way, without `?`,
 * count. `nobody` rows are a 1 in 50 sample that neither decision pages, so they
 * cannot separate the two; the events in them are reported on their own.
 */
export function scoreTrial(key, labelsA, labelsB) {
  const { sample, days, failedShare } = key;
  const labelled = sample.map((row, i) => ({ ...row, a: labelsA[i], b: labelsB[i], page: labelsA[i] === 'P' }));
  const clear = labelled.filter((row) => row.a === row.b && !row.a.includes('?'));
  const scored = clear.filter((row) => row.group !== 'nobody');
  const today = errors(scored, 'today');
  const models = errors(scored, 'models');
  const interval = differenceInterval(scored);
  const held = scored.filter((row) => row.group === 'todayOnly');
  const heldRight = held.length ? held.filter((row) => !row.page).length / held.length : null;
  const pages = scored.filter((row) => row.page).length;

  const short = [
    days < MIN_DAYS && `${days.toFixed(1)} of ${MIN_DAYS} days`,
    pages < MIN_PAGES && `${pages} of ${MIN_PAGES} clear events to page`,
    failedShare > MAX_FAILED && `${(100 * failedShare).toFixed(1)}% of headlines got no answer, over ${100 * MAX_FAILED}%`,
  ].filter(Boolean);
  let verdict = 'keep-today';
  if (short.length) verdict = 'not-enough-evidence';
  else if (models.missed <= today.missed && models.wrong <= today.wrong && interval[1] < 0) verdict = 'replace';
  else if (heldRight !== null && heldRight >= GATE_PRECISION) verdict = 'hold-back-only';
  return {
    verdict, short, labelled: labelled.length, clear: clear.length, pages, today, models, interval, heldRight,
    missedByAll: clear.filter((row) => row.group === 'nobody' && row.page).length,
  };
}

function parseRows(values) {
  return values.flatMap((value) => {
    try { return [typeof value === 'string' ? JSON.parse(value) : value]; } catch { return []; }
  });
}

async function main([mode, dir, ...labelFiles]) {
  if (mode === '--score') {
    if (!dir || labelFiles.length !== 2) throw new Error('--score needs the export folder and two label files');
    const key = JSON.parse(readFileSync(join(dir, 'key.json'), 'utf8'));
    const [a, b] = labelFiles.map((file) => parseLabels(readFileSync(file, 'utf8'), key.sample.length));
    console.log(JSON.stringify(scoreTrial(key, a, b), null, 2));
    return;
  }
  if (mode && (mode !== '--export' || !dir)) throw new Error('Expected no option, --export <dir>, or --score <dir> <a> <b>');

  loadEnvFile(import.meta.url);
  const { url, token } = getRedisCredentials();
  const read = async (...command) => (await redisCommand(url, token, command, { timeoutMs: 30_000 })).result;
  const rows = parseRows(await read('LRANGE', LOG_KEY, '0', '-1') ?? []);
  if (rows.length === 0) { console.log('No page-shadow rows yet.'); return; }
  const counts = {};
  const flat = await read('HGETALL', COUNTS_KEY) ?? [];
  for (let i = 0; i < flat.length; i += 2) counts[flat[i]] = Number(flat[i + 1]);
  const total = (name) => Object.entries(counts).reduce((sum, [field, n]) => sum + (field.endsWith(`:${name}`) ? n : 0), 0);
  const groups = groupRows(rows);
  const from = Math.min(...rows.map((row) => row.at));
  const days = (Math.max(...rows.map((row) => row.at)) - from) / DAY_MS;
  const failedShare = total('failed') / Math.max(1, total('asked'));

  // What reached subscribers' critical rule, from the relay's own score log.
  const delivered = new Set(parseRows(await read('ZRANGEBYSCORE', 'shadow:score-log:v5', String(from), '+inf') ?? [])
    .filter((row) => row.severity === 'critical' && row.importanceScore >= 82).map((row) => row.title));
  const sent = (group) => groups[group].filter((row) => delivered.has(row.title)).length;

  console.log(`${days.toFixed(1)} days, ${total('asked')} headlines asked, ${total('failed')} without both answers`);
  console.log(`Both page: ${groups.bothPage.length} (${sent('bothPage')} met the critical alert rule)`);
  console.log(`Only today's path pages: ${groups.todayOnly.length} (${sent('todayOnly')} met the critical alert rule)`);
  console.log(`Only the models page: ${groups.modelsOnly.length}`);
  console.log(`One model alone would page: ${groups.oneModel.length}`);
  for (const group of ['todayOnly', 'modelsOnly']) {
    console.log(`\nNewest, ${group}:`);
    for (const row of groups[group].slice(-15).reverse()) console.log(`  ${new Date(row.at).toISOString().slice(0, 16)}Z [${row.llm}${row.guarded ? ', rule' : ''}] ${row.title}`);
  }
  if (mode === '--export') {
    const sample = sampleToLabel(groups);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'blind.txt'), `${sample.map((row, i) => `${i}|${row.title}`).join('\n')}\n`);
    writeFileSync(join(dir, 'key.json'), `${JSON.stringify({ questionSet: QUESTION_SET, days, failedShare, sample }, null, 1)}\n`);
    console.log(`\nWrote ${sample.length} headlines to ${dir}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = 1; });
}

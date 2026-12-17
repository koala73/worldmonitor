#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { getRedisCredentials, loadEnvFile, redisCommand } from './_seed-utils.mjs';
import { shadowTrial } from './lib/france-jev-shadow.mjs';

export async function readFranceShadow(redis, trial) {
  if (!trial) throw new Error('Expected FRANCE_JEV_SHADOW_START_UTC in YYYY-MM-DDTHH:mm:ssZ format');
  const rows = new Map();
  let cursor = '0';
  let pages = 0;
  do {
    if (++pages > 100) throw new Error('Shadow scan exceeded page limit');
    const [next, values] = await redis('HSCAN', trial.key, cursor, 'COUNT', '250');
    const pairs = Array.isArray(values) ? values : Object.entries(values).flat();
    if (typeof next !== 'string' || pairs.length % 2) throw new Error('Invalid shadow scan');
    for (let i = 0; i < pairs.length; i += 2) rows.set(pairs[i], pairs[i + 1]);
    cursor = next;
  } while (cursor !== '0');

  let geminiPending = 0;
  const jev = [];
  const gemini = [];
  const disagreements = [];
  const paired = { compared: 0, exact: 0, jevOnly: 0, geminiOnly: 0, differentClass: 0, jevMatchesRules: 0, geminiMatchesRules: 0 };
  for (const [id, raw] of rows) {
    if (raw === 'pending') continue;
    const row = JSON.parse(raw);
    if (row.pending === 'gemini') geminiPending++;
    if (row.pending !== 'jev') jev.push({ ...row, choice: row.jev });
    if (row.gemini) gemini.push({ ...row.gemini, rules: row.rules });
    if (!row.pending && row.gemini && !row.error && !row.gemini.error) {
      const other = row.gemini.choice;
      paired.compared++;
      if (row.jev === row.rules) paired.jevMatchesRules++;
      if (other === row.rules) paired.geminiMatchesRules++;
      if (row.jev === other) paired.exact++;
      else if (row.jev === 'none') paired.geminiOnly++;
      else if (other === 'none') paired.jevOnly++;
      else paired.differentClass++;
    }
    if ((row.pending !== 'jev' && !row.error && row.rules !== row.jev) ||
        (row.gemini && !row.gemini.error && row.rules !== row.gemini.choice)) {
      disagreements.push({ id, ...row });
    }
  }
  // Preserve the original top-level Jev metrics, including pre-Gemini history.
  return {
    reserved: rows.size, pending: rows.size - jev.length, ...summarize(jev, 'jevOnly'),
    gemini: { pending: geminiPending, ...summarize(gemini, 'geminiOnly') }, paired, disagreements,
  };
}

function summarize(rows, modelOnly) {
  const summary = {
    errors: {}, compared: 0, exact: 0, [modelOnly]: 0, rulesOnly: 0,
    differentClass: 0, reportedUsd: 0, missingCost: 0,
  };
  const times = [];
  for (const row of rows) {
    if (Number.isFinite(row.costUsd)) summary.reportedUsd += row.costUsd;
    else summary.missingCost++;
    if (row.error) {
      summary.errors[row.error] = (summary.errors[row.error] ?? 0) + 1;
      continue;
    }
    summary.compared++;
    times.push(row.ms);
    if (row.rules === row.choice) summary.exact++;
    else if (row.rules === 'none') summary[modelOnly]++;
    else if (row.choice === 'none') summary.rulesOnly++;
    else summary.differentClass++;
  }
  times.sort((a, b) => a - b);
  const percentile = p => times[Math.ceil(times.length * p) - 1] ?? null;
  return { ...summary, p50Ms: percentile(0.5), p95Ms: percentile(0.95) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  loadEnvFile(import.meta.url);
  const { url, token } = getRedisCredentials();
  const redis = async (...args) => (await redisCommand(url, token, args)).result;
  const trial = shadowTrial(process.env.FRANCE_JEV_SHADOW_START_UTC);
  const { disagreements, ...summary } = await readFranceShadow(redis, trial);
  console.log(JSON.stringify(process.argv.includes('--disagreements') ? { ...summary, disagreements } : summary, null, 2));
}

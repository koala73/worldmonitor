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

  const summary = {
    reserved: rows.size, pending: 0, errors: {}, compared: 0, exact: 0,
    jevOnly: 0, rulesOnly: 0, differentClass: 0, reportedUsd: 0, missingCost: 0,
  };
  const disagreements = [];
  const times = [];
  for (const [id, raw] of rows) {
    if (raw === 'pending') { summary.pending++; continue; }
    const row = JSON.parse(raw);
    if (Number.isFinite(row.costUsd)) summary.reportedUsd += row.costUsd;
    else summary.missingCost++;
    if (row.error) {
      summary.errors[row.error] = (summary.errors[row.error] ?? 0) + 1;
      continue;
    }
    summary.compared++;
    times.push(row.ms);
    if (row.rules === row.jev) { summary.exact++; continue; }
    if (row.rules === 'none') summary.jevOnly++;
    else if (row.jev === 'none') summary.rulesOnly++;
    else summary.differentClass++;
    disagreements.push({ id, ...row });
  }
  times.sort((a, b) => a - b);
  const percentile = p => times[Math.ceil(times.length * p) - 1] ?? null;
  return { ...summary, p50Ms: percentile(0.5), p95Ms: percentile(0.95), disagreements };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  loadEnvFile(import.meta.url);
  const { url, token } = getRedisCredentials();
  const redis = async (...args) => (await redisCommand(url, token, args)).result;
  const trial = shadowTrial(process.env.FRANCE_JEV_SHADOW_START_UTC);
  const { disagreements, ...summary } = await readFranceShadow(redis, trial);
  console.log(JSON.stringify(process.argv.includes('--disagreements') ? { ...summary, disagreements } : summary, null, 2));
}

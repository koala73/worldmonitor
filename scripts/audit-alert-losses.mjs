#!/usr/bin/env node
/**
 * Critical stories lost before the relay's classifier, for one UTC day. Read-only.
 *
 *   node --import tsx scripts/audit-alert-losses.mjs --date 2026-11-30
 *
 * Reads what scripts/capture-alert-reference.mjs recorded for the day (the
 * reference items and the capture ticks), plus the score log
 * (shadow:score-log:v5), and prints the reference stories, the ones that never
 * reached the classifier, the critical ones among them with the gate that
 * stopped each, and which cap to change. A day the capture did not observe
 * end to end prints INCOMPLETE. See scripts/lib/alert-loss-audit.mjs (#11492).
 */
import { loadEnvFile } from './_env-file.mjs';
import { RETENTION_DAYS, TICKS_KEY, auditLosses, dayKey, formatLossAudit } from './lib/alert-loss-audit.mjs';
import { classifyByKeyword } from '../server/worldmonitor/news/v1/_classifier.ts';

const SCORE_LOG_KEY = 'shadow:score-log:v5';
const SCORE_LOG_RETENTION_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
// Items published late in the day are labelled after midnight; the capture
// keeps updating the day's records through this window.
const SETTLE_MS = 6 * 60 * 60 * 1000;
const READ_VERBS = new Set(['HSCAN', 'ZRANGEBYSCORE']);

function parseDay(argv) {
  const date = argv.length === 1 && argv[0].startsWith('--date=') ? argv[0].slice(7) : argv.length === 2 && argv[0] === '--date' ? argv[1] : null;
  if (date === null) throw new Error('usage: audit-alert-losses.mjs --date YYYY-MM-DD');
  const from = Date.parse(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(from) || new Date(from).toISOString().slice(0, 10) !== date) {
    throw new Error('--date needs a real YYYY-MM-DD day');
  }
  if (from > Date.now()) throw new Error(`--date ${date} is in the future`);
  if (from < Date.now() - RETENTION_DAYS * DAY_MS) throw new Error(`--date ${date} is older than the capture's ${RETENTION_DAYS}-day retention`);
  if (from + DAY_MS + SETTLE_MS > Date.now()) throw new Error(`--date ${date} has not settled yet: labels keep arriving until 06:00 UTC the next day`);
  return { day: date, from, to: from + DAY_MS };
}

async function redis(url, token, commands) {
  const write = commands.find(([verb]) => !READ_VERBS.has(verb));
  if (write) throw new Error(`audit refused a ${write[0]} command`);
  const res = await fetch(`${url}/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'worldmonitor-alert-loss-audit/1.0' },
    body: JSON.stringify(commands),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Redis pipeline: HTTP ${res.status}`);
  return (await res.json()).map((row) => {
    if (row?.error) throw new Error(row.error);
    return row.result;
  });
}

const parseRows = (members) => (members ?? []).flatMap((m) => {
  try { return [JSON.parse(m)]; } catch { return []; }
});

async function dayItems(url, token, day) {
  const items = [];
  let cursor = '0';
  do {
    const [[next, flat]] = await redis(url, token, [['HSCAN', dayKey(day), cursor, 'COUNT', '1000']]);
    cursor = next;
    items.push(...parseRows(flat.filter((_, i) => i % 2 === 1)));
  } while (cursor !== '0');
  return items;
}

async function main() {
  const { day, from, to } = parseDay(process.argv.slice(2));
  loadEnvFile(import.meta.url);
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Missing UPSTASH_REDIS_REST_URL or UPSTASH_REDIS_REST_TOKEN');

  const scoreLogChecked = from >= Date.now() - SCORE_LOG_RETENTION_DAYS * DAY_MS;
  const [tickMembers, scoreMembers] = await redis(url, token, [
    ['ZRANGEBYSCORE', TICKS_KEY, String(from), String(to + SETTLE_MS)],
    ['ZRANGEBYSCORE', SCORE_LOG_KEY, String(from - SETTLE_MS), String(to + SETTLE_MS)],
  ]);
  const items = await dayItems(url, token, day);
  const audit = auditLosses({
    from,
    to,
    items,
    ticks: parseRows(tickMembers),
    scoreRows: scoreLogChecked ? parseRows(scoreMembers) : [],
    scoreLogChecked,
    isCritical: (title) => classifyByKeyword(title, 'full').level === 'critical',
  });
  console.log(`${items.length} reference items captured for ${day}`);
  for (const line of formatLossAudit(audit)) console.log(line);
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});

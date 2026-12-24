#!/usr/bin/env node
/**
 * Persists the daily #11492 pre-classifier loss summary (or a structured
 * failure sentinel when the audit crashed) to Redis for the unified Convex
 * readout engine. Sends no email on its own.
 *
 *   node --import tsx scripts/store-alert-preclassifier-summary.mjs \
 *     --date 2026-11-30 --summary summary.json [--run-url <url>]
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadEnvFile } from './_env-file.mjs';
import {
  SUMMARY_TTL_SECONDS,
  failureStatusKey,
  legacySummaryKey,
  summaryKey,
  validateSummaryForDay,
} from './lib/alert-preclassifier-summary.mts';

const USAGE =
  'usage: store-alert-preclassifier-summary.mjs --date YYYY-MM-DD [--summary <file.json>] [--run-url <url>]';

export function parseArgs(argv) {
  const args = { date: null, summary: null, runUrl: null };
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split(/=(.*)/s);
    if (flag === '--date' || flag === '--summary' || flag === '--run-url') {
      const value = inline ?? argv[++i];
      if (!value || value.startsWith('--')) throw new Error(`${flag} needs a value\n${USAGE}`);
      if (flag === '--date') args.date = value;
      else if (flag === '--summary') args.summary = value;
      else args.runUrl = value;
    } else {
      throw new Error(USAGE);
    }
  }
  const from = Date.parse(`${args.date ?? ''}T00:00:00Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(args.date ?? '') ||
    !Number.isFinite(from) ||
    new Date(from).toISOString().slice(0, 10) !== args.date
  ) {
    throw new Error('--date needs a real YYYY-MM-DD day');
  }
  return { day: args.date, summaryPath: args.summary, runUrl: args.runUrl };
}

export function readValidatedSummary(summaryPath, day) {
  if (!summaryPath) return { summary: null, reason: 'no summary path supplied' };
  if (!existsSync(summaryPath)) return { summary: null, reason: 'summary file missing (audit step failed)' };
  try {
    const parsed = JSON.parse(readFileSync(summaryPath, 'utf8'));
    const validated = validateSummaryForDay(parsed, day);
    if (!validated) return { summary: null, reason: `summary file invalid or day mismatch for ${day}` };
    if (validated.galleryChecksV1 === undefined || validated.pendingRetrospectives === undefined ||
        validated.excludedRetrospectives === undefined) {
      return { summary: null, reason: 'summary lacks retrospective verification fields; rerun the current audit' };
    }
    return { summary: validated, reason: null };
  } catch {
    return { summary: null, reason: 'summary file unreadable JSON' };
  }
}

export async function persistPreclassifierSummary({
  day,
  summaryPath = null,
  runUrl = null,
  redisUrl = process.env.UPSTASH_REDIS_REST_URL,
  redisToken = process.env.UPSTASH_REDIS_REST_TOKEN,
  fetchImpl = globalThis.fetch,
  now = Date.now(),
}) {
  if (!redisUrl || !redisToken) {
    throw new Error('Missing UPSTASH_REDIS_REST_URL or UPSTASH_REDIS_REST_TOKEN');
  }
  const { summary, reason } = readValidatedSummary(summaryPath, day);
  const ttl = String(SUMMARY_TTL_SECONDS);
  const commands = summary
    ? [
        ['SET', summaryKey(day), JSON.stringify(summary), 'EX', ttl],
        // Older readers page all losses as confirmed. Only mirror verified
        // days during rollout, removing stale legacy results on a pending day.
        summary.pendingRetrospectives
          ? ['DEL', legacySummaryKey(day)]
          : ['SET', legacySummaryKey(day), JSON.stringify(summary), 'EX', ttl],
        ['DEL', failureStatusKey(day)],
      ]
    : [
        [
          'SET',
          failureStatusKey(day),
          JSON.stringify({
            v: 1,
            day,
            status: 'failed',
            reason,
            runUrl,
            failedAt: now,
          }),
          'EX',
          ttl,
        ],
      ];

  const res = await fetchImpl(`${redisUrl}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${redisToken}`,
      'Content-Type': 'application/json',
      'User-Agent': 'worldmonitor-alert-preclassifier-summary/1.0',
    },
    body: JSON.stringify(commands),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Redis pipeline: HTTP ${res.status}`);
  const rows = await res.json();
  if (!Array.isArray(rows) || rows.length !== commands.length) {
    throw new Error('Redis pipeline returned unexpected shape');
  }
  for (const row of rows) {
    if (row?.error) throw new Error(String(row.error));
  }
  return summary
    ? { stored: 'summary', key: summaryKey(day), day }
    : { stored: 'failure_sentinel', key: failureStatusKey(day), day, reason };
}

async function main() {
  const { day, summaryPath, runUrl } = parseArgs(process.argv.slice(2));
  loadEnvFile(import.meta.url);
  const result = await persistPreclassifierSummary({ day, summaryPath, runUrl });
  console.log(JSON.stringify({ event: 'alert_preclassifier_summary_persisted', ...result }));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
}

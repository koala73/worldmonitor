#!/usr/bin/env node
// Stores the last result of the live video source audit, or why it has none, for the daily readout email
// (convex/readouts/specs/liveVideoSources.ts). Sends nothing itself.
// Run with: LIVE_VIDEO_AUDIT_REPORT=<file> node --import tsx scripts/store-live-video-audit.mjs
import { existsSync, readFileSync } from 'node:fs';
import { redisCommand, withRetry } from './_seed-utils.mjs';
import { DEFAULT_CATALOG } from './check-live-video-sources.mjs';
import { isMainModule } from './lib/main-module.mjs';
import { auditResult } from './report-live-video-audit.mjs';

const RESULT_KEY = 'shadow:live-video-audit:v1';
const FAILURE_KEY = 'shadow:live-video-audit-failure:v1';
const TTL_SECONDS = 30 * 24 * 60 * 60;
const MAX_REASON_CHARS = 300;

function readReport(path) {
  if (!path || !existsSync(path)) throw new Error('the check step wrote no report');
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error('the report is not valid JSON');
  }
}

/** A failed run gets its own key, so the last list of broken slots stays readable beside it. */
export async function storeAudit({ reportPath, runUrl, redisUrl, redisToken, catalog = DEFAULT_CATALOG, now = Date.now(), retryDelayMs = 1000 }) {
  if (!redisUrl || !redisToken) throw new Error('Missing UPSTASH_REDIS_REST_URL or UPSTASH_REDIS_REST_TOKEN');
  let key = RESULT_KEY;
  let record;
  try {
    record = { ...auditResult(readReport(reportPath), catalog), runUrl };
  } catch (error) {
    key = FAILURE_KEY;
    // The linked run has the canary URLs; in the email they would only make a phone scroll sideways.
    record = { failedAt: now, reason: error.message.replace(/https?:\/\/\S+\s*/g, '').slice(0, MAX_REASON_CHARS), runUrl };
  }
  await withRetry(() => redisCommand(redisUrl, redisToken, ['SET', key, JSON.stringify(record), 'EX', String(TTL_SECONDS)]), 2, retryDelayMs);
  return { key, ...(record.reason ? { reason: record.reason } : { findings: record.findings.length }) };
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const { LIVE_VIDEO_AUDIT_REPORT, RUN_URL, UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN } = process.env;
  try {
    console.log(JSON.stringify(await storeAudit({
      reportPath: LIVE_VIDEO_AUDIT_REPORT,
      runUrl: RUN_URL || null,
      redisUrl: UPSTASH_REDIS_REST_URL,
      redisToken: UPSTASH_REDIS_REST_TOKEN,
    })));
  } catch (error) {
    console.error(`Live video audit result was not stored: ${error.message}`);
    process.exitCode = 1;
  }
}

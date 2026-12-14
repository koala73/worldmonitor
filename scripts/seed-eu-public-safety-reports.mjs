#!/usr/bin/env node

import { loadEnvFile, CHROME_UA, runSeed } from './_seed-utils.mjs';
import { EU_PUBLIC_SAFETY_SOURCES } from '../shared/eu-public-safety-sources.ts';
import {
  createRedisReportRetentionStore,
  reportLastRunMetricsKey,
  runScheduledReportIngestion,
} from '../server/worldmonitor/news/v1/_report-retention.ts';

loadEnvFile(import.meta.url);

const CANONICAL_KEY = reportLastRunMetricsKey();
const CACHE_TTL = 5400; // 90 min >= 3x 30-min scheduled interval
const RSS_MAX_BYTES = 1_500_000;

export async function fetchFeedXml(feedUrl, signal) {
  try {
    const resp = await globalThis.fetch(feedUrl, {
      headers: {
        'User-Agent': CHROME_UA,
        Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.1',
      },
      redirect: 'follow',
      signal,
    });
    if (!resp.ok) {
      return { ok: false, errorCode: `HTTP_${resp.status}` };
    }
    const text = await resp.text();
    const bounded = text.length > RSS_MAX_BYTES ? text.slice(0, RSS_MAX_BYTES) : text;
    return { ok: true, xml: bounded };
  } catch (err) {
    const code = err && typeof err === 'object' && 'name' in err && err.name === 'AbortError'
      ? 'TIMEOUT'
      : 'FETCH_ERROR';
    return { ok: false, errorCode: code };
  }
}

export async function seedEuPublicSafetyReports() {
  const store = createRedisReportRetentionStore();
  return runScheduledReportIngestion(EU_PUBLIC_SAFETY_SOURCES, fetchFeedXml, store, {
    nowMs: Date.now(),
    perFeedTimeoutMs: 12_000,
  });
}

function validate(summary) {
  return Boolean(summary && typeof summary.finishedAt === 'number' && Array.isArray(summary.sources));
}

export function declareRecords(summary) {
  return (summary?.storedCount ?? 0) + (summary?.duplicateCount ?? 0) + (summary?.updatedCorrectionCount ?? 0);
}

const isMain = process.argv[1]?.endsWith('seed-eu-public-safety-reports.mjs');
if (isMain) {
  runSeed('news', 'eu-public-safety-reports', CANONICAL_KEY, seedEuPublicSafetyReports, {
    validateFn: validate,
    ttlSeconds: CACHE_TTL,
    sourceVersion: 'eu-public-safety-reports-v1',
    recordCount: declareRecords,
    declareRecords,
    schemaVersion: 1,
    maxStaleMin: 90,
  }).catch((err) => {
    const cause = err.cause ? ` (cause: ${err.cause.message || err.cause.code || err.cause})` : '';
    console.error('FATAL:', (err.message || err) + cause);
    process.exit(1);
  });
}

#!/usr/bin/env node

// IODA country reachability: a second internet-outage source next to
// Cloudflare Radar. For each watchlist country, fetch 28 days of IODA active
// probing and BGP readings, score the newest readings against the 28-day
// median, and publish one band per country (scripts/lib/ioda-connectivity.mjs).
//
// Railway service config (planned until provisioned):
//   - Service name: seed-ioda-connectivity
//   - rootDirectory: scripts
//   - startCommand: node seed-ioda-connectivity.mjs
//   - Cron schedule: "*/30 * * * *"
//
// Keyless. IODA's step at 28 days is 30 minutes, so a 30-minute cron reads
// every new bin once. Two requests per country, four at a time, stopping
// IODA_PUBLISH_RESERVE_MS before runSeed's fetch deadline.

import { pathToFileURL } from 'node:url';
import {
  loadEnvFile,
  CHROME_UA,
  runSeed,
  getRedisCredentials,
  redisCommand,
  allSettledWithConcurrency,
  markPreservableFetchFailure,
  withRetry,
} from './_seed-utils.mjs';
import {
  IODA_DATASOURCES,
  IODA_WATCHLIST,
  buildCountryRecord,
  pickSeries,
  rawSignalsUrl,
  scoreSeries,
} from './lib/ioda-connectivity.mjs';

export const IODA_CONNECTIVITY_KEY = 'infra:ioda-connectivity:v1';
export const IODA_ACTIVATION_KEY = 'seed-activated:infra:ioda-connectivity';
// 6h: twelve 30-minute runs. Readers show the publish time, and a reading
// older than six hours already scores as unknown inside the payload.
const CACHE_TTL = 21_600;
const CONCURRENCY = 4;
const REQUEST_TIMEOUT_MS = 20_000;
/**
 * The sweep stops this long before runSeed's fetch deadline, so it returns
 * what it measured before the deadline race rejects. Without it a slow IODA
 * spell (98 requests at up to 20s each, four at a time) outran the deadline
 * and exited 75 instead of publishing.
 */
export const IODA_PUBLISH_RESERVE_MS = 30_000;
/**
 * Publish only when at least this share of the watchlist was measured. A
 * mostly-unknown payload would replace a real one with "not measured"
 * everywhere, which hides more than serving the last good list does.
 */
export const MIN_MEASURED_SHARE = 0.5;

async function fetchSeries(fetchImpl, countryCode, datasource, nowMs, signal) {
  const resp = await fetchImpl(rawSignalsUrl(countryCode, datasource, nowMs), {
    headers: { 'User-Agent': CHROME_UA, Accept: 'application/json' },
    signal,
  });
  if (!resp.ok) throw new Error(`IODA ${countryCode} ${datasource}: HTTP ${resp.status}`);
  const body = await resp.json();
  if (body?.error) throw new Error(`IODA ${countryCode} ${datasource}: ${JSON.stringify(body.error).slice(0, 200)}`);
  return pickSeries(body, datasource);
}

/**
 * Score every watchlist country. A failed request reads as unknown for that
 * datasource, never as a carried-over normal, and so does one the run had no
 * time left to send. Throws when too few countries could be measured to
 * publish.
 */
export async function fetchIodaConnectivity({
  fetchImpl = (...args) => globalThis.fetch(...args),
  nowMs = Date.now(),
  watchlist = IODA_WATCHLIST,
  concurrency = CONCURRENCY,
  fetchDeadlineAtMs = Infinity,
} = {}) {
  let failedRequests = 0;
  let skippedRequests = 0;
  const stopAtMs = fetchDeadlineAtMs - IODA_PUBLISH_RESERVE_MS;
  const budget = new AbortController();
  const budgetTimer = Number.isFinite(stopAtMs)
    ? setTimeout(() => budget.abort(new Error('IODA: run budget spent')), Math.max(0, stopAtMs - Date.now()))
    : null;
  const results = await allSettledWithConcurrency(watchlist, concurrency, async ([code, name]) => {
    const scores = {};
    for (const datasource of IODA_DATASOURCES) {
      if (budget.signal.aborted || Date.now() >= stopAtMs) {
        skippedRequests += 1;
        scores[datasource] = { band: 'unknown', ratio: null, reason: 'fetch-failed' };
        continue;
      }
      try {
        const signal = AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), budget.signal]);
        const series = await fetchSeries(fetchImpl, code, datasource, nowMs, signal);
        scores[datasource] = scoreSeries(series, nowMs);
      } catch (err) {
        failedRequests += 1;
        console.warn(`  ${err?.message || err}`);
        scores[datasource] = { band: 'unknown', ratio: null, reason: 'fetch-failed' };
      }
    }
    return buildCountryRecord(code, name, scores);
  });
  if (budgetTimer) clearTimeout(budgetTimer);
  // The mapper catches every request error, so each result is fulfilled.
  const records = results.map((result) => result.value);
  const budgetSpent = budget.signal.aborted || skippedRequests > 0;
  const skipped = skippedRequests > 0 ? `, ${skippedRequests} skipped at the run budget` : '';

  const measured = records.filter((record) => record.band !== 'unknown').length;
  if (measured < Math.ceil(watchlist.length * MIN_MEASURED_SHARE)) {
    const error = markPreservableFetchFailure(new Error(`IODA: only ${measured}/${watchlist.length} countries measured (${failedRequests} failed requests${skipped}); keeping last good`));
    // A retry would start a fresh sweep with no time left before the deadline.
    if (budgetSpent) error.nonRetryable = true;
    throw error;
  }
  console.log(`  IODA: ${measured}/${watchlist.length} countries measured, ${failedRequests} failed requests${skipped}`);
  return { countries: records, measuredCount: measured, watchlistSize: watchlist.length };
}

export function validate(data) {
  return Boolean(data) && Array.isArray(data.countries) && data.countries.length > 0;
}

export function declareRecords(data) {
  return Number.isFinite(data?.measuredCount) ? data.measuredCount : 0;
}

/**
 * Set the permanent marker that turns health from EMPTY_ON_DEMAND into a real
 * alarm. A failure fails the run rather than being swallowed: if the producer
 * then stopped, the payload would expire with no marker and health would stay
 * quiet about the outage. The next run repairs it.
 */
export async function markIodaActivated(url, token, { command = redisCommand, delayMs = 1000 } = {}) {
  await withRetry(() => command(url, token, ['SET', IODA_ACTIVATION_KEY, '1']), 2, delayMs);
}

async function main() {
  loadEnvFile(import.meta.url);
  const { url, token } = getRedisCredentials();
  await runSeed('infra', 'ioda-connectivity', IODA_CONNECTIVITY_KEY, ({ fetchDeadlineAtMs }) => fetchIodaConnectivity({ fetchDeadlineAtMs }), {
    validateFn: validate,
    ttlSeconds: CACHE_TTL,
    lockTtlMs: 240_000,
    sourceVersion: 'ioda-raw-signals-28d-v1',
    declareRecords,
    schemaVersion: 1,
    maxStaleMin: 120,
    // An IODA outage keeps last-good; exit 0 while it is fresh, and let health alarm after that.
    allowPreservedFetchFailure: true,
    // The reader ships before the Railway service exists. Health stays soft
    // until this marker is set by the first real publish.
    afterPublish: () => markIodaActivated(url, token),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    const cause = err.cause ? ` (cause: ${err.cause.message || err.cause.code || err.cause})` : '';
    console.error('FATAL:', (err.message || err) + cause);
    process.exit(1);
  });
}

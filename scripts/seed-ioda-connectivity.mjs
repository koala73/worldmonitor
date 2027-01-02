#!/usr/bin/env node

// IODA country reachability: a second internet-outage source next to
// Cloudflare Radar. For each watchlist country, fetch the last day of IODA
// active probing and BGP readings, score the newest ones against the country's
// 28-day median, and publish one band per country
// (scripts/lib/ioda-connectivity.mjs). The medians barely move in a day, so
// they are saved in Redis and refreshed daily.
//
// Railway service config (provisioned 2026-12-12, service 9e2f61e7-7bf9-4f7e-b110-df0635d7913f):
//   - Service name: seed-ioda-connectivity
//   - rootDirectory: scripts
//   - startCommand: node seed-ioda-connectivity.mjs
//   - Cron schedule: "*/30 * * * *"
//
// Keyless. Country codes are batched comma-separated and requests run one at a
// time with retries: 2 for the readings, plus 6 more when the baselines are
// due. The sweep stops IODA_PUBLISH_RESERVE_MS before runSeed's fetch deadline.

import { pathToFileURL } from 'node:url';
import {
  loadEnvFile,
  CHROME_UA,
  runSeed,
  getRedisCredentials,
  redisCommand,
  describeErr,
  getResponseHeader,
  httpRetryError,
  markPreservableFetchFailure,
  parseRetryAfterUncappedMs,
  raceFetchDeadline,
  readCanonicalValue,
  withRetry,
  writeExtraKey,
} from './_seed-utils.mjs';
import {
  IODA_DATASOURCES,
  IODA_WATCHLIST,
  MAX_READING_AGE_MS,
  READINGS_DAYS,
  BASELINE_DAYS,
  buildCountryRecord,
  computeBaseline,
  indexSeriesByCountry,
  pickSeries,
  rawSignalsBatchUrl,
  scoreSeries,
} from './lib/ioda-connectivity.mjs';

export const IODA_CONNECTIVITY_KEY = 'infra:ioda-connectivity:v1';
/**
 * Saved 28-day medians, `{ [datasource]: { [code]: { baseline, points, at, dueAt } } }`.
 * Seeder state, not a dataset: if refreshes keep failing, entries expire, the
 * scores read unknown and the iodaConnectivity health check goes stale.
 */
export const IODA_BASELINE_KEY = 'infra:ioda-baseline:v1';
export const IODA_ACTIVATION_KEY = 'seed-activated:infra:ioda-connectivity';
// 6h: twelve 30-minute runs. Readers show the publish time, and a reading
// older than six hours already scores as unknown inside the payload.
const CACHE_TTL = 21_600;
const HOUR_MS = 3_600_000;
const CRON_INTERVAL_MS = HOUR_MS / 2;
export const IODA_BASELINE_REFRESH_MS = 24 * HOUR_MS;
/** After a refresh without usable history for a country, try again sooner. */
export const IODA_BASELINE_RECHECK_MS = 2 * HOUR_MS;
/** Past this age a saved baseline is not used, and the country reads unknown. */
export const IODA_BASELINE_MAX_AGE_MS = 7 * 24 * HOUR_MS;
export const IODA_LOCK_TTL_MS = 240_000;
/**
 * Maximum countries per baseline request. IODA answers 400 "time range must not
 * exceed 7 days when querying more than 20 entities" (enforced since
 * 2026-12-16), and the baseline needs 28 days.
 */
export const IODA_BASELINE_BATCH_SIZE = 20;
/** Maximum countries per readings request. One day is under the 7-day limit, so the whole watchlist fits. */
export const IODA_READINGS_BATCH_SIZE = 50;
/**
 * Per-batch request timeout. IODA's nginx queue has been observed taking
 * 50-56s before answering (2-3s backend compute). 80s clears that queue and
 * still fits both readings requests x 2 attempts (320s + 2s backoff) inside the
 * 330s sweep budget. A baseline refresh uses what is left and can wait a run.
 */
export const IODA_REQUEST_TIMEOUT_MS = 80_000;
/** How long to wait for the body of a failed response. It only feeds the log. */
export const IODA_ERROR_BODY_TIMEOUT_MS = 2_000;
/** The save is optional, so it must end well inside IODA_PUBLISH_RESERVE_MS. */
export const IODA_SAVE_TIMEOUT_MS = 10_000;
export const IODA_MAX_ATTEMPTS = 2;
export const IODA_RETRY_DELAY_MS = 2_000;
/**
 * The sweep stops this long before runSeed's fetch deadline, so it returns
 * what it measured before the deadline race rejects.
 */
export const IODA_PUBLISH_RESERVE_MS = 30_000;
/**
 * Publish only when at least this share of the watchlist was measured on each
 * datasource. A mostly-unknown or single-datasource payload would replace a
 * real dual-signal list with "not measured" and hide outages visible only on
 * the missing feed.
 *
 * A signal that reads `stale` still counts toward its datasource: IODA sent the
 * series but has no reading in the last six hours, so the feed itself has
 * stopped updating (BGP for every country, 2027-01-01). Last-good cannot cover
 * that gap, because its readings of that feed expire at the same age, so keeping
 * it would only freeze the other datasource's fresh readings.
 */
export const MIN_MEASURED_SHARE = 0.5;
const SIGNAL_FIELD_BY_DATASOURCE = Object.freeze({ 'ping-slash24': 'activeProbing', bgp: 'bgp' });

/** The datasources with fewer than `minRequired` countries measured or stale, as `[datasource, count]`. */
function uncoveredDatasources(records, minRequired) {
  return IODA_DATASOURCES
    .map((ds) => [ds, records.filter((record) => {
      const signal = record?.[SIGNAL_FIELD_BY_DATASOURCE[ds]];
      return signal?.band && (signal.band !== 'unknown' || signal.reason === 'stale');
    }).length])
    .filter(([, count]) => count < minRequired);
}

export function sleepWithSignal(ms, signal) {
  if (!(ms > 0) || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * IODA explains a rejected query in the body's `error`. Returns it as one
 * escaped line, or '' when the body is not JSON or does not arrive in time.
 */
async function readErrorReason(resp, timeoutMs) {
  const done = new AbortController();
  try {
    const body = await Promise.race([resp.json().catch(() => null), sleepWithSignal(timeoutMs, done.signal)]);
    return body?.error ? JSON.stringify(body.error).slice(0, 200) : '';
  } finally {
    done.abort();
  }
}

function chunkCountryCodes(watchlist, batchSize) {
  const safeSize = Math.max(1, Math.floor(batchSize));
  const chunks = [];
  for (let i = 0; i < watchlist.length; i += safeSize) {
    chunks.push(watchlist.slice(i, i + safeSize).map(([code]) => code));
  }
  return chunks;
}

async function fetchSeriesBatch(fetchImpl, countryCodes, datasource, days, { nowMs, signal, remainingBudgetMs, errorBodyTimeoutMs }) {
  const resp = await fetchImpl(rawSignalsBatchUrl(countryCodes, datasource, nowMs, days), {
    headers: { 'User-Agent': CHROME_UA, Accept: 'application/json' },
    signal,
  });
  if (resp.status !== 200) {
    const err = httpRetryError(resp, { remainingBudgetMs });
    if (!err.nonRetryable) {
      // httpRetryError already marked Retry-After >= remainingBudgetMs as
      // nonRetryable, but caps retryable hints at MAX_RETRY_AFTER_MS (60s).
      // Keep the full cooldown here so a single-retry sweep does not fire its
      // last attempt before a >60s Retry-After window that fits our budget.
      const uncappedRetryAfterMs = parseRetryAfterUncappedMs(getResponseHeader(resp?.headers, 'Retry-After'));
      if (uncappedRetryAfterMs != null) err.retryAfterMs = uncappedRetryAfterMs;
    }
    const reason = await readErrorReason(resp, errorBodyTimeoutMs);
    err.message = `IODA ${datasource} (${countryCodes.length} countries): HTTP ${resp.status}${reason && `: ${reason}`}`;
    throw err;
  }
  const body = await resp.json();
  if (body?.error) {
    throw new Error(`IODA ${datasource} (${countryCodes.length} countries): ${JSON.stringify(body.error).slice(0, 200)}`);
  }
  const byCode = indexSeriesByCountry(body, datasource);
  if (countryCodes.length === 1 && byCode.size === 0) {
    const single = pickSeries(body, datasource);
    if (single) byCode.set(countryCodes[0].toUpperCase(), single);
  }
  const minSeries = Math.ceil(countryCodes.length * MIN_MEASURED_SHARE);
  const matched = countryCodes.filter((code) => byCode.has(code.toUpperCase())).length;
  if (matched < minSeries) {
    throw new Error(`IODA ${datasource} (${countryCodes.length} countries): incomplete batch (${matched}/${countryCodes.length} series)`);
  }
  return byCode;
}

function isBaselineExpired(entry, nowMs) {
  return !(nowMs - entry.at <= IODA_BASELINE_MAX_AGE_MS);
}

function isBaselineDue(entry, nowMs) {
  return !entry || nowMs >= entry.dueAt;
}

/** Saved baselines for the current watchlist, without expired or malformed entries. */
function usableBaselines(saved, watchlist, nowMs) {
  return Object.fromEntries(IODA_DATASOURCES.map((datasource) => [
    datasource,
    Object.fromEntries(watchlist.flatMap(([code]) => {
      const entry = saved?.[datasource]?.[code];
      const valid = entry && (entry.baseline === null || Number.isFinite(entry.baseline))
        && Number.isFinite(entry.dueAt) && !isBaselineExpired(entry, nowMs);
      return valid ? [[code, entry]] : [];
    })),
  ]));
}

/**
 * Score every watchlist country's newest readings against its saved baseline.
 *
 * Readings come first because nothing can publish without them; baselines that
 * are due follow. A failed baseline refresh keeps the saved one until it
 * expires, and baselines that did refresh are saved even when the run falls
 * short, so the next run has less to fetch.
 *
 * A failed or materially incomplete batch is retried after every other batch
 * has had its first turn, so one broken datasource cannot starve the other.
 * Throws when overall or per-datasource coverage falls below MIN_MEASURED_SHARE
 * so last-good dual-signal data is preserved instead of publishing a blind spot.
 */
export async function fetchIodaConnectivity({
  fetchImpl = (...args) => globalThis.fetch(...args),
  sleepImpl = sleepWithSignal,
  loadBaselines = async () => null,
  saveBaselines = async () => {},
  nowMs = Date.now(),
  watchlist = IODA_WATCHLIST,
  readingsBatchSize = IODA_READINGS_BATCH_SIZE,
  baselineBatchSize = IODA_BASELINE_BATCH_SIZE,
  requestTimeoutMs = IODA_REQUEST_TIMEOUT_MS,
  errorBodyTimeoutMs = IODA_ERROR_BODY_TIMEOUT_MS,
  maxAttempts = IODA_MAX_ATTEMPTS,
  retryDelayMs = IODA_RETRY_DELAY_MS,
  saveTimeoutMs = IODA_SAVE_TIMEOUT_MS,
  fetchDeadlineAtMs = Infinity,
} = {}) {
  const baselines = usableBaselines(await loadBaselines(), watchlist, nowMs);
  let failedRequests = 0;
  let skippedRequests = 0;
  const stopAtMs = fetchDeadlineAtMs - IODA_PUBLISH_RESERVE_MS;
  const budget = new AbortController();
  const budgetTimer = Number.isFinite(stopAtMs)
    ? setTimeout(() => budget.abort(new Error('IODA: run budget spent')), Math.max(0, stopAtMs - Date.now()))
    : null;
  const attempts = Number.isFinite(maxAttempts) && maxAttempts >= 1 ? Math.floor(maxAttempts) : 1;

  /** Run `tasks` in order, retrying failures in later passes. Returns the number that never succeeded. */
  async function sweep(tasks, days, onSeries) {
    let pending = tasks;
    let unfinished = 0;
    let nextPassRetryAfterAtMs = 0;
    for (let attempt = 1; attempt <= attempts && pending.length > 0; attempt += 1) {
      if (attempt > 1) {
        const now = Date.now();
        const waitMs = Math.max(retryDelayMs, nextPassRetryAfterAtMs - now);
        if (budget.signal.aborted || now + waitMs >= stopAtMs) break;
        await sleepImpl(waitMs, budget.signal);
        if (budget.signal.aborted || Date.now() >= stopAtMs) break;
      }

      const nextPending = [];
      let passRetryAfterAtMs = 0;
      for (let i = 0; i < pending.length; i += 1) {
        const task = pending[i];
        if (budget.signal.aborted || Date.now() >= stopAtMs) {
          if (attempt === 1) skippedRequests += pending.length - i;
          nextPending.push(...pending.slice(i));
          break;
        }
        try {
          const byCode = await fetchSeriesBatch(fetchImpl, task.codes, task.datasource, days, {
            nowMs,
            signal: AbortSignal.any([AbortSignal.timeout(requestTimeoutMs), budget.signal]),
            remainingBudgetMs: Number.isFinite(stopAtMs) ? Math.max(0, stopAtMs - Date.now()) : undefined,
            errorBodyTimeoutMs,
          });
          for (const code of task.codes) onSeries(task.datasource, code, byCode.get(code.toUpperCase()) ?? null);
        } catch (err) {
          failedRequests += 1;
          console.warn(`  IODA ${days}d ${task.datasource} (${task.codes.length} countries, attempt ${attempt}/${attempts}): ${describeErr(err)}`);
          if (err?.nonRetryable) {
            unfinished += 1;
          } else {
            nextPending.push(task);
            if (Number.isFinite(err?.retryAfterMs) && err.retryAfterMs > 0) {
              passRetryAfterAtMs = Math.max(passRetryAfterAtMs, Date.now() + err.retryAfterMs);
            }
          }
        }
      }
      pending = nextPending;
      nextPassRetryAfterAtMs = passRetryAfterAtMs;
    }
    return unfinished + pending.length;
  }

  const tasksFor = (batchSize) => chunkCountryCodes(watchlist, batchSize)
    .flatMap((codes) => IODA_DATASOURCES.map((datasource) => ({ datasource, codes })));
  const readings = Object.fromEntries(IODA_DATASOURCES.map((datasource) => [datasource, new Map()]));
  let baselinesChanged = false;

  try {
    const missing = await sweep(tasksFor(readingsBatchSize), READINGS_DAYS, (datasource, code, series) => {
      readings[datasource].set(code, series);
    });
    // With readings still missing IODA is struggling; leave the refresh to a later run.
    const due = missing > 0 ? [] : tasksFor(baselineBatchSize)
      .filter(({ datasource, codes }) => codes.some((code) => isBaselineDue(baselines[datasource][code], nowMs)));
    // Start at a different batch each 30-minute run, so batches that keep timing
    // out cannot use up the budget of the same healthy ones every time.
    const start = Math.floor(nowMs / CRON_INTERVAL_MS) % Math.max(1, due.length);
    await sweep([...due.slice(start), ...due.slice(0, start)], BASELINE_DAYS, (datasource, code, series) => {
      const fresh = computeBaseline(series);
      const previous = baselines[datasource][code];
      // scoreSeries cannot use a null or zero baseline, so neither may replace a
      // saved one that still works, and both are rechecked sooner.
      const usable = fresh.baseline > 0;
      const keepPrevious = !usable && previous?.baseline > 0;
      baselines[datasource][code] = {
        ...(keepPrevious ? previous : { ...fresh, at: nowMs }),
        dueAt: nowMs + (usable ? IODA_BASELINE_REFRESH_MS : IODA_BASELINE_RECHECK_MS),
      };
      baselinesChanged = true;
    });
  } finally {
    if (budgetTimer) clearTimeout(budgetTimer);
  }

  if (baselinesChanged) {
    try {
      await raceFetchDeadline(saveBaselines(baselines), saveTimeoutMs, 'IODA baseline save');
    } catch (err) {
      console.warn(`  IODA: baseline save not confirmed, the next run may fetch them again: ${describeErr(err)}`);
    }
  }

  const scoresByCode = new Map(watchlist.map(([code]) => [
    code,
    Object.fromEntries(IODA_DATASOURCES.map((datasource) => [
      datasource,
      readings[datasource].has(code)
        ? scoreSeries(readings[datasource].get(code), baselines[datasource][code], nowMs)
        : { band: 'unknown', ratio: null, reason: 'fetch-failed' },
    ])),
  ]));

  const records = watchlist.map(([code, name]) => buildCountryRecord(code, name, scoresByCode.get(code)));
  const skipped = skippedRequests > 0 ? `, ${skippedRequests} skipped at the run budget` : '';

  const minRequired = Math.ceil(watchlist.length * MIN_MEASURED_SHARE);
  const measured = records.filter((record) => record.band !== 'unknown').length;
  const degradedDatasources = uncoveredDatasources(records, minRequired);

  if (measured < minRequired || degradedDatasources.length > 0) {
    const detail = degradedDatasources.length > 0 && measured >= minRequired
      ? `; incomplete datasource coverage (${degradedDatasources.map(([ds, count]) => `${ds} ${count}/${watchlist.length}`).join(', ')})`
      : '';
    const error = markPreservableFetchFailure(
      new Error(`IODA: only ${measured}/${watchlist.length} countries measured${detail} (${failedRequests} failed requests${skipped}); keeping last good`),
    );
    // Retries already ran inside the run budget; letting runSeed retry would
    // start another full sweep and risk breaching the outer fetch deadline.
    error.nonRetryable = true;
    throw error;
  }
  for (const datasource of IODA_DATASOURCES) {
    const stale = records.map((record) => record[SIGNAL_FIELD_BY_DATASOURCE[datasource]]).filter((signal) => signal.reason === 'stale');
    if (stale.length < minRequired) continue;
    const newestAt = Math.max(0, ...stale.map((signal) => signal.latestAt));
    const newest = newestAt > 0 ? ` (newest ${((nowMs - newestAt) / HOUR_MS).toFixed(1)}h old)` : '';
    console.warn(`  IODA ${datasource}: no reading in the last ${MAX_READING_AGE_MS / HOUR_MS}h for ${stale.length}/${watchlist.length} countries${newest}; IODA has stopped updating it, publishing it as unknown`);
  }
  console.log(`  IODA: ${measured}/${watchlist.length} countries measured, ${failedRequests} failed requests${skipped}`);
  return { countries: records, measuredCount: measured, watchlistSize: watchlist.length };
}

export function validate(data) {
  if (!data || !Array.isArray(data.countries) || data.countries.length === 0) return false;
  const minRequired = Math.ceil(data.countries.length * MIN_MEASURED_SHARE);
  const measured = data.countries.filter((c) => c?.band && c.band !== 'unknown').length;
  return measured >= minRequired && uncoveredDatasources(data.countries, minRequired).length === 0;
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

/** Save the baselines, but only while `runId` still holds the seed lock. */
export async function saveIodaBaselines(baselines, runId) {
  await writeExtraKey(IODA_BASELINE_KEY, baselines, IODA_BASELINE_MAX_AGE_MS / 1000, undefined, {
    lockFence: { lockKey: 'seed-lock:infra:ioda-connectivity', runId, ttlMs: IODA_LOCK_TTL_MS },
  });
}

async function main() {
  loadEnvFile(import.meta.url);
  const { url, token } = getRedisCredentials();
  await runSeed('infra', 'ioda-connectivity', IODA_CONNECTIVITY_KEY, ({ fetchDeadlineAtMs, runId }) => fetchIodaConnectivity({
    fetchDeadlineAtMs,
    loadBaselines: () => readCanonicalValue(IODA_BASELINE_KEY, { strict: true }),
    saveBaselines: (baselines) => saveIodaBaselines(baselines, runId),
  }), {
    validateFn: validate,
    ttlSeconds: CACHE_TTL,
    lockTtlMs: IODA_LOCK_TTL_MS,
    sourceVersion: 'ioda-raw-signals-28d-v1',
    declareRecords,
    schemaVersion: 1,
    maxStaleMin: 120,
    // An IODA outage keeps last-good; exit 0 while it is fresh, and let health alarm after that.
    allowPreservedFetchFailure: true,
    // Durable marker written after the first real publish so health grades the key strictly.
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

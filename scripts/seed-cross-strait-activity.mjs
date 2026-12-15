#!/usr/bin/env node
import {
  CROSS_STRAIT_ACTIVITY_KEY,
  CROSS_STRAIT_BLOCKED_SOURCE_REASONS,
  MND_RETENTION_REPORTING_DAYS,
  REVIEWED_JAPAN_MOD_OBSERVATIONS,
  fetchCrossStraitActivitySnapshot,
  validateCrossStraitActivitySnapshot,
} from './cross-strait-activity/adapters.mjs';
import { DAY_MIN, tokensToContentMeta } from './_content-age-helpers.mjs';
import { loadEnvFile, readSeedSnapshot, runSeed, writeExtraKey } from './_seed-utils.mjs';
import {
  HISTORY_MAX_RECORDS_PER_RUN,
  appendSeedHistory,
  makeSeedHistoryAfterPublish,
} from './_seed-history.mjs';

loadEnvFile(import.meta.url);

export const CROSS_STRAIT_ACTIVITY_TTL_SECONDS = 180 * 24 * 60 * 60;
export const CROSS_STRAIT_ACTIVITY_MAX_STALE_MIN = 720;
export const CROSS_STRAIT_ACTIVITY_SOURCE_FAILURE_TTL_SECONDS =
  CROSS_STRAIT_ACTIVITY_MAX_STALE_MIN * 60;
export const CROSS_STRAIT_ACTIVITY_MAX_CONTENT_AGE_MIN = 3 * DAY_MIN;
export const CROSS_STRAIT_ACTIVITY_FETCH_PHASE_TIMEOUT_MS = 240_000;
// Leave time after the bounded upstream phase to atomically publish the durable
// archive, its compact bootstrap projection, and both source-health records.
export const CROSS_STRAIT_ACTIVITY_PUBLISH_CLEANUP_HEADROOM_MS = 40_000;
export const CROSS_STRAIT_ACTIVITY_LOCK_TTL_MS = 320_000;
// One-off recovery batches the full retained archive through the shared
// 150-row embedding cap. Each batch still spends the 30s history append
// budget, so the lock has to cover fetch + every batch + publish cleanup.
export const CROSS_STRAIT_ACTIVITY_ONE_OFF_LOCK_TTL_MS = 480_000;
export const CROSS_STRAIT_HISTORY_MAX_RECORDS =
  MND_RETENTION_REPORTING_DAYS + REVIEWED_JAPAN_MOD_OBSERVATIONS.length;
const HISTORY_APPEND_BUDGET_MS = 30_000;
// Keep this literal inside scripts/: Railway's nixpacks service copies only
// scripts/, so importing the shared browser/Edge registry would crash at boot.
// The production-registration test pins it to BOOTSTRAP_CACHE_KEYS.
export const CROSS_STRAIT_ACTIVITY_BOOTSTRAP_KEY = 'military:cross-strait-activity-bootstrap:v1';
export const CROSS_STRAIT_ACTIVITY_BOOTSTRAP_META_KEY = 'seed-meta:military:cross-strait-activity-bootstrap';
export const CROSS_STRAIT_ACTIVITY_COMPLETION_META_KEY = 'seed-meta:military:cross-strait-activity:complete';
export const CROSS_STRAIT_ACTIVITY_JAPAN_SOURCE_HEALTH_KEY =
  `${CROSS_STRAIT_ACTIVITY_KEY}:source:japan-mod`;
export const CROSS_STRAIT_ACTIVITY_BOOTSTRAP_MAX_BYTES = 128 * 1024;

if (CROSS_STRAIT_ACTIVITY_LOCK_TTL_MS <= (
  CROSS_STRAIT_ACTIVITY_FETCH_PHASE_TIMEOUT_MS + CROSS_STRAIT_ACTIVITY_PUBLISH_CLEANUP_HEADROOM_MS
)) {
  throw new Error('cross-Strait activity lock TTL must exceed fetch deadline plus publish cleanup headroom');
}

if (CROSS_STRAIT_ACTIVITY_ONE_OFF_LOCK_TTL_MS <= (
  CROSS_STRAIT_ACTIVITY_FETCH_PHASE_TIMEOUT_MS
  + CROSS_STRAIT_ACTIVITY_PUBLISH_CLEANUP_HEADROOM_MS
  + Math.ceil(CROSS_STRAIT_HISTORY_MAX_RECORDS / HISTORY_MAX_RECORDS_PER_RUN) * HISTORY_APPEND_BUDGET_MS
)) {
  throw new Error('cross-Strait one-off lock TTL must cover fetch, full-archive history batches, and publish cleanup');
}

export function crossStraitActivityLockTtlMs(env = process.env) {
  return env.WM_ONE_OFF_HISTORY_RECEIPT === '1'
    ? CROSS_STRAIT_ACTIVITY_ONE_OFF_LOCK_TTL_MS
    : CROSS_STRAIT_ACTIVITY_LOCK_TTL_MS;
}

function withoutRevisionHistory(observation) {
  const { history: _history, ...currentRevision } = observation;
  return currentRevision;
}

/**
 * Strips operator-only diagnostics from the anonymous bootstrap. The proxy
 * fields describe OUR egress rather than the source: the response detail can
 * carry upstream body text, and the control probe reports whether our own proxy
 * is currently working. `shadowIndexProbe` is the same class of information for
 * the blocked English index. `candidates` is a review-workflow artifact — the UI
 * renders only admitted observations, so publishing an unreviewed backlog to
 * every anonymous client would grow hydration for nobody's benefit. The bounded
 * reason codes that remain (`blockedReason`, `fallbackReason`,
 * `proxyFailureReason`) are what the disclosure UI reads, and they explain the
 * state without publishing our transport's health.
 */
function withoutOperatorOnlyDiagnostics(source) {
  const {
    proxyFailureDetail: _proxyFailureDetail,
    proxyControlProbe: _proxyControlProbe,
    shadowIndexProbe: _shadowIndexProbe,
    candidates: _candidates,
    xDiscovery: _xDiscovery,
    requestDiagnostics: _requestDiagnostics,
    ...publicSource
  } = source;
  return publicSource;
}

/**
 * The durable record retains the bounded MND backfill and correction vintages.
 * Bootstrap only needs the current MND row plus reviewed Japan context; keeping
 * archival revisions here would make initial hydration grow with every run.
 */
export function projectCrossStraitActivityBootstrap(snapshot) {
  const mnd = (snapshot?.observations ?? [])
    .filter((row) => row?.sourceId === 'taiwan-mnd')
    .sort((a, b) => Date.parse(b.reportingPeriod?.end ?? 0) - Date.parse(a.reportingPeriod?.end ?? 0))
    .slice(0, 1);
  const reviewedJapan = (snapshot?.observations ?? [])
    .filter((row) => row?.sourceId === 'japan-mod' && row?.observationKind === 'reviewed_regional_augmentation');
  const projection = {
    schemaVersion: snapshot?.schemaVersion,
    generatedAt: snapshot?.generatedAt,
    status: snapshot?.status,
    sources: (snapshot?.sources ?? []).map(withoutOperatorOnlyDiagnostics),
    coverage: snapshot?.coverage ?? {},
    observations: [...mnd, ...reviewedJapan].map(withoutRevisionHistory),
    baselines: snapshot?.baselines ?? {},
  };
  const bytes = Buffer.byteLength(JSON.stringify(projection), 'utf8');
  if (bytes > CROSS_STRAIT_ACTIVITY_BOOTSTRAP_MAX_BYTES) {
    throw new Error(
      `cross-Strait activity bootstrap projection is ${bytes} bytes; maximum is ${CROSS_STRAIT_ACTIVITY_BOOTSTRAP_MAX_BYTES}`,
    );
  }
  return projection;
}

function sourceHealthKey(sourceId) {
  return `military:cross-strait-activity:v1:source:${sourceId}`;
}

function sourceHealthMetaKey(sourceId) {
  return `seed-meta:military:cross-strait-activity:${sourceId}`;
}

function sourceRecordCount(snapshot, sourceId) {
  return (snapshot?.observations ?? []).filter((row) => row?.sourceId === sourceId).length;
}

const MND_SOURCE_FAILURE_CODE = /^MND_[A-Z0-9_]{1,60}$/;

function positiveTimestamp(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function sourceAttemptMeta(previous, source, attemptedAt) {
  const errorCode = typeof source?.errorCodes?.[0] === 'string'
    && MND_SOURCE_FAILURE_CODE.test(source.errorCodes[0])
    ? source.errorCodes[0]
    : 'MND_SOURCE_ERROR';
  const priorAttemptAt = previous?.lastSourceAttemptAt ?? previous?.fetchedAt;
  const ordered = positiveTimestamp(attemptedAt)
    && positiveTimestamp(priorAttemptAt)
    && attemptedAt > priorAttemptAt;
  const reset = {
    firstSourceFailureAt: null,
    lastSourceAttemptAt: positiveTimestamp(attemptedAt) ? attemptedAt : 0,
    lastSourceFailureCode: null,
    consecutiveSourceFailures: 0,
  };
  const currentSuccess = source?.transportStatus === 'fresh'
    && positiveTimestamp(attemptedAt)
    && Date.parse(source.lastSuccessAt ?? '') === attemptedAt;
  if (currentSuccess && (
    !positiveTimestamp(priorAttemptAt)
    || ordered
    || (attemptedAt === priorAttemptAt && previous?.sourceState === 'ok')
  )) return reset;

  const actionable = {
    errorCode,
    ...reset,
    lastSourceAttemptAt: Math.max(reset.lastSourceAttemptAt, positiveTimestamp(priorAttemptAt) ? priorAttemptAt : 0),
    lastSourceFailureCode: errorCode,
    consecutiveSourceFailures: 2,
  };
  if (source?.transportStatus === 'fresh') return actionable;
  const priorSuccess = previous?.sourceState === 'ok'
    && previous?.stale === false
    && positiveTimestamp(previous?.fetchedAt)
    && previous.fetchedAt <= priorAttemptAt
    && Number.isInteger(previous?.recordCount) && previous.recordCount > 0
    && (Object.keys(reset).every((field) => !Object.hasOwn(previous, field)) || (
      previous.consecutiveSourceFailures === 0
      && previous.firstSourceFailureAt === null
      && previous.lastSourceFailureCode === null
      && previous.lastSourceAttemptAt === previous.fetchedAt
    ));
  if (ordered && priorSuccess) {
    return { ...actionable, consecutiveSourceFailures: 1, firstSourceFailureAt: attemptedAt };
  }
  const priorFailure = previous?.sourceState === 'degraded'
    && previous?.stale === true
    && positiveTimestamp(previous?.firstSourceFailureAt)
    && positiveTimestamp(previous?.lastSourceAttemptAt)
    && previous.firstSourceFailureAt <= priorAttemptAt
    && positiveTimestamp(previous?.fetchedAt)
    && previous.fetchedAt <= previous.firstSourceFailureAt
    && Number.isInteger(previous?.recordCount) && previous.recordCount > 0
    && MND_SOURCE_FAILURE_CODE.test(previous?.errorCode ?? '')
    && previous.errorCode === previous.lastSourceFailureCode
    && Number.isInteger(previous.consecutiveSourceFailures)
    && previous.consecutiveSourceFailures >= 1 && previous.consecutiveSourceFailures <= 100;
  if (!priorFailure) return actionable;
  const sameCode = previous.lastSourceFailureCode === errorCode;
  if (attemptedAt === priorAttemptAt && sameCode) {
    return {
      ...actionable,
      consecutiveSourceFailures: previous.consecutiveSourceFailures,
      firstSourceFailureAt: previous.firstSourceFailureAt,
    };
  }
  if (!ordered) return actionable;
  return {
    ...actionable,
    consecutiveSourceFailures: sameCode ? Math.min(previous.consecutiveSourceFailures + 1, 100) : 1,
    firstSourceFailureAt: previous.firstSourceFailureAt,
  };
}

export async function writeSourceHealth(snapshot, writer = writeExtraKey, reader = readSeedSnapshot) {
  const outcomes = await Promise.allSettled((snapshot?.sources ?? []).map(async (source) => {
    let healthy = source?.transportStatus === 'fresh';
    const blocked = source.id !== 'taiwan-mnd'
      && CROSS_STRAIT_BLOCKED_SOURCE_REASONS.includes(source?.blockedReason);
    const fetchedAt = Date.parse(
      blocked ? snapshot?.generatedAt ?? '' : source?.lastSuccessAt ?? '',
    );
    let attemptMeta = {};
    if (source.id === 'taiwan-mnd') {
      let previous = null;
      try {
        previous = await reader(sourceHealthMetaKey(source.id), { strict: true });
      } catch {
        previous = null;
      }
      const attemptedAt = Date.parse(snapshot?.generatedAt ?? '');
      attemptMeta = sourceAttemptMeta(previous, source, attemptedAt);
      healthy = healthy && attemptMeta.consecutiveSourceFailures === 0;
    } else if (source.id === 'japan-mod' && !healthy && !blocked && source.xDiscovery?.ok === false) {
      const discovery = source.xDiscovery;
      const errorCode = discovery.errorCodes?.[0];
      if (/^JMOD_X_[A-Z0-9_]{1,57}$/.test(errorCode)) attemptMeta.errorCode = errorCode;
      if (errorCode === 'JMOD_X_BUDGET_UNAVAILABLE' && discovery.consecutiveSourceFailures
        && source.candidates?.length > 0) {
        attemptMeta = {
          errorCode,
          lastSourceFailureCode: errorCode,
          firstSourceFailureAt: discovery.firstSourceFailureAt,
          lastSourceAttemptAt: Date.parse(discovery.checkedAt),
          consecutiveSourceFailures: discovery.consecutiveSourceFailures,
        };
      }
    }
    const metaTtlSeconds = healthy || blocked
      ? CROSS_STRAIT_ACTIVITY_TTL_SECONDS
      : CROSS_STRAIT_ACTIVITY_SOURCE_FAILURE_TTL_SECONDS;
    const writeData = () => writer(
      sourceHealthKey(source.id),
      source,
      CROSS_STRAIT_ACTIVITY_TTL_SECONDS,
    );
    const writeMeta = () => writer(sourceHealthMetaKey(source.id), {
      fetchedAt: Number.isFinite(fetchedAt) ? fetchedAt : 0,
      recordCount: sourceRecordCount(snapshot, source.id),
      sourceState: healthy ? 'ok' : (attemptMeta.consecutiveSourceFailures ? 'degraded' : (blocked ? 'blocked' : 'error')),
      stale: !healthy && !blocked,
      ...attemptMeta,
    }, metaTtlSeconds);

    // Never leave health claiming success when an error detail write fails.
    // Healthy observations may publish data first because an older `ok` meta
    // remains truthful; degraded observations publish the error meta first.
    if (healthy || blocked) {
      await writeData();
      await writeMeta();
    } else {
      await writeMeta();
      await writeData();
    }
  }));
  const failures = outcomes
    .filter((outcome) => outcome.status === 'rejected')
    .map((outcome) => outcome.reason);
  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      `cross-Strait source-health write failed: ${failures.map((error) => error?.message ?? error).join('; ')}`,
    );
  }
}

export async function writePublicationCompletion(
  snapshot,
  writer = writeExtraKey,
  completedAt = Date.now(),
) {
  await writer(CROSS_STRAIT_ACTIVITY_COMPLETION_META_KEY, {
    fetchedAt: completedAt,
    recordCount: snapshot.observations.length,
    sourceState: 'ok',
  }, CROSS_STRAIT_ACTIVITY_TTL_SECONDS);
}

/**
 * runSeed invokes the hook as `afterFreshness(data, { canonicalKey, ttlSeconds,
 * recordCount, runId })`. `writePublicationCompletion` takes its injectable
 * writer in that same positional slot, and a `= writeExtraKey` default only
 * applies to `undefined` — so wiring it in bare put the meta object in `writer`
 * and threw `TypeError: writer is not a function` on every run (#5614). Keep
 * the runSeed meta in its own ignored slot and the writer seam after it.
 */
export function crossStraitActivityAfterPublish(snapshot, _runSeedMeta, writer = writeExtraKey) {
  return writePublicationCompletion(snapshot, writer);
}

// Source-health is a mandatory pre-publication cohort; completion uses the
// meta-tolerant #5614 wrapper only after primary freshness metadata succeeds.
export const crossStraitActivityBeforePublish = (snapshot) => writeSourceHealth(snapshot);

export function crossStraitActivityContentMeta(snapshot) {
  return tokensToContentMeta((snapshot?.observations ?? [])
    .filter((row) => row?.sourceId === 'taiwan-mnd')
    .map((row) => row.reportingPeriod?.end));
}

/**
 * A rejected first publication can leave source health with the only durable
 * Japan candidate/probe cursor. Keep that cursor available for the next tick
 * when the canonical archive was never published.
 */
export async function fetchCrossStraitActivitySeedSnapshot({
  readSnapshot = readSeedSnapshot,
  fetchSnapshot: fetchSnapshotFn = fetchCrossStraitActivitySnapshot,
  writeHealth = writeSourceHealth,
} = {}) {
  // This seed accumulates a staged 90-day backfill and revision history.
  // A failed Redis read must abort instead of replacing that state with a
  // first-run partial snapshot.
  const previousSnapshot = await readSnapshot(CROSS_STRAIT_ACTIVITY_KEY, { strict: true });
  const previousSourceHealth = previousSnapshot
    ? null
    : await readSnapshot(CROSS_STRAIT_ACTIVITY_JAPAN_SOURCE_HEALTH_KEY);
  const snapshot = await fetchSnapshotFn({ previousSnapshot, previousSourceHealth });
  const failures = snapshot.sources?.find(source => source.id === 'taiwan-mnd')?.requestDiagnostics;
  if (failures?.length) {
    console.warn('[cross-strait] MND request failures', JSON.stringify({
      attemptedAt: snapshot.generatedAt, failures,
    }));
  }
  // A first-run MND failure cannot publish the durable archive, but its source
  // health still needs to tell operators why no archive exists yet.
  if (!validateCrossStraitActivitySnapshot(snapshot)) await writeHealth(snapshot);
  return snapshot;
}

async function fetchSnapshot() {
  return fetchCrossStraitActivitySeedSnapshot();
}

// Which country's ministry reported the observation, for the history store's
// filterable country field (the activity itself concerns the Taiwan Strait).
const HISTORY_SOURCE_COUNTRY = Object.freeze({ 'taiwan-mnd': 'TW', 'japan-mod': 'JP' });

/**
 * Project published cross-Strait observations into intel-history records
 * (#5694). Observations are revisioned in place (same id, new vintage); the
 * dedupe key intentionally uses the bare observation id so history keeps the
 * first-seen vintage rather than one row per correction.
 */
export function buildCrossStraitHistoryRecords(snapshot) {
  return (snapshot?.observations ?? []).map((obs) => {
    if (!obs?.id) return null;
    const occurredAt = Date.parse(obs.reportingDay ?? '') || Date.parse(obs.publicationTime ?? '');
    if (!Number.isFinite(occurredAt) || occurredAt <= 0) return null;
    const categories = obs.categories && typeof obs.categories === 'object'
      ? Object.entries(obs.categories)
        .filter(([, value]) => value != null && value !== '')
        .map(([key, value]) => `${key}: ${value}`)
        .join('; ')
      : '';
    const detail = obs.summary || categories || obs.originalTerminology || 'activity report';
    return {
      dedupeKey: `military:cross-strait-activity:${obs.id}`,
      country: HISTORY_SOURCE_COUNTRY[obs.sourceId],
      category: obs.observationKind || undefined,
      title: `Cross-Strait activity ${obs.reportingDay ?? ''}: ${detail}`.trim(),
      summary: obs.summary || undefined,
      sourceUrl: obs.sourceUrl || undefined,
      occurredAt,
    };
  }).filter(Boolean);
}

/**
 * Scheduled ticks keep the shared 150-row embedding cap. The guarded one-off
 * reuses that cap as a batch size so the full retained archive can still
 * satisfy lossless postflight (validation drops fail; cap slicing does not).
 */
export async function appendCrossStraitHistoryArchive(
  args,
  { append = appendSeedHistory } = {},
) {
  const records = Array.isArray(args?.records) ? args.records : [];
  if (records.length > CROSS_STRAIT_HISTORY_MAX_RECORDS) {
    throw new Error(
      `cross-Strait history archive has ${records.length} records; maximum is ${CROSS_STRAIT_HISTORY_MAX_RECORDS}`,
    );
  }

  const aggregate = {
    inserted: 0,
    skipped: 0,
    retracted: 0,
    chunks: 0,
    abandoned: 0,
    failedChunks: 0,
    inputRecords: 0,
    normalizedRecords: 0,
    droppedRecords: 0,
  };
  const batches = records.length > 0
    ? Array.from(
      { length: Math.ceil(records.length / HISTORY_MAX_RECORDS_PER_RUN) },
      (_, index) => records.slice(
        index * HISTORY_MAX_RECORDS_PER_RUN,
        (index + 1) * HISTORY_MAX_RECORDS_PER_RUN,
      ),
    )
    : [[]];

  for (const batch of batches) {
    const result = await append({ ...args, records: batch });
    if (result?.skipped === 'unconfigured') return result;
    for (const field of Object.keys(aggregate)) {
      aggregate[field] += Number(result?.[field]) || 0;
    }
  }
  return aggregate;
}

// This seeder's completion marker rides afterFreshness, so history takes the
// afterPublish slot.
const standardCrossStraitHistoryAfterPublish = makeSeedHistoryAfterPublish({
  domain: 'military',
  resource: 'cross-strait-activity',
  buildRecords: buildCrossStraitHistoryRecords,
});

export function crossStraitHistoryAfterPublish(data, meta, deps = {}) {
  const fullArchive = process.env.WM_ONE_OFF_HISTORY_RECEIPT === '1';
  const append = fullArchive
    ? (args) => appendCrossStraitHistoryArchive(args, {
      append: deps.append ?? appendSeedHistory,
    })
    : (deps.append ?? appendSeedHistory);
  return standardCrossStraitHistoryAfterPublish(data, meta, {
    ...deps,
    append,
  });
}

function validatePublishableSnapshot(snapshot) {
  if (!validateCrossStraitActivitySnapshot(snapshot)) return false;
  // runSeed commits the canonical key before extraKeys. Precomputing the
  // bounded projection here prevents a transform failure from creating a fresh
  // canonical archive with no UI payload. Source health is written through
  // runSeed's pre-publish hook; the completion marker remains the final cohort
  // write so the bundle retries any partial publication on its next tick.
  projectCrossStraitActivityBootstrap(snapshot);
  return true;
}

if (process.argv[1]?.endsWith('seed-cross-strait-activity.mjs')) {
  runSeed('military', 'cross-strait-activity', CROSS_STRAIT_ACTIVITY_KEY, fetchSnapshot, {
    ttlSeconds: CROSS_STRAIT_ACTIVITY_TTL_SECONDS,
    lockTtlMs: crossStraitActivityLockTtlMs(),
    fetchPhaseTimeoutMs: CROSS_STRAIT_ACTIVITY_FETCH_PHASE_TIMEOUT_MS,
    validateFn: validatePublishableSnapshot,
    declareRecords: (snapshot) => snapshot.observations.length,
    // Bumped with the #5904 discovery cutover and the bounded empty-content
    // proxy fallback: a merged PR is not proof the new adapter is running, and
    // the published `_seed.sourceVersion` is what lets an operator distinguish
    // this X-capable discovery run from an older deployed adapter.
    sourceVersion: 'taiwan-mnd-html+japan-joint-staff-x-v4',
    schemaVersion: 1,
    maxStaleMin: CROSS_STRAIT_ACTIVITY_MAX_STALE_MIN,
    contentMeta: crossStraitActivityContentMeta,
    maxContentAgeMin: CROSS_STRAIT_ACTIVITY_MAX_CONTENT_AGE_MIN,
    extraKeys: [{
      key: CROSS_STRAIT_ACTIVITY_BOOTSTRAP_KEY,
      transform: projectCrossStraitActivityBootstrap,
      declareRecords: (projection) => projection.observations.length,
      metaKey: CROSS_STRAIT_ACTIVITY_BOOTSTRAP_META_KEY,
      metaCritical: true,
    }],
    beforePublish: crossStraitActivityBeforePublish,
    afterPublish: crossStraitHistoryAfterPublish,
    afterFreshness: crossStraitActivityAfterPublish,
  });
}

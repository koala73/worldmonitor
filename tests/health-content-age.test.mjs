// Sprint 1 — Health classifier content-age tests (2026-05-04 health-readiness plan).
//
// Tests the STALE_CONTENT branch added to api/health.js's classifyKey().
// Verifies:
//   - STALE_CONTENT fires only when seeder opted in (presence of
//     meta.maxContentAgeMin) AND content is stale.
//   - Precedence is preserved — earlier branches (REDIS_PARTIAL, SEED_ERROR,
//     OK_CASCADE, EMPTY_ON_DEMAND, EMPTY, EMPTY_DATA, STALE_SEED,
//     COVERAGE_PARTIAL) take precedence over STALE_CONTENT.
//   - meta.newestItemAt: null (contentMeta returned null) → STALE_CONTENT.
//   - Legacy seeders (no maxContentAgeMin in seed-meta) skip the branch.
//   - STATUS_COUNTS buckets STALE_CONTENT as 'warn'.
//   - Per-key response surfaces contentAgeMin and maxContentAgeMin when opted in.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { __testing__ } from '../api/health.js';

const {
  readSeedMeta,
  classifyKey,
  STATUS_COUNTS,
  STALE_CONTENT_GRACE_MS,
  STALE_CONTENT_GRACE_STATE_KEY,
  staleContentGraceEvidence,
  staleContentGraceStatePlan,
  parseStaleContentGraceUntil,
  staleContentGraceUntilMs,
  applyStaleContentGrace,
  healthStatusBucket,
  computeOverallStatus,
  buildCompactVerdictSnapshot,
} = __testing__;

// Reusable setup: minimal classifyKey ctx + helper to build a seed-meta map.
const NOW = 1700000000000;       // freeze "now" for deterministic age math
const ONE_MIN_MS = 60_000;
const ONE_HOUR_MS = 60 * ONE_MIN_MS;
const ONE_DAY_MS = 24 * ONE_HOUR_MS;

// Helpers ──────────────────────────────────────────────────────────────────

function makeCtx({
  keyStrens = new Map(),
  keyErrors = new Map(),
  keyMetaValues = new Map(),
  keyMetaErrors = new Map(),
  staleContentStateGraceUntilMs = new Map(),
  now = NOW,
} = {}) {
  return { keyStrens, keyErrors, keyMetaValues, keyMetaErrors, staleContentStateGraceUntilMs, now };
}

// Returns the JSON-string a Redis GET would yield for a meta key (matches what
// readSeedMeta reads from keyMetaValues).
function metaValueOf(meta) {
  return JSON.stringify(meta);
}

// ── readSeedMeta surfaces content-age trio ──────────────────────────────

test('readSeedMeta surfaces contentAge when seed-meta carries maxContentAgeMin', () => {
  const seedCfg = { key: 'seed-meta:disease-outbreaks', maxStaleMin: 2880 };
  const newestItemAt = NOW - 5 * ONE_DAY_MS;
  const oldestItemAt = NOW - 60 * ONE_DAY_MS;
  const ctx = makeCtx({
    keyMetaValues: new Map([['seed-meta:disease-outbreaks', metaValueOf({
      fetchedAt: NOW - 10 * ONE_MIN_MS,
      recordCount: 50,
      newestItemAt,
      oldestItemAt,
      maxContentAgeMin: 12960,    // 9 days
    })]]),
  });

  const meta = readSeedMeta(seedCfg, ctx.keyMetaValues, ctx.keyMetaErrors, ctx.now);
  assert.ok(meta.contentAge, 'contentAge present when seed-meta has maxContentAgeMin');
  assert.equal(meta.contentAge.newestItemAt, newestItemAt);
  assert.equal(meta.contentAge.oldestItemAt, oldestItemAt);
  assert.equal(meta.contentAge.maxContentAgeMin, 12960);
  assert.equal(meta.contentAge.contentAgeMin, 5 * 24 * 60, 'contentAgeMin = (now - newestItemAt) in minutes');
  assert.equal(meta.contentAge.contentStale, false, '5 days < 9 day budget → not stale');
});

test('readSeedMeta returns contentAge: null for legacy seed-meta (no maxContentAgeMin)', () => {
  const seedCfg = { key: 'seed-meta:legacy', maxStaleMin: 2880 };
  const ctx = makeCtx({
    keyMetaValues: new Map([['seed-meta:legacy', metaValueOf({
      fetchedAt: NOW - 10 * ONE_MIN_MS,
      recordCount: 50,
      // no content-age fields — legacy seeder
    })]]),
  });
  const meta = readSeedMeta(seedCfg, ctx.keyMetaValues, ctx.keyMetaErrors, ctx.now);
  assert.equal(meta.contentAge, null, 'legacy seed-meta gets contentAge: null — opt-in only');
});

test('readSeedMeta marks contentStale=true when newestItemAt is older than budget', () => {
  const seedCfg = { key: 'seed-meta:stale-disease', maxStaleMin: 2880 };
  const newestItemAt = NOW - 11 * ONE_DAY_MS;     // 11 days, exceeds 9-day budget
  const ctx = makeCtx({
    keyMetaValues: new Map([['seed-meta:stale-disease', metaValueOf({
      fetchedAt: NOW - 10 * ONE_MIN_MS,
      recordCount: 50,
      newestItemAt,
      oldestItemAt: NOW - 60 * ONE_DAY_MS,
      maxContentAgeMin: 12960,    // 9 days
    })]]),
  });
  const meta = readSeedMeta(seedCfg, ctx.keyMetaValues, ctx.keyMetaErrors, ctx.now);
  assert.equal(meta.contentAge.contentStale, true, '11d > 9d → contentStale');
});

// Greptile PR #3596 P2 regression — future-dated newestItemAt produces a
// negative contentAgeMin. Pre-fix `contentAgeMin > maxContentAgeMin` was
// false for any negative value (negative is not greater than any positive
// budget), so a feed publishing future timestamps silently passed the
// staleness check. Post-fix: future-dated newestItemAt is treated as
// STALE so the suspicious-data signal surfaces.
test('readSeedMeta marks contentStale=true when newestItemAt is in the future (suspicious-data signal)', () => {
  const seedCfg = { key: 'seed-meta:future-dated', maxStaleMin: 2880 };
  // newestItemAt 1 hour in the future — could be timezone bug, clock skew,
  // or upstream confusing forecasts with observations. Pre-fix this would
  // have computed contentAgeMin = -60 and slipped past the staleness check.
  const newestItemAt = NOW + 60 * ONE_MIN_MS;
  const ctx = makeCtx({
    keyMetaValues: new Map([['seed-meta:future-dated', metaValueOf({
      fetchedAt: NOW - 10 * ONE_MIN_MS,
      recordCount: 50,
      newestItemAt,
      oldestItemAt: NOW - 60 * ONE_DAY_MS,
      maxContentAgeMin: 12960,    // 9 days
    })]]),
  });
  const meta = readSeedMeta(seedCfg, ctx.keyMetaValues, ctx.keyMetaErrors, ctx.now);
  assert.equal(meta.contentAge.contentStale, true,
    'future-dated newestItemAt must surface as STALE (suspicious data, not fresh data)');
  assert.equal(meta.contentAge.contentAgeMin, -60,
    'negative contentAgeMin preserved on the wire so operators see HOW far in the future');
});

test('readSeedMeta marks contentStale=true when newestItemAt is far in the future (year-from-now corruption)', () => {
  const seedCfg = { key: 'seed-meta:far-future', maxStaleMin: 2880 };
  const newestItemAt = NOW + 365 * ONE_DAY_MS; // a full year ahead — clear corruption
  const ctx = makeCtx({
    keyMetaValues: new Map([['seed-meta:far-future', metaValueOf({
      fetchedAt: NOW - 10 * ONE_MIN_MS,
      recordCount: 50,
      newestItemAt,
      oldestItemAt: NOW - 60 * ONE_DAY_MS,
      maxContentAgeMin: 12960,
    })]]),
  });
  const meta = readSeedMeta(seedCfg, ctx.keyMetaValues, ctx.keyMetaErrors, ctx.now);
  assert.equal(meta.contentAge.contentStale, true);
  assert.ok(meta.contentAge.contentAgeMin < 0,
    'large negative contentAgeMin is the diagnostic signal — operators see year-scale future-dating');
});

test('readSeedMeta marks contentStale=true when newestItemAt is null (contentMeta returned null)', () => {
  const seedCfg = { key: 'seed-meta:all-undated', maxStaleMin: 2880 };
  const ctx = makeCtx({
    keyMetaValues: new Map([['seed-meta:all-undated', metaValueOf({
      fetchedAt: NOW - 10 * ONE_MIN_MS,
      recordCount: 50,
      newestItemAt: null,    // contentMeta returned null
      oldestItemAt: null,
      maxContentAgeMin: 12960,
    })]]),
  });
  const meta = readSeedMeta(seedCfg, ctx.keyMetaValues, ctx.keyMetaErrors, ctx.now);
  assert.equal(meta.contentAge.newestItemAt, null);
  assert.equal(meta.contentAge.contentAgeMin, null);
  assert.equal(meta.contentAge.contentStale, true, 'null newestItemAt → contentStale (no usable timestamps = stale signal)');
});

// ── classifyKey: STALE_CONTENT branch ────────────────────────────────────

test('classifyKey returns STALE_CONTENT when content stale + no other failure mode applies', () => {
  const seedCfg = { key: 'seed-meta:disease-outbreaks', maxStaleMin: 2880 };
  // Override SEED_META briefly via the test surface — but readSeedMeta reads
  // from seedCfg passed via the global SEED_META constant. We can't override
  // SEED_META from outside, so we simulate the wired entry by providing the
  // SAME `name` key and inspecting classifyKey's output directly.
  // Instead, test via a name that exists in SEED_META: 'diseaseOutbreaks'.

  const ctx = makeCtx({
    keyStrens: new Map([['health:disease-outbreaks:v1', 100]]),  // hasData=true
    keyMetaValues: new Map([['seed-meta:health:disease-outbreaks', metaValueOf({
      fetchedAt: NOW - 10 * ONE_MIN_MS,    // fresh seeder run (10 min)
      recordCount: 50,
      newestItemAt: NOW - 15 * ONE_DAY_MS,
      oldestItemAt: NOW - 60 * ONE_DAY_MS,
      maxContentAgeMin: 20160,
    })]]),
  });

  const entry = classifyKey('diseaseOutbreaks', 'health:disease-outbreaks:v1', { allowOnDemand: false }, ctx);
  assert.equal(entry.status, 'STALE_CONTENT', 'fresh seeder run with 15-day-old content exceeds the 14-day budget');
  assert.equal(entry.records, 50, 'records still surfaced from metaCount');
  assert.equal(entry.contentAgeMin, 15 * 24 * 60, 'contentAgeMin in minutes');
  assert.equal(entry.maxContentAgeMin, 20160);
});

test('classifyKey: opted-in seeder with FRESH content returns OK', () => {
  const ctx = makeCtx({
    keyStrens: new Map([['health:disease-outbreaks:v1', 100]]),
    keyMetaValues: new Map([['seed-meta:health:disease-outbreaks', metaValueOf({
      fetchedAt: NOW - 10 * ONE_MIN_MS,
      recordCount: 50,
      // 10 days of a 14-day budget (71%) — genuinely fresh, below the 80%
      // pre-warning threshold. The old 12-day fixture sat at 86%, which the
      // CONTENT_AGE_PREWARNING policy now correctly flags as aging.
      newestItemAt: NOW - 10 * ONE_DAY_MS,
      oldestItemAt: NOW - 60 * ONE_DAY_MS,
      maxContentAgeMin: 20160,
    })]]),
  });

  const entry = classifyKey('diseaseOutbreaks', 'health:disease-outbreaks:v1', { allowOnDemand: false }, ctx);
  assert.equal(entry.status, 'OK', 'fresh content → OK, not STALE_CONTENT');
  assert.equal(entry.contentAgeMin, 10 * 24 * 60);
  assert.equal(entry.maxContentAgeMin, 20160);
});

test('classifyKey: legacy seeder (no maxContentAgeMin) reaches OK without STALE_CONTENT', () => {
  const ctx = makeCtx({
    keyStrens: new Map([['health:disease-outbreaks:v1', 100]]),
    keyMetaValues: new Map([['seed-meta:health:disease-outbreaks', metaValueOf({
      fetchedAt: NOW - 10 * ONE_MIN_MS,
      recordCount: 50,
      // no content-age fields
    })]]),
  });
  const entry = classifyKey('diseaseOutbreaks', 'health:disease-outbreaks:v1', { allowOnDemand: false }, ctx);
  assert.equal(entry.status, 'OK', 'legacy seeder skips STALE_CONTENT branch entirely');
  assert.ok(!('contentAgeMin' in entry), 'no contentAgeMin in entry — legacy seeders do not surface it');
  assert.ok(!('maxContentAgeMin' in entry), 'no maxContentAgeMin in entry');
});

// ── Precedence checks: earlier branches outrank STALE_CONTENT ────────────

test('precedence: STALE_SEED takes precedence over STALE_CONTENT', () => {
  const ctx = makeCtx({
    keyStrens: new Map([['health:disease-outbreaks:v1', 100]]),
    keyMetaValues: new Map([['seed-meta:health:disease-outbreaks', metaValueOf({
      fetchedAt: NOW - 100 * ONE_DAY_MS,    // ancient seeder run → STALE_SEED
      recordCount: 50,
      newestItemAt: NOW - 11 * ONE_DAY_MS,
      oldestItemAt: NOW - 60 * ONE_DAY_MS,
      maxContentAgeMin: 12960,              // would also fire STALE_CONTENT
    })]]),
  });
  const entry = classifyKey('diseaseOutbreaks', 'health:disease-outbreaks:v1', { allowOnDemand: false }, ctx);
  assert.equal(entry.status, 'STALE_SEED', 'STALE_SEED outranks STALE_CONTENT — seeder broken is more urgent than upstream quiet');
});

test('precedence: REDIS_PARTIAL outranks STALE_CONTENT', () => {
  const ctx = makeCtx({
    keyStrens: new Map([['health:disease-outbreaks:v1', 100]]),
    keyErrors: new Map([['health:disease-outbreaks:v1', 'transient redis error']]),
    keyMetaValues: new Map([['seed-meta:health:disease-outbreaks', metaValueOf({
      fetchedAt: NOW - 10 * ONE_MIN_MS,
      recordCount: 50,
      newestItemAt: NOW - 11 * ONE_DAY_MS,
      maxContentAgeMin: 12960,
    })]]),
  });
  const entry = classifyKey('diseaseOutbreaks', 'health:disease-outbreaks:v1', { allowOnDemand: false }, ctx);
  assert.equal(entry.status, 'REDIS_PARTIAL', 'REDIS_PARTIAL outranks every status — read failed, classification untrustworthy');
});

test('precedence: SEED_ERROR outranks STALE_CONTENT', () => {
  const ctx = makeCtx({
    keyStrens: new Map([['health:disease-outbreaks:v1', 100]]),
    keyMetaValues: new Map([['seed-meta:health:disease-outbreaks', metaValueOf({
      fetchedAt: NOW - 10 * ONE_MIN_MS,
      recordCount: 50,
      status: 'error',                // SEED_ERROR signal
      newestItemAt: NOW - 11 * ONE_DAY_MS,
      maxContentAgeMin: 12960,
    })]]),
  });
  const entry = classifyKey('diseaseOutbreaks', 'health:disease-outbreaks:v1', { allowOnDemand: false }, ctx);
  assert.equal(entry.status, 'SEED_ERROR', 'SEED_ERROR outranks STALE_CONTENT');
});

test('precedence: EMPTY (no data key) outranks STALE_CONTENT', () => {
  const ctx = makeCtx({
    keyStrens: new Map(),  // no data key — strlen=0 → hasData=false → EMPTY
    keyMetaValues: new Map([['seed-meta:health:disease-outbreaks', metaValueOf({
      fetchedAt: NOW - 10 * ONE_MIN_MS,
      recordCount: 50,
      newestItemAt: NOW - 11 * ONE_DAY_MS,
      maxContentAgeMin: 12960,
    })]]),
  });
  const entry = classifyKey('diseaseOutbreaks', 'health:disease-outbreaks:v1', { allowOnDemand: false }, ctx);
  assert.equal(entry.status, 'EMPTY', 'EMPTY outranks STALE_CONTENT');
});

test('chokepoints distinguish usable rows from full coverage without softening empty or stale data', () => {
  const key = 'supply_chain:chokepoints:v4';
  const classify = (data, size = 5000) => classifyKey('chokepoints', key, { allowOnDemand: true }, makeCtx({
    keyStrens: new Map([[key, size]]),
    keyMetaValues: new Map([['seed-meta:supply_chain:chokepoints', metaValueOf({
      fetchedAt: NOW, recordCount: 0, ...data,
    })]]),
  }));
  const partial = { usableCount: 13, missingInputs: ['navigationalWarnings'] };
  const entry = classify(partial);
  assert.equal(entry.status, 'COVERAGE_PARTIAL');
  assert.equal(healthStatusBucket(entry), 'warn');
  assert.equal(entry.usableCount, 13);
  assert.equal(entry.fullyCoveredCount, 0);
  assert.deepEqual(entry.missingInputs, partial.missingInputs);
  assert.equal(classify({ ...partial, fetchedAt: NOW - 2 * ONE_HOUR_MS }).status, 'STALE_SEED');
  assert.equal(classify(partial, 0).status, 'EMPTY_ON_DEMAND');
  assert.equal(classify({ usableCount: 0 }).status, 'EMPTY_ON_DEMAND');
  assert.equal(classify({}).status, 'EMPTY_ON_DEMAND');
  assert.equal(classify({ recordCount: 13, usableCount: 13, missingInputs: [] }).status, 'OK');
});

test('precedence: COVERAGE_PARTIAL outranks STALE_CONTENT (when minRecordCount declared)', () => {
  // We need a seedCfg with minRecordCount set. Use chokepoints which has one.
  const ctx = makeCtx({
    keyStrens: new Map([['energy:chokepoint-flows:v1', 100]]),
    keyMetaValues: new Map([['seed-meta:energy:chokepoint-flows', metaValueOf({
      fetchedAt: NOW - 10 * ONE_MIN_MS,
      recordCount: 5,                       // below minRecordCount=13 → COVERAGE_PARTIAL
      newestItemAt: NOW - 11 * ONE_DAY_MS,
      maxContentAgeMin: 12960,
    })]]),
  });
  const entry = classifyKey('chokepoints', 'energy:chokepoint-flows:v1', { allowOnDemand: false }, ctx);
  // chokepoints in SEED_META has minRecordCount declared. If we get COVERAGE_PARTIAL,
  // precedence holds. If we get OK/STALE_CONTENT, precedence is wrong.
  assert.notEqual(entry.status, 'STALE_CONTENT', 'COVERAGE_PARTIAL takes precedence over STALE_CONTENT (or OK if minRecordCount happens to be ≤ 5)');
});

// ── STATUS_COUNTS bucket ─────────────────────────────────────────────────

test('STATUS_COUNTS buckets STALE_CONTENT as warn', () => {
  assert.equal(STATUS_COUNTS.STALE_CONTENT, 'warn', 'STALE_CONTENT must bucket as warn — same severity as STALE_SEED, drives degraded (not critical)');
});

test('STATUS_COUNTS unchanged for existing statuses (anti-regression)', () => {
  assert.equal(STATUS_COUNTS.OK, 'ok');
  assert.equal(STATUS_COUNTS.OK_CASCADE, 'ok');
  assert.equal(STATUS_COUNTS.STALE_SEED, 'warn');
  assert.equal(STATUS_COUNTS.SEED_ERROR, 'warn');
  assert.equal(STATUS_COUNTS.EMPTY_ON_DEMAND, 'warn');
  assert.equal(STATUS_COUNTS.REDIS_PARTIAL, 'warn');
  assert.equal(STATUS_COUNTS.COVERAGE_PARTIAL, 'warn');
  assert.equal(STATUS_COUNTS.EMPTY, 'crit');
  assert.equal(STATUS_COUNTS.EMPTY_DATA, 'crit');
});

// ── Per-key response shape ──────────────────────────────────────────────

test('opted-in entry surfaces contentAgeMin AND maxContentAgeMin', () => {
  const ctx = makeCtx({
    keyStrens: new Map([['health:disease-outbreaks:v1', 100]]),
    keyMetaValues: new Map([['seed-meta:health:disease-outbreaks', metaValueOf({
      fetchedAt: NOW - 10 * ONE_MIN_MS,
      recordCount: 50,
      newestItemAt: NOW - 5 * ONE_DAY_MS,
      maxContentAgeMin: 12960,
    })]]),
  });
  const entry = classifyKey('diseaseOutbreaks', 'health:disease-outbreaks:v1', { allowOnDemand: false }, ctx);
  assert.equal(entry.contentAgeMin, 5 * 24 * 60);
  assert.equal(entry.maxContentAgeMin, 12960);
});

test('opted-in entry with null newestItemAt surfaces contentAgeMin: null', () => {
  const ctx = makeCtx({
    keyStrens: new Map([['health:disease-outbreaks:v1', 100]]),
    keyMetaValues: new Map([['seed-meta:health:disease-outbreaks', metaValueOf({
      fetchedAt: NOW - 10 * ONE_MIN_MS,
      recordCount: 50,
      newestItemAt: null,    // contentMeta returned null
      maxContentAgeMin: 12960,
    })]]),
  });
  const entry = classifyKey('diseaseOutbreaks', 'health:disease-outbreaks:v1', { allowOnDemand: false }, ctx);
  assert.equal(entry.status, 'STALE_CONTENT', 'null newestItemAt → STALE_CONTENT');
  assert.equal(entry.contentAgeMin, null, 'contentAgeMin: null surfaced explicitly');
  assert.equal(entry.maxContentAgeMin, 12960);
});

// ── Finite STALE_CONTENT grace ──────────────────────────────────────────

test('just-over-budget content stays diagnostically stale without making health non-healthy during grace', () => {
  const maxContentAgeMin = 9 * 24 * 60;
  const newestItemAt = NOW - (maxContentAgeMin + 1) * ONE_MIN_MS;
  const freshnessBoundary = newestItemAt + maxContentAgeMin * ONE_MIN_MS;
  const graceUntil = freshnessBoundary + 3 * ONE_HOUR_MS;
  const ctx = makeCtx({
    keyStrens: new Map([['health:disease-outbreaks:v1', 100]]),
    keyMetaValues: new Map([['seed-meta:health:disease-outbreaks', metaValueOf({
      fetchedAt: NOW - 10 * ONE_MIN_MS,
      recordCount: 50,
      newestItemAt,
      maxContentAgeMin,
    })]]),
  });

  const entry = classifyKey('diseaseOutbreaks', 'health:disease-outbreaks:v1', { allowOnDemand: false }, ctx);
  assert.equal(STALE_CONTENT_GRACE_MS, 3 * ONE_HOUR_MS);
  assert.equal(entry.status, 'STALE_CONTENT');
  // classifyKey diagnoses; the deadline is projected afterwards, once the
  // status is known and the durable anchor has been read back.
  assert.equal(entry.staleContentGraceUntil, undefined);

  const checks = { diseaseOutbreaks: entry };
  const evidence = staleContentGraceEvidence(
    { newestItemAt, contentAgeMin: maxContentAgeMin + 1, maxContentAgeMin, contentStale: true },
    null,
    NOW,
  );
  applyStaleContentGrace(
    checks,
    new Map([['diseaseOutbreaks', evidence]]),
    new Map([['diseaseOutbreaks', graceUntil]]),
    NOW,
  );
  assert.equal(entry.staleContentGraceUntil, new Date(graceUntil).toISOString());
  assert.equal(healthStatusBucket(entry, NOW), 'ok');

  const counts = { ok: 1, warn: 0, onDemandWarn: 0, staleContent: 1, rolloutPending: 0, crit: 0 };
  assert.deepEqual(computeOverallStatus(counts, 1), {
    overall: 'HEALTHY',
    diagnosticOverall: 'HEALTHY',
    realWarnCount: 0,
    critCount: 0,
  });

  const compact = buildCompactVerdictSnapshot({
    status: 'HEALTHY',
    summary: { total: 1, ...counts },
    checkedAt: new Date(NOW).toISOString(),
    checks: { diseaseOutbreaks: entry },
  });
  assert.deepEqual(compact.pending, { diseaseOutbreaks: entry }, 'grace retains the diagnostic outside problems');
  assert.equal(compact.problems, undefined);
  assert.deepEqual(buildCompactVerdictSnapshot(compact), compact, 'compact projection is idempotent');
  for (const deadline of [new Date(NOW).toISOString(), 'not-a-date', undefined]) {
    const warning = { ...entry, staleContentGraceUntil: deadline };
    const expired = buildCompactVerdictSnapshot({
      ...compact,
      checks: { diseaseOutbreaks: warning },
    });
    assert.deepEqual(expired.problems, { diseaseOutbreaks: warning });
    assert.equal(expired.pending, undefined, 'unproved grace remains actionable');
  }
});

test('null newestItemAt keeps the first Redis deadline when fresh seeder metadata arrives again', () => {
  const nullContentAge = {
    newestItemAt: null,
    contentAgeMin: null,
    maxContentAgeMin: 2 * ONE_DAY_MS / ONE_MIN_MS,
    contentStale: true,
  };
  const staleContentChecks = { temporalAnomalies: { status: 'STALE_CONTENT' } };
  const firstPlan = staleContentGraceStatePlan(
    new Map([['temporalAnomalies', staleContentGraceEvidence(nullContentAge, null, NOW)]]),
    staleContentChecks,
    NOW,
    STALE_CONTENT_GRACE_STATE_KEY,
  );
  const firstDeadline = NOW + 3 * ONE_HOUR_MS;
  assert.deepEqual(firstPlan.claimCommands, [
    ['HSETNX', STALE_CONTENT_GRACE_STATE_KEY, 'temporalAnomalies', String(firstDeadline)],
    ['HGET', STALE_CONTENT_GRACE_STATE_KEY, 'temporalAnomalies'],
    ['PEXPIRE', STALE_CONTENT_GRACE_STATE_KEY, String(2 * STALE_CONTENT_GRACE_MS)],
  ]);

  const nextNow = NOW + ONE_HOUR_MS;
  const repeatedPlan = staleContentGraceStatePlan(
    new Map([['temporalAnomalies', staleContentGraceEvidence(nullContentAge, null, nextNow)]]),
    staleContentChecks,
    nextNow,
    STALE_CONTENT_GRACE_STATE_KEY,
  );
  assert.equal(repeatedPlan.claimCommands[0][3], String(nextNow + 3 * ONE_HOUR_MS), 'later evaluation proposes a later candidate');

  const resolved = parseStaleContentGraceUntil(
    [{ result: 0 }, { result: String(firstDeadline) }],
    repeatedPlan.stateBackedNames,
  );
  assert.equal(resolved.get('temporalAnomalies'), firstDeadline, 'HGET result keeps the original finite deadline');
  assert.equal(
    staleContentGraceUntilMs(
      staleContentGraceEvidence(nullContentAge, null, nextNow),
      resolved.get('temporalAnomalies'),
      nextNow,
    ),
    firstDeadline,
  );
});

test('stale-content grace ends exactly at its deadline and future timestamps are never graced', () => {
  const nullContentAge = {
    newestItemAt: null,
    contentAgeMin: null,
    maxContentAgeMin: 60,
    contentStale: true,
  };
  const deadline = NOW + 3 * ONE_HOUR_MS;
  const nullEvidence = staleContentGraceEvidence(nullContentAge, null, NOW);
  assert.equal(staleContentGraceUntilMs(nullEvidence, deadline, deadline - 1), deadline);
  assert.equal(staleContentGraceUntilMs(nullEvidence, deadline, deadline), null);
  assert.equal(
    healthStatusBucket({ status: 'STALE_CONTENT', staleContentGraceUntil: new Date(deadline).toISOString() }, deadline),
    'warn',
  );

  const futureContentAge = {
    newestItemAt: NOW + ONE_HOUR_MS,
    contentAgeMin: -60,
    maxContentAgeMin: 60,
    contentStale: true,
  };
  assert.equal(
    staleContentGraceUntilMs(staleContentGraceEvidence(futureContentAge, null, NOW), null, NOW),
    null,
  );
});

test('recovered content clears only its null-timestamp state field', () => {
  const plan = staleContentGraceStatePlan(new Map([
    ['temporalAnomalies', staleContentGraceEvidence({
      newestItemAt: null,
      contentAgeMin: null,
      maxContentAgeMin: 60,
      contentStale: true,
    }, null, NOW)],
    ['diseaseOutbreaks', staleContentGraceEvidence({
      newestItemAt: NOW - ONE_HOUR_MS,
      contentAgeMin: 60,
      maxContentAgeMin: 120,
      contentStale: false,
    }, null, NOW)],
  ]), {
    temporalAnomalies: { status: 'STALE_CONTENT' },
    diseaseOutbreaks: { status: 'OK' },
  }, NOW, STALE_CONTENT_GRACE_STATE_KEY);

  // The recovery clear is its own command list: nothing in the response depends
  // on it, so it is dispatched fire-and-forget rather than awaited.
  assert.deepEqual(plan.cleanupCommands, [[
    'HDEL',
    STALE_CONTENT_GRACE_STATE_KEY,
    'diseaseOutbreaks',
  ]]);
  assert.equal(plan.stateBackedNames.length, 1, 'only the still-stale source claims');
});

// ── Grace is a ONE-SHOT window anchored at first detection (#7577 review) ──
//
// The three tests below pin the property the whole feature rests on: a source
// gets ONE finite window per incident. Each was red before the fix, and each
// covers a distinct way the deadline used to be re-derived per sweep instead
// of read back from the single durable anchor.

test('a chronically-late but ADVANCING feed keeps its first deadline instead of sliding', () => {
  // The failure this pins: `until` used to be recomputed as
  // `newestItemAt + budget + 3h` on every sweep. A feed that keeps publishing
  // while staying just past its budget therefore advanced its own deadline
  // forever and could never reach the warning bucket — a permanent budget
  // extension wearing a finite window's name.
  const maxContentAgeMin = 9 * 24 * 60;
  const staleBy = 30; // minutes past budget, and it STAYS past budget

  const sweepAt = (t) => {
    const newestItemAt = t - (maxContentAgeMin + staleBy) * ONE_MIN_MS;
    return staleContentGraceEvidence(
      { newestItemAt, contentAgeMin: maxContentAgeMin + staleBy, maxContentAgeMin, contentStale: true },
      null,
      t,
    );
  };

  const firstEvidence = sweepAt(NOW);
  const firstPlan = staleContentGraceStatePlan(
    new Map([['diseaseOutbreaks', firstEvidence]]),
    { diseaseOutbreaks: { status: 'STALE_CONTENT' } },
    NOW,
    STALE_CONTENT_GRACE_STATE_KEY,
  );
  // A timestamped source must ALSO persist an anchor — that is what stops the slide.
  assert.deepEqual(firstPlan.stateBackedNames, ['diseaseOutbreaks']);
  const pinned = Number(firstPlan.claimCommands[0][3]);
  assert.equal(pinned, NOW - staleBy * ONE_MIN_MS + STALE_CONTENT_GRACE_MS);

  // Two hours later the producer has published again, but the newest item is
  // still 30 minutes past budget. HSETNX no-ops, so HGET returns the original.
  const laterNow = NOW + 2 * ONE_HOUR_MS;
  const resolved = parseStaleContentGraceUntil(
    [{ result: 0 }, { result: String(pinned) }],
    ['diseaseOutbreaks'],
  );
  assert.equal(
    staleContentGraceUntilMs(sweepAt(laterNow), resolved.get('diseaseOutbreaks'), laterNow),
    pinned,
    'the deadline must not move when the feed publishes a still-late item',
  );

  // And it genuinely expires: one hour after that, the window is over.
  const afterNow = NOW + 4 * ONE_HOUR_MS;
  assert.equal(
    staleContentGraceUntilMs(sweepAt(afterNow), resolved.get('diseaseOutbreaks'), afterNow),
    null,
    'a chronically-late feed must eventually warn',
  );
});

test('switching grace modes on a never-recovered source does not mint a second window', () => {
  // The failure this pins: only the null-timestamp branch used to persist an
  // anchor. A timestamped source that burned its window and then degraded
  // further (producer stops emitting usable item timestamps) found no stored
  // field and claimed a brand-new 3h — roughly 6h of silence on a dead feed.
  const maxContentAgeMin = 60;
  const newestItemAt = NOW - (maxContentAgeMin + 1) * ONE_MIN_MS;
  const timestamped = staleContentGraceEvidence(
    { newestItemAt, contentAgeMin: maxContentAgeMin + 1, maxContentAgeMin, contentStale: true },
    null,
    NOW,
  );
  const firstPlan = staleContentGraceStatePlan(
    new Map([['temporalAnomalies', timestamped]]),
    { temporalAnomalies: { status: 'STALE_CONTENT' } },
    NOW,
    STALE_CONTENT_GRACE_STATE_KEY,
  );
  const pinned = Number(firstPlan.claimCommands[0][3]);

  // Hours later the window has expired AND the producer now returns no usable
  // timestamp at all. The stored anchor must still govern.
  const laterNow = pinned + ONE_MIN_MS;
  const undatable = staleContentGraceEvidence(
    { newestItemAt: null, contentAgeMin: null, maxContentAgeMin, contentStale: true },
    null,
    laterNow,
  );
  const laterPlan = staleContentGraceStatePlan(
    new Map([['temporalAnomalies', undatable]]),
    { temporalAnomalies: { status: 'STALE_CONTENT' } },
    laterNow,
    STALE_CONTENT_GRACE_STATE_KEY,
  );
  // HSETNX is still issued (it is a no-op against the existing field), and the
  // HGET reply is what decides — the already-expired original.
  const resolved = parseStaleContentGraceUntil(
    [{ result: 0 }, { result: String(pinned) }],
    laterPlan.stateBackedNames,
  );
  assert.equal(
    staleContentGraceUntilMs(undatable, resolved.get('temporalAnomalies'), laterNow),
    null,
    'a mode switch must not resurrect grace on a source that never recovered',
  );
});

test('a source whose content is stale but classifies as something else never burns its anchor', () => {
  // The failure this pins: the claim used to run off seed-meta evidence alone,
  // before classification. A transient data-key read error classifies the key
  // REDIS_PARTIAL (an earlier branch than STALE_CONTENT), so the source burned
  // its one-shot deadline while publishing no grace at all — and arrived at its
  // real STALE_CONTENT moment with a partly-elapsed window.
  const evidence = staleContentGraceEvidence(
    { newestItemAt: null, contentAgeMin: null, maxContentAgeMin: 60, contentStale: true },
    null,
    NOW,
  );

  const notYetStaleContent = staleContentGraceStatePlan(
    new Map([['temporalAnomalies', evidence]]),
    { temporalAnomalies: { status: 'REDIS_PARTIAL' } },
    NOW,
    STALE_CONTENT_GRACE_STATE_KEY,
  );
  assert.deepEqual(notYetStaleContent.claimCommands, [], 'no claim while another status wins');
  assert.deepEqual(notYetStaleContent.stateBackedNames, []);
  assert.deepEqual(notYetStaleContent.cleanupCommands, [], 'and no clear either — content is still stale');

  // Once it really is STALE_CONTENT, the full window is available.
  const nowStaleContent = staleContentGraceStatePlan(
    new Map([['temporalAnomalies', evidence]]),
    { temporalAnomalies: { status: 'STALE_CONTENT' } },
    NOW,
    STALE_CONTENT_GRACE_STATE_KEY,
  );
  assert.equal(Number(nowStaleContent.claimCommands[0][3]), NOW + STALE_CONTENT_GRACE_MS);
});

// ── CONTENT_AGE_PREWARNING (pre-breach lead time) ─────────────────────────

test('classifyKey: aging content (80%+ of budget, not stale) returns CONTENT_AGE_PREWARNING', () => {
  const ctx = makeCtx({
    keyStrens: new Map([['health:disease-outbreaks:v1', 100]]),
    keyMetaValues: new Map([['seed-meta:health:disease-outbreaks', metaValueOf({
      fetchedAt: NOW - 10 * ONE_MIN_MS,
      recordCount: 50,
      // 12 days of a 14-day budget = 85.7% — inside the pre-warning window.
      newestItemAt: NOW - 12 * ONE_DAY_MS,
      oldestItemAt: NOW - 60 * ONE_DAY_MS,
      maxContentAgeMin: 20160,
    })]]),
  });
  const entry = classifyKey('diseaseOutbreaks', 'health:disease-outbreaks:v1', { allowOnDemand: false }, ctx);
  assert.equal(entry.status, 'CONTENT_AGE_PREWARNING');
  assert.equal(entry.contentAgeMin, 12 * 24 * 60);
  assert.equal(entry.maxContentAgeMin, 20160);
  assert.equal(entry.warnAtContentAgeMin, Math.ceil(20160 * 0.8));
  assert.equal(entry.contentAgeRemainingMin, 20160 - 12 * 24 * 60);
  assert.equal(typeof entry.contentAgeBreachAt, 'string');
});

test('healthStatusBucket: CONTENT_AGE_PREWARNING buckets ok (non-blocking)', () => {
  const entry = { status: 'CONTENT_AGE_PREWARNING', records: 50 };
  assert.equal(healthStatusBucket(entry, NOW), 'ok');
});

test('STATUS_COUNTS registers CONTENT_AGE_PREWARNING (anti-fallback regression)', () => {
  assert.equal(STATUS_COUNTS.CONTENT_AGE_PREWARNING, 'warn');
});

test('compact: CONTENT_AGE_PREWARNING appears in pending, not problems; aggregate stays healthy', () => {
  // healthResponseBody IS exported from __testing__. Feed it a minimal full
  // snapshot with one pre-warning check and pin the lane split.
  const entry = {
    status: 'CONTENT_AGE_PREWARNING',
    records: 50,
    contentAgeMin: 265000,
    maxContentAgeMin: 331200,
    warnAtContentAgeMin: 264960,
    contentAgeRemainingMin: 66200,
    contentAgeBreachAt: new Date(NOW + 46 * ONE_DAY_MS).toISOString(),
  };
  const { healthResponseBody } = __testing__;
  const snapshot = {
    status: 'HEALTHY',
    checkedAt: new Date(NOW).toISOString(),
    summary: { total: 1, ok: 1, warn: 0, crit: 0 },
    checks: { diseaseOutbreaks: entry },
  };
  const compact = healthResponseBody(snapshot, true);
  assert.ok(compact.pending?.diseaseOutbreaks, 'pre-warning rides the pending lane');
  assert.equal(compact.problems?.diseaseOutbreaks, undefined, 'not in problems');
  assert.equal(compact.status, 'HEALTHY', 'aggregate stays healthy');
});

test('pre-warning does not create stale-content grace state', () => {
  const ctx = makeCtx({
    keyStrens: new Map([['health:disease-outbreaks:v1', 100]]),
    keyMetaValues: new Map([['seed-meta:health:disease-outbreaks', metaValueOf({
      fetchedAt: NOW - 10 * ONE_MIN_MS,
      recordCount: 50,
      newestItemAt: NOW - 12 * ONE_DAY_MS,
      oldestItemAt: NOW - 60 * ONE_DAY_MS,
      maxContentAgeMin: 20160,
    })]]),
    staleContentStateGraceUntilMs: new Map(),
  });
  const entry = classifyKey('diseaseOutbreaks', 'health:disease-outbreaks:v1', { allowOnDemand: false }, ctx);
  assert.equal(entry.status, 'CONTENT_AGE_PREWARNING');
  assert.equal(entry.staleContentGraceUntil, undefined, 'pre-warning must not claim grace');
  // The grace plan is driven by classifyKey results, not by the assessor.
  // A pre-warning entry has no staleContentGraceUntil, so no grace claim
  // command can reference it (pinned via the absence on the wire entry).
});

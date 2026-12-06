#!/usr/bin/env node

import { FETCH_PHASE_PUBLISH_RESERVE_MS, loadEnvFile, runSeed, readCanonicalValue } from './_seed-utils.mjs';
import { getOptionalUpstashCreds, upstashCommand } from './_upstash-rest.mjs';
import { CANONICAL_KEY, CACHE_TTL, applyTreasuryAnchor, declareRecords, fetchTreasury, validate } from './seed-national-debt.mjs';

loadEnvFile(import.meta.url);

// The fetch phase runs the 15s Treasury call beside one retried Redis read
// (3 x 5s plus backoff). runSeed clamps it to the section timeout minus its
// publish reserve, so the section timeout carries both phases.
export const NATIONAL_DEBT_TREASURY_FETCH_PHASE_MS = 40_000;
export const NATIONAL_DEBT_TREASURY_SECTION_TIMEOUT_MS = NATIONAL_DEBT_TREASURY_FETCH_PHASE_MS + FETCH_PHASE_PUBLISH_RESERVE_MS;
export const NATIONAL_DEBT_TREASURY_ACTIVATION_KEY = 'seed-activated:economic:national-debt-treasury';
// The Treasury record on its own key gives health a probe that is absent until
// the first run, so the rollout grace applies.
export const NATIONAL_DEBT_TREASURY_KEY = 'economic:national-debt-treasury:v1';

export async function fetchTreasuryReanchor() {
  const [payload, treasury] = await Promise.all([readCanonicalValue(CANONICAL_KEY), fetchTreasury()]);
  return { ...applyTreasuryAnchor(payload, treasury), _treasury: treasury };
}

// Treasury publishes record D at the end of the next business day, so a long
// holiday weekend leaves the newest record about 5.5 days old at the 10:00 UTC
// run. Seven days alarms on a frozen record without paging every holiday.
export const NATIONAL_DEBT_TREASURY_MAX_CONTENT_AGE_MIN = 7 * 24 * 60;
const DAY_MS = 86_400_000;

export function treasuryContentMeta(data) {
  const recordEndTs = Date.parse(data?._treasury?.date) + DAY_MS;
  return Number.isFinite(recordEndTs) ? { newestItemAt: recordEndTs, oldestItemAt: recordEndTs } : null;
}

function stripTreasury({ _treasury, ...payload }) {
  return payload;
}

if (process.argv[1]?.endsWith('seed-national-debt-treasury.mjs')) {
  runSeed('economic', 'national-debt-treasury', CANONICAL_KEY, fetchTreasuryReanchor, {
    validateFn: validate,
    ttlSeconds: CACHE_TTL,
    publishTransform: stripTreasury,
    contentMeta: treasuryContentMeta,
    maxContentAgeMin: NATIONAL_DEBT_TREASURY_MAX_CONTENT_AGE_MIN,
    extraKeys: [{
      key: NATIONAL_DEBT_TREASURY_KEY,
      ttl: CACHE_TTL,
      transform: (data) => data._treasury,
      declareRecords: () => 1,
    }],
    sourceVersion: 'treasury-debt-to-penny-v2',
    recordCount: (data) => data?.entries?.length ?? 0,
    declareRecords,
    schemaVersion: 1,
    // Matches api/health.js SEED_META.nationalDebtTreasury.
    maxStaleMin: 2880,
    fetchPhaseTimeoutMs: NATIONAL_DEBT_TREASURY_FETCH_PHASE_MS,
    // runSeed calls this only after the canonical key and seed-meta are written.
    afterFreshness: async () => {
      const creds = getOptionalUpstashCreds();
      if (!creds) throw new Error('Missing national debt Treasury activation credentials');
      await upstashCommand(creds, ['SET', NATIONAL_DEBT_TREASURY_ACTIVATION_KEY, '1']);
    },
  }).catch((err) => {
    const cause = err.cause ? ` (cause: ${err.cause.message || err.cause.code || err.cause})` : '';
    console.error('FATAL:', (err.message || err) + cause);
    process.exit(1);
  });
}

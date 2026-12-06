#!/usr/bin/env node

import { loadEnvFile, runSeed, readCanonicalValue } from './_seed-utils.mjs';
import { getOptionalUpstashCreds, upstashCommand } from './_upstash-rest.mjs';
import { CANONICAL_KEY, CACHE_TTL, applyTreasuryAnchor, declareRecords, fetchTreasury, validate } from './seed-national-debt.mjs';

loadEnvFile(import.meta.url);

// Treasury fetch is capped at 15s; the rest is one Redis read and the publish.
export const NATIONAL_DEBT_TREASURY_SECTION_TIMEOUT_MS = 30_000;
export const NATIONAL_DEBT_TREASURY_ACTIVATION_KEY = 'seed-activated:economic:national-debt-treasury';

export async function fetchTreasuryReanchor() {
  const [payload, treasury] = await Promise.all([readCanonicalValue(CANONICAL_KEY), fetchTreasury()]);
  return applyTreasuryAnchor(payload, treasury);
}

if (process.argv[1]?.endsWith('seed-national-debt-treasury.mjs')) {
  runSeed('economic', 'national-debt-treasury', CANONICAL_KEY, fetchTreasuryReanchor, {
    validateFn: validate,
    ttlSeconds: CACHE_TTL,
    sourceVersion: 'treasury-debt-to-penny-v2',
    recordCount: (data) => data?.entries?.length ?? 0,
    declareRecords,
    schemaVersion: 1,
    // Matches api/health.js SEED_META.nationalDebtTreasury.
    maxStaleMin: 2880,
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

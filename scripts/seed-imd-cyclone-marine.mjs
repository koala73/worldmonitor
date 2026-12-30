#!/usr/bin/env node
/**
 * IMD marine bulletin seeder (#7005), parsed from IMD's public pages (#7730).
 *
 * Does not write the NWS/ECCC/SWIC weather-alerts key.
 */

import {
  CHROME_UA, getRedisCredentials, loadEnvFile, redisCommand, runSeed,
  SEED_REDIS_RETRY_ATTEMPTS, SEED_REDIS_RETRY_BASE_MS, SEED_VERIFY_COMMAND_TIMEOUT_MS, withRetry,
} from './_seed-utils.mjs';
import { unwrapEnvelope } from './_seed-envelope-source.mjs';
import { parseStoredSeedJson } from './_seed-payload-codec.mjs';
import { getOptionalUpstashCreds, upstashCommand } from './_upstash-rest.mjs';
import {
  IMD_CANONICAL_KEY,
  IMD_MAX_CONTENT_AGE_MIN,
  IMD_SOURCE_VERSION,
  declareImdRecords,
  fetchImdCycloneMarine,
  imdAfterPublish,
  imdContentMeta,
  shouldActivateImdSnapshot,
  validateImdEnvelope,
} from './lib/imd-cyclone-marine.mjs';

import { recoverImdPages } from './lib/imd-alternate-sources.mjs';
import { createImdFailureCapture } from './lib/imd-failure-evidence.mjs';

loadEnvFile(import.meta.url);

export const IMD_ACTIVATION_KEY = 'seed-activated:weather:imd-cyclone-marine:v2';

const CACHE_TTL = 5400;

async function afterImdPublish(data) {
  const creds = getOptionalUpstashCreds();
  const result = imdAfterPublish(data);
  if (!creds || !shouldActivateImdSnapshot(data)) return result;
  try {
    await upstashCommand(creds, ['SET', IMD_ACTIVATION_KEY, '1']);
  } catch (err) {
    console.warn(`  WARN: activation marker write failed: ${err?.message || err}`);
  }
  return result;
}

async function fetchSnapshot({ runStartedAtMs } = {}) {
  let previous = null;
  let previousReadFailed = false;
  try {
    const { url, token } = getRedisCredentials();
    const { result } = await withRetry(
      () => redisCommand(url, token, ['GET', IMD_CANONICAL_KEY], { timeoutMs: SEED_VERIFY_COMMAND_TIMEOUT_MS }),
      SEED_REDIS_RETRY_ATTEMPTS - 1,
      SEED_REDIS_RETRY_BASE_MS,
    );
    previous = unwrapEnvelope(typeof result === 'string' ? parseStoredSeedJson(result) : result).data;
  } catch {
    previousReadFailed = true;
    console.warn('imd-cyclone-marine: last-good read failed');
  }
  let captureFailure;
  try {
    captureFailure = await createImdFailureCapture({ directory: process.env.IMD_FAILURE_EVIDENCE_DIR, runStartedAtMs });
  } catch {
    console.warn('imd-cyclone-marine: failure evidence unavailable');
  }
  return fetchImdCycloneMarine({ userAgent: CHROME_UA, previous, previousReadFailed, captureFailure, recoverPages: recoverImdPages });
}

runSeed('weather', 'imd-cyclone-marine', IMD_CANONICAL_KEY, fetchSnapshot, {
  validateFn: validateImdEnvelope,
  ttlSeconds: CACHE_TTL,
  sourceVersion: IMD_SOURCE_VERSION,
  declareRecords: declareImdRecords,
  zeroIsValid: true,
  schemaVersion: 1,
  maxStaleMin: 45,
  // Nine failed pages plus their alternates, each allowed its full timeout.
  fetchPhaseTimeoutMs: 6 * 60 * 1000,
  contentMeta: imdContentMeta,
  maxContentAgeMin: IMD_MAX_CONTENT_AGE_MIN,
  afterPublish: afterImdPublish,
}).catch((err) => {
  const cause = err.cause ? ` (cause: ${err.cause.message || err.cause.code || err.cause})` : '';
  console.error('FATAL:', (err.message || err) + cause);
  process.exit(1);
});

#!/usr/bin/env node
/**
 * IMD marine bulletin seeder (#7005), parsed from IMD's public pages (#7730).
 *
 * Does not write the NWS/ECCC/SWIC weather-alerts key.
 */

import { loadEnvFile, CHROME_UA, readCanonicalValue, runSeed } from './_seed-utils.mjs';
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

import { createImdFailureCapture } from './lib/imd-failure-evidence.mjs';

loadEnvFile(import.meta.url);

export const IMD_ACTIVATION_KEY = 'seed-activated:weather:imd-cyclone-marine:v2';

const CACHE_TTL = 5400;

async function afterImdPublish(data) {
  const creds = getOptionalUpstashCreds();
  let previousMeta;
  if (creds && data.coverageState === 'degraded') {
    try {
      const { result } = await upstashCommand(creds, ['GET', 'seed-meta:weather:imd-cyclone-marine']);
      previousMeta = typeof result === 'string' ? JSON.parse(result) : result;
    } catch {
      console.warn('imd-cyclone-marine: previous seed metadata unavailable');
    }
  }
  const result = imdAfterPublish(data, previousMeta);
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
  try {
    const existing = await readCanonicalValue(IMD_CANONICAL_KEY);
    if (existing && typeof existing === 'object') previous = existing;
  } catch (err) {
    console.warn(`imd-cyclone-marine: last-good read failed: ${err.message || err}`);
  }
  let captureFailure;
  try {
    captureFailure = await createImdFailureCapture({ directory: process.env.IMD_FAILURE_EVIDENCE_DIR, runStartedAtMs });
  } catch {
    console.warn('imd-cyclone-marine: failure evidence unavailable');
  }
  return fetchImdCycloneMarine({ userAgent: CHROME_UA, previous, captureFailure });
}

runSeed('weather', 'imd-cyclone-marine', IMD_CANONICAL_KEY, fetchSnapshot, {
  validateFn: validateImdEnvelope,
  ttlSeconds: CACHE_TTL,
  sourceVersion: IMD_SOURCE_VERSION,
  declareRecords: declareImdRecords,
  zeroIsValid: true,
  schemaVersion: 1,
  maxStaleMin: 45,
  contentMeta: imdContentMeta,
  maxContentAgeMin: IMD_MAX_CONTENT_AGE_MIN,
  afterPublish: afterImdPublish,
}).catch((err) => {
  const cause = err.cause ? ` (cause: ${err.cause.message || err.cause.code || err.cause})` : '';
  console.error('FATAL:', (err.message || err) + cause);
  process.exit(1);
});

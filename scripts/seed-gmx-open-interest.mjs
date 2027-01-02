#!/usr/bin/env node
// @ts-check
/**
 * GMX Arbitrum BTC/ETH open interest by side seeder.
 *
 * One public Bitpont GET returns both markets on the same five-minute cadence
 * as Hyperliquid flow. The snapshot keeps each side's integer token-unit
 * strings and stores the long share only when it can be trusted.
 */

import {
  loadEnvFile,
  markPreservableFetchFailure,
  runSeed,
  httpRetryError,
  CHROME_UA,
  getRedisCredentials,
  redisCommand,
} from './_seed-utils.mjs';
import {
  GMX_NETWORK,
  buildGmxOpenInterestSnapshot,
  validateGmxSnapshot,
} from './shared/gmx-open-interest.js';

loadEnvFile(import.meta.url);

export const CANONICAL_KEY = 'market:gmx-open-interest:v1';
export const GMX_ACTIVATION_KEY = 'seed-activated:market:gmx-open-interest';
export const CACHE_TTL_SECONDS = 2700; // 9× 5min bundle cadence
export const REQUEST_TIMEOUT_MS = 15_000;
export const BITPONT_GMX_MARKETS_URL = 'https://www.bitpont.com/api/v1/read/gmx.markets';

/**
 * Fetch the shared gmX.markets payload. A 429 carries its Retry-After hint so
 * runSeed's retry waits out the provider cooldown instead of immediately
 * spending another unit from the shared budget.
 */
export async function fetchGmxMarkets(fetchImpl = globalThis.fetch) {
  const resp = await fetchImpl(BITPONT_GMX_MARKETS_URL, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      'User-Agent': CHROME_UA,
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!resp.ok) {
    const err = httpRetryError(resp);
    err.message = `Bitpont gmx.markets HTTP ${resp.status}`;
    if (resp.status === 429 || resp.status >= 500) markPreservableFetchFailure(err);
    throw err;
  }
  const contentType = resp.headers?.get?.('content-type') || '';
  if (!contentType.toLowerCase().includes('application/json')) {
    throw new Error(`Bitpont gmx.markets wrong content-type: ${contentType || '<missing>'}`);
  }
  return resp.json();
}

export function declareRecords(data) {
  return Array.isArray(data?.markets) ? data.markets.length : 0;
}

export async function runGmxOpenInterestSeed(deps = {}) {
  const {
    fetchGmxMarketsImpl = fetchGmxMarkets,
    runSeedImpl = runSeed,
    markActivatedImpl = async () => {
      const { url, token } = getRedisCredentials();
      await redisCommand(url, token, ['SET', GMX_ACTIVATION_KEY, '1', 'NX']);
    },
  } = deps;
  const fetchSnapshot = async () => {
    const payload = await fetchGmxMarketsImpl();
    return buildGmxOpenInterestSnapshot(payload, Date.now());
  };
  const seedOptions = {
    ttlSeconds: CACHE_TTL_SECONDS,
    validateFn: validateGmxSnapshot,
    sourceVersion: 'bitpont-gmx-markets-v1',
    schemaVersion: 1,
    maxStaleMin: 30,
    declareRecords,
    recordCount: (snap) => snap?.markets?.length || 0,
    allowPreservedFetchFailure: true,
    // A fresh readable publish is the deployment-order proof health waits on
    // before it stops softening an absent key as pending activation.
    afterFreshness: async (snap) => {
      if (snap?.markets?.some((market) => market.unavailable === false)) await markActivatedImpl();
    },
  };
  if (deps.runSeedImpl) {
    return deps.runSeedImpl('market', 'gmx-open-interest', CANONICAL_KEY, fetchSnapshot, seedOptions);
  }
  return runSeed('market', 'gmx-open-interest', CANONICAL_KEY, fetchSnapshot, seedOptions);
}

const isMain = process.argv[1]?.endsWith('seed-gmx-open-interest.mjs');
if (isMain) {
  await runGmxOpenInterestSeed().catch((err) => {
    const cause = err.cause ? ` (cause: ${err.cause.message || err.cause.code || err.cause})` : '';
    console.error('FATAL:', (err.message || err) + cause);
    process.exit(1);
  });
}

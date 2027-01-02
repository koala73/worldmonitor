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
  parseRetryAfterUncappedMs,
  getResponseHeader,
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
export const GMX_COOLDOWN_KEY = 'market:gmx-open-interest:cooldown:v1';
export const CACHE_TTL_SECONDS = 2700; // 9× 5min bundle cadence
export const REQUEST_TIMEOUT_MS = 15_000;
export const BITPONT_GMX_MARKETS_URL = 'https://www.bitpont.com/api/v1/read/gmx.markets';
export const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000;

function optionalRedisCreds() {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? { url, token } : null;
}

/**
 * Remaining provider cooldown from a persisted 429 deadline. Fails OPEN: a
 * missed cooldown costs one request, while a stuck read must not silence the
 * feed forever.
 */
export async function readGmxCooldown({ now = Date.now(), creds = optionalRedisCreds(), command = redisCommand } = {}) {
  if (!creds) return 0;
  try {
    const reply = await command(creds.url, creds.token, ['GET', GMX_COOLDOWN_KEY], { label: 'Redis GET GMX cooldown' });
    const raw = reply?.result;
    if (typeof raw !== 'string') return 0;
    const record = JSON.parse(raw);
    const until = Number(record?.until);
    return Number.isFinite(until) ? Math.max(0, until - now) : 0;
  } catch (err) {
    console.warn(`  [GMX] cooldown read failed, proceeding without it: ${err?.message || err}`);
    return 0;
  }
}

/**
 * Persist a Retry-After deadline so the next five-minute tick honors the full
 * cooldown even after this process exits. Never shortens a live deadline and
 * caps an implausible value; a failed write is logged and does not fail the run.
 */
export async function recordGmxCooldown(retryAfterMs, {
  now = Date.now(), creds = optionalRedisCreds(), command = redisCommand, readCooldown = readGmxCooldown,
} = {}) {
  if (!creds || !Number.isFinite(retryAfterMs) || retryAfterMs <= 0) return false;
  const cooldownMs = Math.min(retryAfterMs, MAX_COOLDOWN_MS);
  try {
    const existingMs = await readCooldown({ now, creds, command });
    if (existingMs >= cooldownMs) return true;
    const record = { until: now + cooldownMs, cooldownMs, retryAfterMs, recordedAt: now };
    const ttlSeconds = Math.ceil(cooldownMs / 1000) + 60;
    await command(creds.url, creds.token, ['SET', GMX_COOLDOWN_KEY, JSON.stringify(record), 'EX', ttlSeconds], { label: 'Redis SET GMX cooldown' });
    return true;
  } catch (err) {
    console.warn(`  [GMX] failed to persist cooldown: ${err?.message || err}`);
    return false;
  }
}

/**
 * Fetch the shared gmx.markets payload. A 429 carries its Retry-After hint so
 * runSeed's retry waits out the provider cooldown instead of immediately
 * spending another unit from the shared budget; the deadline is also persisted
 * so a later tick defers the request instead of spending units again.
 */
export async function fetchGmxMarkets(fetchImpl = globalThis.fetch, {
  now = Date.now,
  readCooldown = readGmxCooldown,
  recordCooldown = recordGmxCooldown,
} = {}) {
  const remainingCooldownMs = await readCooldown({ now: now() });
  if (remainingCooldownMs > 0) {
    const err = markPreservableFetchFailure(new Error(
      `Bitpont gmx.markets cooldown active for ${Math.ceil(remainingCooldownMs / 1000)}s`,
    ));
    err.nonRetryable = true;
    err.cooldownRemainingMs = remainingCooldownMs;
    throw err;
  }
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
    if (resp.status === 429) {
      const retryAfterMs = parseRetryAfterUncappedMs(getResponseHeader(resp.headers, 'Retry-After'));
      if (retryAfterMs != null) {
        await recordCooldown(retryAfterMs, { now: now() });
        // A delay longer than the shared retry cap cannot be waited out inside
        // this run; defer to the persisted deadline instead of retrying early.
        if (retryAfterMs > 60_000) err.nonRetryable = true;
      }
      markPreservableFetchFailure(err);
    } else if (resp.status >= 500) {
      markPreservableFetchFailure(err);
    }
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

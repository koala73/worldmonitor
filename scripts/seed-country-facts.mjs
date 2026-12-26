#!/usr/bin/env node

import {
  SEED_LOCK_FENCED_SET_SCRIPT,
  SeedLockLostError,
  getRedisCredentials,
  httpRetryError,
  loadEnvFile,
  parseRedisCommandResponse,
  readSeedSnapshot,
  redisCommand,
  runSeed,
  sleep,
  withRetry,
} from './_seed-utils.mjs';
import { isMainModule } from './lib/main-module.mjs';
import unToIso2 from './shared/un-to-iso2.json' with { type: 'json' };
import {
  COUNTRY_FACTS_ACTIVATION_KEY,
  COUNTRY_FACTS_CANONICAL_KEY,
  COUNTRY_FACTS_MAX_STALE_MIN,
  COUNTRY_FACTS_SOURCE_VERSION,
  MIN_COUNTRY_FACTS_COUNT,
  WIKIDATA_SPARQL_URL,
  WIKIMEDIA_UA,
  buildIso2ToM49,
  countryFactsSeedKey,
  emptyWikiResult,
  extractWikidataEntityId,
  hasWikidataFacts,
  isUsableWikiResult,
  normalizeWikiResult,
  parseWikidataFacts,
  selectWikidataEntityIdForM49,
  wikidataFactsBatchQuery,
  wikidataIdentityBatchQuery,
} from './shared/country-facts-wikidata.mjs';

loadEnvFile(import.meta.url);

// Literal expression kept in this file so tests/seeder-canonical-ttl-vs-cron.test.mjs
// can statically resolve ttlSeconds against the daily bundle interval.
export const COUNTRY_FACTS_TTL_SECONDS = 30 * 24 * 60 * 60;
export const ISO2_TO_M49 = buildIso2ToM49(unToIso2);
export const COUNTRY_CODES = Object.freeze(Object.keys(ISO2_TO_M49).sort());

const IDENTITY_BATCH_SIZE = 50;
const FACTS_BATCH_SIZE = 10;
const SPARQL_TIMEOUT_MS = 20_000;
const MIN_SPARQL_BUDGET_MS = 2_500;
const FETCH_DEADLINE_RESERVE_MS = 10_000;
const BATCH_PAUSE_MS = 200;
const MAX_CONSECUTIVE_BATCH_FAILURES = 3;
const PIPELINE_BATCH_SIZE = 80;
const REDIS_PIPELINE_TIMEOUT_MS = 15_000;

function chunkArray(items, size) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

async function defaultBatchPause(ms, sleepFn) {
  if (ms <= 0) return;
  if (process.env.NODE_TEST_CONTEXT && process.env.WM_SEED_RETRY_DELAY_MS === '0') return;
  await sleepFn(ms);
}

async function executeSparqlQuery(sparql, {
  fetchImpl = globalThis.fetch,
  timeoutMs = SPARQL_TIMEOUT_MS,
  remainingBudgetMs = () => Number.POSITIVE_INFINITY,
} = {}) {
  const url = `${WIKIDATA_SPARQL_URL}?format=json&query=${encodeURIComponent(sparql)}`;
  return withRetry(async () => {
    const remaining = remainingBudgetMs();
    if (remaining < MIN_SPARQL_BUDGET_MS) {
      const budgetErr = new Error('Wikidata seeder fetch budget exhausted');
      budgetErr.nonRetryable = true;
      budgetErr.budgetExhausted = true;
      throw budgetErr;
    }
    const callTimeoutMs = Math.max(1, Math.min(timeoutMs, remaining));
    const response = await fetchImpl(url, {
      headers: {
        'User-Agent': WIKIMEDIA_UA,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(callTimeoutMs),
    });
    if (!response.ok) {
      throw httpRetryError(response, { remainingBudgetMs: remainingBudgetMs() });
    }
    const body = await response.json();
    const bindings = body?.results?.bindings;
    if (!Array.isArray(bindings)) {
      throw new Error('Wikidata response missing results.bindings');
    }
    return bindings;
  }, 2, 1_000);
}

async function runBatchesWithBisection(items, batchSize, runBatch, {
  onItemFailure,
  shouldStop = () => false,
  pauseFn = () => Promise.resolve(),
} = {}) {
  const batches = chunkArray(items, batchSize);
  let consecutiveFailures = 0;

  async function processChunk(chunk) {
    if (chunk.length === 0) return;
    if (shouldStop() || consecutiveFailures >= MAX_CONSECUTIVE_BATCH_FAILURES) {
      for (const item of chunk) onItemFailure(item, new Error('Wikidata fetch stopped early'));
      return;
    }
    try {
      await runBatch(chunk);
      consecutiveFailures = 0;
    } catch (error) {
      if (chunk.length === 1 || error?.budgetExhausted || shouldStop() || error?.status === 429) {
        consecutiveFailures += 1;
        for (const item of chunk) onItemFailure(item, error);
        return;
      }
      const mid = Math.floor(chunk.length / 2);
      await processChunk(chunk.slice(0, mid));
      await pauseFn();
      await processChunk(chunk.slice(mid));
    }
  }

  for (let i = 0; i < batches.length; i += 1) {
    if (i > 0) await pauseFn();
    await processChunk(batches[i]);
  }
}

export async function fetchCountryFactsCorpus({
  fetchImpl = globalThis.fetch,
  sleepFn = sleep,
  now = () => Date.now(),
  fetchDeadlineAtMs,
  readPrevious = () => readSeedSnapshot(COUNTRY_FACTS_CANONICAL_KEY, { strict: true }),
  codes = COUNTRY_CODES,
} = {}) {
  const previous = await readPrevious();
  const previousCountries = previous?.countries && typeof previous.countries === 'object'
    ? previous.countries
    : {};

  const deadlineAt = Number.isFinite(fetchDeadlineAtMs)
    ? fetchDeadlineAtMs - FETCH_DEADLINE_RESERVE_MS
    : Number.POSITIVE_INFINITY;
  const remainingBudgetMs = () => deadlineAt - now();
  const shouldStop = () => remainingBudgetMs() < MIN_SPARQL_BUDGET_MS;
  const pauseFn = () => defaultBatchPause(BATCH_PAUSE_MS, sleepFn);

  const entityByCode = new Map();
  const failedCodes = new Set();

  await runBatchesWithBisection(
    codes,
    IDENTITY_BATCH_SIZE,
    async (batchCodes) => {
      const bindings = await executeSparqlQuery(wikidataIdentityBatchQuery(batchCodes), {
        fetchImpl,
        remainingBudgetMs,
      });
      const byCode = new Map(batchCodes.map((code) => [code, []]));
      for (const binding of bindings) {
        const code = String(binding?.code?.value || '').trim().toUpperCase();
        if (byCode.has(code)) byCode.get(code).push(binding);
      }
      for (const code of batchCodes) {
        entityByCode.set(code, selectWikidataEntityIdForM49(ISO2_TO_M49[code], byCode.get(code)));
      }
    },
    {
      onItemFailure: (code) => {
        failedCodes.add(code);
      },
      shouldStop,
      pauseFn,
    },
  );

  const factEntries = [];
  const freshResults = new Map();
  for (const [code, entityId] of entityByCode) {
    if (entityId) {
      factEntries.push({ code, entityId });
    } else {
      freshResults.set(code, emptyWikiResult(code));
    }
  }

  await runBatchesWithBisection(
    factEntries,
    FACTS_BATCH_SIZE,
    async (batchEntries) => {
      const bindings = await executeSparqlQuery(wikidataFactsBatchQuery(batchEntries), {
        fetchImpl,
        remainingBudgetMs,
      });
      const byEntity = new Map();
      for (const binding of bindings) {
        const qid = extractWikidataEntityId(binding?.country?.value);
        if (!qid) continue;
        if (!byEntity.has(qid)) byEntity.set(qid, []);
        byEntity.get(qid).push(binding);
      }
      for (const { code, entityId } of batchEntries) {
        const parsed = parseWikidataFacts(byEntity.get(entityId) ?? []);
        freshResults.set(code, parsed ? normalizeWikiResult(code, parsed) : emptyWikiResult(code));
      }
    },
    {
      onItemFailure: ({ code }) => {
        failedCodes.add(code);
      },
      shouldStop,
      pauseFn,
    },
  );

  const countries = {};
  let freshCount = 0;
  let retainedCount = 0;
  for (const code of codes) {
    const fresh = freshResults.get(code);
    const prior = previousCountries[code];
    if (freshResults.has(code) && !failedCodes.has(code)) {
      if (hasWikidataFacts(fresh)) {
        countries[code] = fresh;
        freshCount += 1;
        continue;
      }
      if (hasWikidataFacts(prior)) {
        countries[code] = normalizeWikiResult(code, prior);
        retainedCount += 1;
        continue;
      }
      countries[code] = fresh;
      continue;
    }
    if (isUsableWikiResult(prior)) {
      countries[code] = normalizeWikiResult(code, prior);
      retainedCount += 1;
    }
  }

  if (freshCount === 0) {
    throw Object.assign(
      new Error('Wikidata country-facts refresh produced 0 populated fresh countries'),
      { nonRetryable: true },
    );
  }

  const populatedCount = Object.values(countries).filter(hasWikidataFacts).length;
  if (populatedCount < MIN_COUNTRY_FACTS_COUNT) {
    throw Object.assign(
      new Error(`Country facts coverage too low: ${populatedCount} < ${MIN_COUNTRY_FACTS_COUNT}`),
      { nonRetryable: true },
    );
  }

  return {
    countries,
    updatedAt: new Date(now()).toISOString(),
    freshCount,
    retainedCount,
    failedCodes: [...failedCodes],
  };
}

export function validateCountryFactsPayload(data) {
  if (!data || typeof data !== 'object' || !data.countries || typeof data.countries !== 'object') {
    return false;
  }
  const populatedCount = Object.values(data.countries).filter(hasWikidataFacts).length;
  return populatedCount >= MIN_COUNTRY_FACTS_COUNT;
}

export function declareCountryFactsRecords(data) {
  if (!data?.countries || typeof data.countries !== 'object') return 0;
  return Object.values(data.countries).filter(hasWikidataFacts).length;
}

function assertLockFenceReply(reply, lockKey) {
  const result = reply?.result;
  if (!Array.isArray(result) || (result[0] !== 1 && result[0] !== 0)) {
    throw new Error(`Seed lock fence for ${lockKey} returned an unexpected reply: ${JSON.stringify(result)}`);
  }
  if (result[0] === 0) {
    throw new SeedLockLostError(lockKey, typeof result[1] === 'string' ? result[1] : '');
  }
}

function buildFencedSetCommand(lockFence, key, valuePayload, ttlSeconds = '') {
  if (!lockFence) {
    return ttlSeconds === ''
      ? ['SET', key, valuePayload]
      : ['SET', key, valuePayload, 'EX', ttlSeconds];
  }
  return [
    'EVAL',
    SEED_LOCK_FENCED_SET_SCRIPT,
    2,
    lockFence.lockKey,
    key,
    lockFence.runId,
    lockFence.ttlMs,
    valuePayload,
    ttlSeconds,
  ];
}

async function sendRedisCommand(url, token, command, {
  fetchImpl = globalThis.fetch,
  label,
  timeoutMs = REDIS_PIPELINE_TIMEOUT_MS,
} = {}) {
  if (fetchImpl === globalThis.fetch) {
    return redisCommand(url, token, command, { label, timeoutMs });
  }
  const commandName = String(command?.[0] || 'command').toUpperCase();
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': WIKIMEDIA_UA,
    },
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return parseRedisCommandResponse(response, label || `Redis ${commandName}`);
}

export async function publishCountryFactsCohort(data, {
  lockFence,
  canonicalKey,
  payload,
  ttlSeconds,
  fetchImpl = globalThis.fetch,
  credentials = getRedisCredentials(),
} = {}) {
  const { url, token } = credentials;
  const entries = Object.entries(data?.countries ?? {});
  for (let i = 0; i < entries.length; i += PIPELINE_BATCH_SIZE) {
    const batch = entries.slice(i, i + PIPELINE_BATCH_SIZE);
    const commands = batch.map(([code, countryFacts]) => buildFencedSetCommand(
      lockFence,
      countryFactsSeedKey(code),
      JSON.stringify(countryFacts),
      ttlSeconds,
    ));
    const response = await fetchImpl(`${url}/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': WIKIMEDIA_UA,
      },
      body: JSON.stringify(commands),
      signal: AbortSignal.timeout(REDIS_PIPELINE_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw httpRetryError(response);
    }
    const replies = await response.json();
    if (!Array.isArray(replies) || replies.length !== commands.length) {
      throw new Error('Country-facts per-country pipeline returned malformed replies');
    }
    for (const reply of replies) {
      if (reply?.error || reply?.result === 'ERR') {
        throw new Error(`Country-facts per-country write failed: ${reply?.error || reply?.result}`);
      }
      if (lockFence) assertLockFenceReply(reply, lockFence.lockKey);
    }
  }

  const canonicalReply = await sendRedisCommand(
    url,
    token,
    buildFencedSetCommand(lockFence, canonicalKey, payload, ttlSeconds),
    { fetchImpl, label: `Canonical ${canonicalKey}`, timeoutMs: REDIS_PIPELINE_TIMEOUT_MS },
  );
  if (lockFence) assertLockFenceReply(canonicalReply, lockFence.lockKey);

  const activationReply = await sendRedisCommand(
    url,
    token,
    buildFencedSetCommand(lockFence, COUNTRY_FACTS_ACTIVATION_KEY, '1'),
    { fetchImpl, label: `Activation ${COUNTRY_FACTS_ACTIVATION_KEY}`, timeoutMs: 5_000 },
  );
  if (lockFence) assertLockFenceReply(activationReply, lockFence.lockKey);
}

export const COUNTRY_FACTS_SEED_OPTIONS = {
  validateFn: validateCountryFactsPayload,
  ttlSeconds: COUNTRY_FACTS_TTL_SECONDS,
  sourceVersion: COUNTRY_FACTS_SOURCE_VERSION,
  schemaVersion: 1,
  declareRecords: declareCountryFactsRecords,
  maxStaleMin: COUNTRY_FACTS_MAX_STALE_MIN,
  emptyDataIsFailure: true,
  publishTransform: (data) => ({
    countries: data.countries,
    updatedAt: data.updatedAt,
  }),
  preserveKeys: COUNTRY_CODES.map(countryFactsSeedKey),
  publishAtomically: publishCountryFactsCohort,
  fetchPhaseTimeoutMs: 240_000,
  lockTtlMs: 260_000,
};

if (isMainModule(import.meta.url, process.argv[1])) {
  runSeed(
    'intelligence',
    'country-facts',
    COUNTRY_FACTS_CANONICAL_KEY,
    fetchCountryFactsCorpus,
    COUNTRY_FACTS_SEED_OPTIONS,
  ).catch((error) => {
    console.error('FATAL:', error?.message || error);
    process.exit(1);
  });
}

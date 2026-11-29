#!/usr/bin/env node
/**
 * One capture tick for the loss audit (#11492). Temporary, run every 10
 * minutes by .github/workflows/alert-reference-capture.yml.
 *
 *   node --import tsx scripts/capture-alert-reference.mjs            # read, then write the tick
 *   node --import tsx scripts/capture-alert-reference.mjs --dry-run  # every read, no write
 *
 * Reads the reference feeds (breaking wires and tier-1 sources of the full
 * edition) directly, and from Redis the digest's stored copy of each feed, the
 * alert pool, the served digest and the relay's label rows. Records per item
 * the furthest stage it reached. Writes only alerts:loss-capture:v1:* keys,
 * each with a 9-day TTL. scripts/audit-alert-losses.mjs reads them.
 * See scripts/lib/alert-loss-audit.mjs.
 */
import { loadEnvFile } from './_env-file.mjs';
import {
  candidateDays, captureWrites, dayKey, isDirectFetchDue, isReferenceFeed, mergeObservation, observeTick,
  parseFeedItems, recordChanged, servedDigestRows, STAGES, storedFeedCopy, utcDay, withLabels,
} from './lib/alert-loss-audit.mjs';
import { isMainModule } from './lib/main-module.mjs';
import { VARIANT_FEEDS, feedHeadlineLanguage } from '../server/worldmonitor/news/v1/_feeds.ts';
import { rssFeedCacheKey, rssFeedCountryCacheKey } from '../server/worldmonitor/news/v1/_rss-cache.ts';
import { feedItemDateMs, looksLikeRssXml } from '../server/worldmonitor/news/v1/list-feed-digest.ts';
import { getSourceTier } from '../server/_shared/source-tiers.ts';
import { buildClassifyCacheKey } from '../server/worldmonitor/intelligence/v1/_shared.ts';

const USER_AGENT = 'Mozilla/5.0 (compatible; WorldMonitor-AlertReferenceCapture/1.0)';
const VARIANT = 'full';
const POOL_KEY = `news:alert-pool:v2:${VARIANT}`;
const SERVED_KEY = `news:digest:v1:${VARIANT}:en`;
const FETCH_CONCURRENCY = 8;
const FETCH_TIMEOUT_MS = 10_000;
const PIPELINE_CHUNK = 900;
const KEYS_PER_READ = 500;
const READ_VERBS = new Set(['GET', 'MGET', 'HMGET']);

function redisClient(url, token, { dryRun }) {
  const send = async (commands) => {
    if (dryRun) {
      const write = commands.find(([verb]) => !READ_VERBS.has(verb));
      if (write) throw new Error(`dry run refused a ${write[0]} command`);
    }
    const res = await fetch(`${url}/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'worldmonitor-alert-reference-capture/1.0' },
      body: JSON.stringify(commands),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`Redis pipeline: HTTP ${res.status}`);
    return (await res.json()).map((row) => {
      if (row?.error) throw new Error(row.error);
      return row.result;
    });
  };
  return async (commands) => {
    const results = [];
    for (let i = 0; i < commands.length; i += PIPELINE_CHUNK) results.push(...await send(commands.slice(i, i + PIPELINE_CHUNK)));
    return results;
  };
}

const parseJson = (raw) => {
  if (typeof raw !== 'string') return null;
  try { return JSON.parse(raw); } catch { return null; }
};

async function fetchFeed(feed) {
  try {
    const res = await fetch(feed.url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.5' },
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}`, items: [] };
    if (!res.url.startsWith('https://')) return { ok: false, error: 'redirected off https', items: [] };
    const body = await res.text();
    // A bot wall answers 200 with an HTML page: that is an unread feed, not an empty one.
    if (!looksLikeRssXml(body)) return { ok: false, error: 'not a feed (HTML or unknown body)', items: [] };
    return { ok: true, error: null, items: parseFeedItems(body, feedItemDateMs) };
  } catch (err) {
    return { ok: false, error: err?.name === 'TimeoutError' ? 'timeout' : String(err?.message ?? err), items: [] };
  }
}

async function mapLimit(values, limit, fn) {
  const results = new Array(values.length);
  let next = 0;
  const worker = async () => {
    while (next < values.length) {
      const index = next++;
      results[index] = await fn(values[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, worker));
  return results;
}

function referenceFeeds() {
  const byUrl = new Map(Object.values(VARIANT_FEEDS[VARIANT]).flat().map((feed) => [feed.url, feed]));
  return [...byUrl.values()]
    .filter((feed) => isReferenceFeed(feed.name, getSourceTier(feed.name)))
    .map((feed) => ({ name: feed.name, url: feed.url, lang: feedHeadlineLanguage(feed) }));
}

/** Existing records for this tick's observations, and the day hash each one belongs to. */
async function existingRecords(redis, observations, now) {
  const daysById = new Map(observations.map((obs) => [obs.id, candidateDays(obs, now)]));
  const lookups = new Map();
  for (const obs of observations) {
    for (const day of daysById.get(obs.id)) {
      if (!lookups.has(day)) lookups.set(day, []);
      lookups.get(day).push(obs.id);
    }
  }
  const commands = [];
  for (const [day, ids] of lookups) for (let i = 0; i < ids.length; i += KEYS_PER_READ) commands.push({ day, ids: ids.slice(i, i + KEYS_PER_READ) });
  const results = await redis(commands.map(({ day, ids }) => ['HMGET', dayKey(day), ...ids]));
  const found = new Map();
  commands.forEach(({ day, ids }, c) => ids.forEach((id, i) => {
    const record = parseJson(results[c]?.[i]);
    if (record) found.set(`${day}\n${id}`, record);
  }));
  return new Map(observations.map((obs) => {
    const days = daysById.get(obs.id);
    const day = days.find((d) => found.has(`${d}\n${obs.id}`)) ?? (obs.publishedAt !== null ? days[0] : utcDay(now));
    return [obs.id, { day, prev: found.get(`${day}\n${obs.id}`) ?? null }];
  }));
}

/** Label rows for the observations whose record has no label yet. */
async function labelRows(redis, observations, existing) {
  const pending = observations.filter((obs) => !existing.get(obs.id).prev?.label);
  const keys = (await Promise.all(pending.map(async (obs) => {
    const key = await buildClassifyCacheKey(obs.title);
    return [key, `${key}:pool:${VARIANT}`];
  }))).flat();
  const commands = [];
  for (let i = 0; i < keys.length; i += KEYS_PER_READ) commands.push(['MGET', ...keys.slice(i, i + KEYS_PER_READ)]);
  const values = (await redis(commands)).flat();
  return new Map(pending.map((obs, i) => [obs.id, [values[2 * i], values[2 * i + 1]]]));
}

/** One tick. Returns the tick record and the merged records, written unless dryRun. */
export async function captureTick({ dryRun = false } = {}) {
  loadEnvFile(import.meta.url);
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Missing UPSTASH_REDIS_REST_URL or UPSTASH_REDIS_REST_TOKEN');
  const redis = redisClient(url, token, { dryRun });
  const now = Date.now();

  const all = referenceFeeds();
  const feeds = all.filter((feed) => feed.url.startsWith('https://'));
  const due = feeds.filter((feed) => isDirectFetchDue(feed.name, now));
  const [fetchResults, stored] = await Promise.all([
    mapLimit(due, FETCH_CONCURRENCY, fetchFeed),
    redis([
      ...feeds.flatMap((feed) => [['GET', rssFeedCacheKey(VARIANT, feed.url)], ['GET', rssFeedCountryCacheKey(VARIANT, feed.url)]]),
      ['GET', POOL_KEY],
      ['GET', SERVED_KEY],
    ]),
  ]);
  const fetched = new Map(fetchResults.map((result, i) => [due[i].url, result]));
  const pool = parseJson(stored.at(-2));
  const served = parseJson(stored.at(-1));
  const feedInputs = feeds.map((feed, i) => ({
    ...feed,
    direct: fetched.get(feed.url)?.ok ? fetched.get(feed.url).items : null,
    stored: storedFeedCopy(parseJson(stored[2 * i]), parseJson(stored[2 * i + 1])),
  }));

  const observed = observeTick({
    now,
    feeds: feedInputs,
    poolRows: Array.isArray(pool?.items) ? pool.items : [],
    servedRows: servedDigestRows(served),
  });
  const existing = await existingRecords(redis, observed, now);
  const labels = await labelRows(redis, observed, existing);
  const observations = observed.map((obs) => (labels.has(obs.id) ? withLabels(obs, labels.get(obs.id)) : obs));
  const records = observations.map((obs) => {
    const { day, prev } = existing.get(obs.id);
    const record = mergeObservation(prev, obs);
    return { day, record, changed: recordChanged(prev, record) };
  });
  const changed = records.filter((r) => r.changed);

  const failed = due.filter((feed) => !fetched.get(feed.url).ok);
  const durationMs = Date.now() - now;
  const tick = {
    ts: now,
    feeds: feeds.length,
    fetched: due.length - failed.length,
    fetchFailed: failed.map((feed) => feed.name),
    // An empty read is a miss unless the digest also parsed the feed cleanly and
    // found nothing: a feed both readers see empty is quiet, not unread.
    fetchEmpty: feedInputs
      .filter((feed) => feed.direct?.length === 0 && !(feed.stored && !feed.stored.failure && feed.stored.kept.length === 0))
      .map((feed) => feed.name),
    storedOnly: feeds.filter((feed) => !fetched.has(feed.url)).map((feed) => feed.name),
    storedMissing: feedInputs.filter((feed) => !feed.stored).length,
    storedFailing: feedInputs.filter((feed) => feed.stored?.failure).map((feed) => feed.name),
    items: records.length,
    written: dryRun ? 0 : changed.length,
    poolItems: Array.isArray(pool?.items) ? pool.items.length : null,
    servedItems: served ? servedDigestRows(served).length : null,
    skippedNonHttps: all.length - feeds.length,
    durationMs,
  };
  if (!dryRun) await redis(captureWrites({ records: changed, tick }));
  return { tick, records, observed, changedCount: changed.length, feedInputs, fetched };
}

function printDryRun({ tick, records, observed, changedCount, feedInputs, fetched }) {
  console.log(JSON.stringify({ ...tick, fetchFailed: tick.fetchFailed.length, fetchEmpty: tick.fetchEmpty.length, storedOnly: tick.storedOnly.length }, null, 0));
  console.log(`fetch failures: ${tick.fetchFailed.map((name) => `${name} (${fetched.get(feedInputs.find((f) => f.name === name).url).error})`).join(', ') || 'none'}`);
  console.log(`stored copy failing: ${tick.storedFailing.join(', ') || 'none'}; stored copy missing: ${feedInputs.filter((f) => !f.stored).map((f) => f.name).join(', ') || 'none'}`);
  console.log(`fetched OK but parsed 0 items: ${tick.fetchEmpty.join(', ') || 'none'}`);
  for (const lang of ['en', 'other']) {
    const rows = records.filter(({ record }) => (record.lang === 'en') === (lang === 'en'));
    const histogram = STAGES.map((stage) => `${stage}=${rows.filter(({ record }) => record.stage === stage).length}`).join(' ');
    const before = observed.filter((obs) => (obs.lang === 'en') === (lang === 'en'));
    console.log(`stages (${lang}, ${rows.length} items): ${histogram}`);
    console.log(`  this tick before labels: ${STAGES.map((stage) => `${stage}=${before.filter((obs) => obs.stage === stage).length}`).join(' ')}`);
  }
  console.log(`would write ${changedCount} of ${records.length} records across ${new Set(records.map((r) => r.day)).size} day hashes`);
  for (const stage of STAGES) {
    const sample = records.find(({ record }) => record.stage === stage);
    if (sample) console.log(`sample ${stage} [${sample.day}]: ${JSON.stringify(sample.record)}`);
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== '--dry-run')) {
    console.error('usage: capture-alert-reference.mjs [--dry-run]');
    process.exit(1);
  }
  const dryRun = args.includes('--dry-run');
  captureTick({ dryRun })
    .then((result) => {
      if (dryRun) printDryRun(result);
      else console.log(JSON.stringify(result.tick));
    })
    .catch((err) => {
      console.error(err?.message || err);
      process.exit(1);
    });
}

#!/usr/bin/env node
/**
 * Records the breaking-wire and tier-1 feeds as published, for the
 * pre-classifier loss audit (#11492). Writes Redis; the relay runs it every
 * 20 minutes.
 *
 *   node scripts/record-alert-reference-feeds.mjs
 *   node scripts/record-alert-reference-feeds.mjs --store /tmp/reference.json   # records and runs in a local file
 *
 * Fetches every reference feed directly, keeps the items published in the last
 * 36 hours (or undated), and folds each into shadow:alert-reference:v1:<day>
 * with what the digest's cache entry for that feed showed for it at this
 * moment. A feed's items change through the day, so the reference set can
 * only be captured while the day runs. Each run is logged to
 * shadow:alert-reference-runs:v1 so the audit can see capture gaps.
 * See scripts/lib/alert-reference-capture.mjs.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { loadEnvFile } from './_env-file.mjs';
import {
  REFERENCE_RETENTION_DAYS,
  REFERENCE_RUNS_KEY,
  mergeRecord,
  observeDigest,
  parseFeedItems,
  recordDays,
  recordField,
  referenceDayKey,
  referenceFeeds,
  rssFeedCountryKey,
  rssFeedKey,
} from './lib/alert-reference-capture.mjs';

const USER_AGENT = 'Mozilla/5.0 (compatible; WorldMonitor/1.0; +https://worldmonitor.app)';
const FETCH_TIMEOUT_MS = 10_000;
const FETCH_CONCURRENCY = 4;
const WINDOW_MS = 36 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_S = REFERENCE_RETENTION_DAYS * 24 * 60 * 60;
const MAX_PIPELINE_COMMANDS = 500;
const MAX_PIPELINE_BYTES = 800_000;
// Google News answers a burst with 429 or 503 for every later search; more
// requests in the same run only extend the block.
const GOOGLE_BACKOFF_STATUSES = new Set([429, 503]);
const isGoogleNews = (url) => new URL(url).hostname === 'news.google.com';

const readJson = (relative) => JSON.parse(readFileSync(new URL(relative, import.meta.url), 'utf8'));

function parseArgs(argv) {
  if (argv.length === 0) return { store: null };
  const store = argv.length === 1 && argv[0].startsWith('--store=') ? argv[0].slice(8) : argv.length === 2 && argv[0] === '--store' ? argv[1] : null;
  if (!store) throw new Error('usage: record-alert-reference-feeds.mjs [--store <file.json>]');
  return { store };
}

function pipelineChunks(commands) {
  const chunks = [];
  let chunk = [];
  let bytes = 0;
  for (const command of commands) {
    const size = JSON.stringify(command).length;
    if (chunk.length > 0 && (chunk.length >= MAX_PIPELINE_COMMANDS || bytes + size > MAX_PIPELINE_BYTES)) {
      chunks.push(chunk);
      chunk = [];
      bytes = 0;
    }
    chunk.push(command);
    bytes += size;
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

function redisClient() {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Missing UPSTASH_REDIS_REST_URL or UPSTASH_REDIS_REST_TOKEN');
  return async (commands) => {
    const results = [];
    for (const chunk of pipelineChunks(commands)) {
      const res = await fetch(`${url}/pipeline`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'worldmonitor-alert-reference/1.0' },
        body: JSON.stringify(chunk),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`Redis pipeline: HTTP ${res.status}`);
      for (const row of await res.json()) {
        if (row?.error) throw new Error(row.error);
        results.push(row.result);
      }
    }
    return results;
  };
}

const parseJson = (raw) => {
  if (typeof raw !== 'string') return null;
  try { return JSON.parse(raw); } catch { return null; }
};

/** Where records and runs live: Redis, or a local JSON file. */
function redisStore(redis) {
  return {
    async read(fieldsByDay) {
      const commands = [];
      const slots = [];
      for (const [day, fields] of fieldsByDay) {
        const list = [...fields];
        for (let i = 0; i < list.length; i += 200) {
          commands.push(['HMGET', referenceDayKey(day), ...list.slice(i, i + 200)]);
          slots.push([day, list.slice(i, i + 200)]);
        }
      }
      const results = await redis(commands);
      const found = new Map();
      slots.forEach(([day, fields], i) => fields.forEach((field, j) => {
        const record = parseJson(results[i]?.[j]);
        if (record) found.set(`${day}\n${field}`, record);
      }));
      return found;
    },
    async write(recordsByDay, run) {
      const commands = [];
      for (const [day, records] of recordsByDay) {
        const entries = [...records];
        for (let i = 0; i < entries.length; i += 50) {
          commands.push(['HSET', referenceDayKey(day), ...entries.slice(i, i + 50).flatMap(([field, record]) => [field, JSON.stringify(record)])]);
        }
        commands.push(['EXPIRE', referenceDayKey(day), String(RETENTION_S)]);
      }
      commands.push(['ZADD', REFERENCE_RUNS_KEY, String(run.ts), JSON.stringify(run)]);
      commands.push(['ZREMRANGEBYSCORE', REFERENCE_RUNS_KEY, '-inf', `(${run.ts - REFERENCE_RETENTION_DAYS * DAY_MS}`]);
      await redis(commands);
    },
  };
}

function fileStore(path) {
  const data = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { records: {}, runs: [] };
  return {
    async read(fieldsByDay) {
      const found = new Map();
      for (const [day, fields] of fieldsByDay) {
        for (const field of fields) if (data.records[day]?.[field]) found.set(`${day}\n${field}`, data.records[day][field]);
      }
      return found;
    },
    async write(recordsByDay, run) {
      for (const [day, records] of recordsByDay) data.records[day] = { ...data.records[day], ...Object.fromEntries(records) };
      data.runs = [...data.runs.filter((r) => r.ts >= run.ts - REFERENCE_RETENTION_DAYS * DAY_MS), run];
      writeFileSync(path, JSON.stringify(data));
    },
  };
}

async function fetchFeeds(feeds, now) {
  let googleBackoff = false;
  const results = new Map();
  const queue = [...feeds];
  async function worker() {
    for (let feed = queue.shift(); feed; feed = queue.shift()) {
      if (googleBackoff && isGoogleNews(feed.url)) {
        results.set(feed.url, { error: 'google backoff' });
        continue;
      }
      try {
        const res = await fetch(feed.url, {
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*' },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (GOOGLE_BACKOFF_STATUSES.has(res.status) && isGoogleNews(feed.url)) googleBackoff = true;
        if (!res.ok) {
          results.set(feed.url, { error: `HTTP ${res.status}` });
          continue;
        }
        results.set(feed.url, { items: parseFeedItems(await res.text(), now) });
      } catch (err) {
        results.set(feed.url, { error: err?.name === 'TimeoutError' ? 'timeout' : String(err?.message || err) });
      }
    }
  }
  await Promise.all(Array.from({ length: FETCH_CONCURRENCY }, worker));
  return { results, googleBackoff };
}

async function readDigestEntries(redis, feeds) {
  const commands = [];
  const slots = [];
  for (const feed of feeds) {
    for (const edition of feed.editions) {
      commands.push(['GET', rssFeedKey(edition, feed.url)]);
      slots.push([feed.url, edition, 'entry']);
      // Country rows are written for the full edition only.
      if (edition === 'full') {
        commands.push(['GET', rssFeedCountryKey(edition, feed.url)]);
        slots.push([feed.url, edition, 'country']);
      }
    }
  }
  const results = await redis(commands);
  const byFeed = new Map();
  slots.forEach(([url, edition, kind], i) => {
    const editions = byFeed.get(url) ?? {};
    editions[edition] = { ...editions[edition], [kind]: parseJson(results[i]) };
    byFeed.set(url, editions);
  });
  return byFeed;
}

async function main() {
  const { store: storePath } = parseArgs(process.argv.slice(2));
  loadEnvFile(import.meta.url);
  const redis = redisClient();
  const store = storePath ? fileStore(storePath) : redisStore(redis);
  const now = Date.now();

  const feeds = referenceFeeds(readJson('./shared/news-catalog.json'), readJson('./shared/source-tiers.json'));
  const { results, googleBackoff } = await fetchFeeds(feeds, now);
  const fetched = feeds.filter((feed) => results.get(feed.url)?.items);
  const failed = feeds.filter((feed) => !results.get(feed.url)?.items);

  const items = fetched.flatMap((feed) => results.get(feed.url).items
    .filter((item) => item.publishedAt === null || item.publishedAt >= now - WINDOW_MS)
    .map((item) => ({ feed, item, field: recordField(feed.url, item.link, item.title), days: recordDays(item.publishedAt, now) })));

  const fieldsByDay = new Map();
  for (const { field, days } of items) for (const day of days) fieldsByDay.set(day, (fieldsByDay.get(day) ?? new Set()).add(field));
  const existing = await store.read(fieldsByDay);
  const digestEntries = await readDigestEntries(redis, fetched);

  const recordsByDay = new Map();
  const states = {};
  for (const { feed, item, field, days } of items) {
    const day = days.find((d) => recordsByDay.get(d)?.has(field) || existing.has(`${d}\n${field}`)) ?? days.at(-1);
    const prev = recordsByDay.get(day)?.get(field) ?? existing.get(`${day}\n${field}`) ?? null;
    const digest = observeDigest({ ...item, firstSeenAt: prev?.firstSeenAt ?? now }, digestEntries.get(feed.url) ?? {}, now);
    const record = mergeRecord(prev, {
      feed: feed.name, url: feed.url, lang: feed.lang, editions: feed.editions,
      title: item.title, link: item.link, publishedAt: item.publishedAt,
      seenAt: now, rank: item.rank, digest,
    });
    if (!recordsByDay.has(day)) recordsByDay.set(day, new Map());
    recordsByDay.get(day).set(field, record);
    states[digest.state] = (states[digest.state] ?? 0) + 1;
  }

  const run = { ts: now, feeds: feeds.length, fetched: fetched.length, failed: failed.map((feed) => feed.name), googleBackoff };
  await store.write(recordsByDay, run);

  console.log(`feeds=${feeds.length} fetched=${fetched.length} failed=${failed.length} googleBackoff=${googleBackoff} items=${items.length} ${Object.entries(states).map(([s, n]) => `${s}=${n}`).join(' ')}`);
  for (const feed of failed) console.log(`  failed: ${feed.name}: ${results.get(feed.url)?.error ?? 'unknown'}`);
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});

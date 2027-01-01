#!/usr/bin/env node
/**
 * Records the breaking-wire and tier-1 feeds as published, for the
 * pre-classifier loss audit (#11492). Writes Redis;
 * .github/workflows/alert-reference-capture.yml runs it every 20 minutes, on
 * GitHub's runners rather than in a production service.
 *
 *   node --import tsx scripts/record-alert-reference-feeds.mjs
 *   node --import tsx scripts/record-alert-reference-feeds.mjs --store /tmp/reference.json   # records and runs in a local file
 *
 * Fetches every native reference feed each run and the Google News searches
 * at most once every 55 minutes (15 minutes after a 429 or 503), through the
 * residential proxy in PROXY_URL when it is set, keeps the items
 * published in the last 36 hours (or undated), and folds each into shadow:alert-reference:v1:<day>
 * with what the digest's cache entry for that feed showed for it at this
 * moment. A feed's items change through the day, so the reference set can
 * only be captured while the day runs. Each run is logged to
 * shadow:alert-reference-runs:v1 so the audit can see capture gaps.
 * See scripts/lib/alert-reference-capture.mjs.
 */
import { decodeFeedEntry } from './shared/rss-feed-codec.mjs';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { rssFetchHeadersForHost } from '../api/_rss-fetch-headers.js';
import { loadEnvFile } from './_env-file.mjs';
import { isMainModule } from './lib/main-module.mjs';
import {
  GOOGLE_BACKOFF_S,
  GOOGLE_INTERVAL_S,
  REFERENCE_GOOGLE_CURSOR_KEY,
  REFERENCE_GOOGLE_KEY,
  REFERENCE_RETENTION_DAYS,
  REFERENCE_WINDOW_MS,
  REFERENCE_RUNS_KEY,
  googleBackoffGate,
  googleDecision,
  isGoogleNews,
  mergeRecord,
  observeDigest,
  parseFeedItems,
  foldRecords,
  lookupDays,
  placeRecord,
  recordField,
  referenceDayKey,
  referenceFeeds,
  rotateFeeds,
  rssFeedCountryKey,
  rssFeedKey,
} from './lib/alert-reference-capture.mjs';

const GOOGLE_HELD_OFF = 'google backoff';
const GOOGLE_BUDGET_HELD_OFF = 'google budget';
const GOOGLE_SKIPPED_ERRORS = new Set([GOOGLE_HELD_OFF, GOOGLE_BUDGET_HELD_OFF]);
const FETCH_TIMEOUT_MS = 10_000;
// The largest reference feed is a ~1 MB Google search; the cap only stops a
// misbehaving origin from filling the runner's memory.
export const MAX_FEED_BYTES = 5 * 1024 * 1024;
const TOO_LARGE = 'response too large';

async function readBoundedText(res) {
  if (Number(res.headers?.get?.('content-length')) > MAX_FEED_BYTES) {
    await res.body?.cancel?.().catch(() => {});
    throw new Error(TOO_LARGE);
  }
  const reader = res.body?.getReader?.();
  if (!reader) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_FEED_BYTES) throw new Error(TOO_LARGE);
    return text;
  }
  const chunks = [];
  let total = 0;
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    total += next.value.byteLength;
    if (total > MAX_FEED_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error(TOO_LARGE);
    }
    chunks.push(next.value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
const FETCH_CONCURRENCY = 4;
// Sequential with a polite stagger so 135 Google News searches do not burst
// ~15 req/s from one GHA runner IP and trip mid-batch 429/503 throttling (#11492).
const GOOGLE_FETCH_CONCURRENCY = 1;
export const GOOGLE_REQUEST_DELAY_MS = 250;
// Hard wall-clock ceiling for the sequential Google batch so slow timeouts
// cannot exhaust the 12-minute GHA job and lose completed native captures.
export const GOOGLE_BATCH_BUDGET_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_S = REFERENCE_RETENTION_DAYS * 24 * 60 * 60;
const MAX_PIPELINE_COMMANDS = 500;
const MAX_PIPELINE_BYTES = 800_000;
// Google News answers a burst with 429 or 503 for every later search; more
// requests only extend the block.
const GOOGLE_BACKOFF_STATUSES = new Set([429, 503]);
// Google News throttles GitHub's runner IPs: direct batches lost 6 to 10 of 24
// hourly captures a day and left 2-4.5 hour gaps (2026-12-06..08, #11492). With
// PROXY_URL set, searches go out through residential exits instead. A proxied
// search takes about 2 s (tunnel plus TLS), so three workers, each on its own
// sticky session, keep the batch well inside GOOGLE_BATCH_BUDGET_MS. A 429/503
// moves that worker to a new session and retries; a failed tunnel falls back
// to a direct request, and repeated tunnel failures end proxy use for the run.
export const GOOGLE_PROXY_CONCURRENCY = 3;
export const GOOGLE_PROXY_SESSION_RETRIES = 2;
export const GOOGLE_PROXY_FAILURE_LIMIT = 3;
const { parseProxyConfigForAttempt, proxyFetch } = createRequire(import.meta.url)('./_proxy-utils.cjs');
const redactProxy = (text) => String(text ?? '').replace(/(\w+:\/\/)?[^/\s:@]+:[^/\s@]+@/g, '$1***:***@');

const GOOGLE_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_GOOGLE_REDIRECTS = 3;

/**
 * One request through the proxy on sticky session `attempt`, as a Response so
 * the caller reads it like a direct fetch. Throws when the tunnel fails.
 * Google answers some searches with a 302 to its own canonical spelling of the
 * query, which a direct fetch follows; the tunnel does not, so redirects that
 * stay on news.google.com are followed here.
 */
export async function proxiedGoogleFetch(url, { proxy, attempt, headers, signal, timeoutMs, proxyFetchRaw = proxyFetch }) {
  const config = parseProxyConfigForAttempt(proxy, attempt);
  if (!config) throw new Error('invalid proxy configuration');
  let target = url;
  for (let hop = 0; ; hop++) {
    const res = await proxyFetchRaw(target, config, { headers, accept: headers?.Accept, signal, timeoutMs, maxResponseBytes: MAX_FEED_BYTES });
    const next = GOOGLE_REDIRECT_STATUSES.has(res.status) && res.location ? new URL(res.location, target) : null;
    if (next && hop < MAX_GOOGLE_REDIRECTS && next.protocol === 'https:' && isGoogleNews(next.href)) {
      target = next.href;
      continue;
    }
    const nullBody = [204, 205, 304].includes(res.status);
    return new Response(nullBody ? null : res.buffer, { status: res.status, headers: { 'content-type': res.contentType || 'application/xml' } });
  }
}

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
    async write(recordsByDay, run, removals = new Map(), { googleCursor } = {}) {
      const commands = [];
      for (const [day, records] of recordsByDay) {
        const entries = [...records];
        for (let i = 0; i < entries.length; i += 50) {
          commands.push(['HSET', referenceDayKey(day), ...entries.slice(i, i + 50).flatMap(([field, record]) => [field, JSON.stringify(record)])]);
        }
        commands.push(['EXPIRE', referenceDayKey(day), String(RETENTION_S)]);
      }
      // After the HSETs, so a move never leaves the record in neither day.
      for (const [day, fields] of removals) {
        const list = [...fields];
        for (let i = 0; i < list.length; i += 200) commands.push(['HDEL', referenceDayKey(day), ...list.slice(i, i + 200)]);
      }
      if (googleCursor !== undefined) {
        commands.push(['SET', REFERENCE_GOOGLE_CURSOR_KEY, String(googleCursor), 'EX', String(RETENTION_S)]);
      }
      commands.push(['ZADD', REFERENCE_RUNS_KEY, String(run.ts), JSON.stringify(run)]);
      commands.push(['ZREMRANGEBYSCORE', REFERENCE_RUNS_KEY, '-inf', `(${run.ts - REFERENCE_RETENTION_DAYS * DAY_MS}`]);
      await redis(commands);
    },
    async claimGoogle(now) {
      const { claim } = googleDecision(null, now);
      const [claimed, current, cursorRaw] = await redis([
        ['SET', REFERENCE_GOOGLE_KEY, JSON.stringify(claim), 'NX', 'EX', String(GOOGLE_INTERVAL_S)],
        ['GET', REFERENCE_GOOGLE_KEY],
        ['GET', REFERENCE_GOOGLE_CURSOR_KEY],
      ]);
      const parsedCursor = Number.parseInt(cursorRaw ?? '0', 10);
      const offset = Number.isInteger(parsedCursor) && parsedCursor >= 0 ? parsedCursor : 0;
      // The key's expiry is the schedule; its value only says why it is held.
      if (claimed === 'OK') return { fetch: true, skip: null, offset };
      return { fetch: false, skip: parseJson(current)?.reason === 'backoff' ? 'backoff' : 'schedule', offset };
    },
    async backoffGoogle(now) {
      await redis([['SET', REFERENCE_GOOGLE_KEY, JSON.stringify(googleBackoffGate(now)), 'EX', String(GOOGLE_BACKOFF_S)]]);
    },
  };
}

export function fileStore(path) {
  const data = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { records: {}, runs: [] };
  return {
    async claimGoogle(now) {
      const decision = googleDecision(data.google, now);
      if (decision.fetch) data.google = decision.claim;
      const offset = Number.isInteger(data.googleCursor) && data.googleCursor >= 0 ? data.googleCursor : 0;
      return { ...decision, offset };
    },
    async backoffGoogle(now) {
      data.google = googleBackoffGate(now);
    },
    async read(fieldsByDay) {
      const found = new Map();
      for (const [day, fields] of fieldsByDay) {
        for (const field of fields) if (data.records[day]?.[field]) found.set(`${day}\n${field}`, data.records[day][field]);
      }
      return found;
    },
    async write(recordsByDay, run, removals = new Map(), { googleCursor } = {}) {
      for (const [day, records] of recordsByDay) data.records[day] = { ...data.records[day], ...Object.fromEntries(records) };
      for (const [day, fields] of removals) for (const field of fields) delete data.records[day]?.[field];
      if (googleCursor !== undefined) data.googleCursor = googleCursor;
      data.runs = [...data.runs.filter((r) => r.ts >= run.ts - REFERENCE_RETENTION_DAYS * DAY_MS), run];
      writeFileSync(path, JSON.stringify(data));
    },
  };
}

/**
 * Fetches native feeds four at a time and, when `fetchGoogle`, Google News
 * searches sequentially with polite inter-request pacing (`googleDelayMs`),
 * starting from `googleOffset` so omitted tail searches resume on the next run.
 * After a Google 429/503 or once `googleBudgetMs` expires, remaining searches
 * are not requested; only 429/503 sets `googleBackoff`. A feed that answers
 * but yields no item is empty. With `googleProxy`, searches go through
 * `proxyFetchImpl` (see GOOGLE_PROXY_CONCURRENCY); a 429/503 counts only once
 * every session retry was throttled.
 * @returns {Promise<{results: Map<string, {items?: object[], empty?: true, error?: string}>, googleBackoff: boolean, googleBudgetExceeded: boolean, nextGoogleOffset: number, googleProxied: number, googleProxyFailures: number}>}
 */
export async function fetchFeeds(feeds, {
  now,
  fetchGoogle,
  googleOffset = 0,
  fetchImpl = (...args) => globalThis.fetch(...args),
  googleDelayMs = GOOGLE_REQUEST_DELAY_MS,
  googleBudgetMs = GOOGLE_BATCH_BUDGET_MS,
  nowImpl = Date.now,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  googleProxy = null,
  proxyFetchImpl = proxiedGoogleFetch,
  // A random first session gives each run fresh exits.
  googleSessionBase = Math.floor(Math.random() * 10_000),
}) {
  let googleBackoff = false;
  let googleProxied = 0;
  let googleProxyFailures = 0;
  let proxyDown = !googleProxy;
  const googleConcurrency = googleProxy ? GOOGLE_PROXY_CONCURRENCY : GOOGLE_FETCH_CONCURRENCY;
  const sessionRotations = new Array(googleConcurrency).fill(0);
  const sessionFor = (worker) => googleSessionBase + worker + googleConcurrency * sessionRotations[worker];
  let googleBudgetExceeded = false;
  let googleStoppedAt = null;
  const googleStopped = () => googleBackoff || googleBudgetExceeded;
  // Parallel proxy workers can stop out of order, so the resume point is the
  // earliest search any of them left unfinished.
  const stopAt = (index) => { googleStoppedAt = googleStoppedAt === null ? index : Math.min(googleStoppedAt, index); };
  const googleDeadline = nowImpl() + googleBudgetMs;
  const googleFeeds = feeds.filter((f) => isGoogleNews(f.url));
  const startOffset = googleFeeds.length > 0
    ? ((Number.isInteger(googleOffset) ? googleOffset : 0) % googleFeeds.length + googleFeeds.length) % googleFeeds.length
    : 0;
  const results = new Map();
  const googleTimeout = () => Math.max(1, Math.min(FETCH_TIMEOUT_MS, googleDeadline - nowImpl()));
  // Direct fallbacks share the runner IP, so they go one at a time with the
  // polite gap even while the proxy workers run in parallel. A turn lasts
  // until its body is read, and a queued turn rechecks the backoff and the
  // batch deadline before it sends anything.
  let directGoogleQueue = Promise.resolve();
  let directGoogleCount = 0;
  const directGoogle = (url, init, queueIndex) => {
    const turn = directGoogleQueue.then(async () => {
      if (directGoogleCount++ > 0 && googleDelayMs > 0 && !googleStopped()) await sleepImpl(googleDelayMs);
      if (googleBackoff) {
        stopAt(queueIndex);
        return { heldOff: GOOGLE_HELD_OFF };
      }
      if (googleBudgetExceeded || nowImpl() >= googleDeadline) {
        googleBudgetExceeded = true;
        stopAt(queueIndex);
        return { heldOff: GOOGLE_BUDGET_HELD_OFF };
      }
      const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(googleTimeout()) });
      if (GOOGLE_BACKOFF_STATUSES.has(res.status)) {
        googleBackoff = true;
        stopAt(queueIndex + 1);
      }
      let body = null;
      if (res.ok) {
        body = await readBoundedText(res);
      } else {
        await res.body?.cancel?.().catch(() => {});
      }
      return new Response([204, 205, 304].includes(res.status) ? null : body, { status: res.status });
    });
    directGoogleQueue = turn.catch(() => {});
    return turn;
  };
  async function googleRequest(url, init, worker, queueIndex) {
    for (let retry = 0; !proxyDown; retry++) {
      let res;
      try {
        const timeoutMs = googleTimeout();
        res = await proxyFetchImpl(url, { proxy: googleProxy, attempt: sessionFor(worker), headers: init.headers, signal: AbortSignal.timeout(timeoutMs), timeoutMs });
      } catch (err) {
        if (nowImpl() >= googleDeadline) throw err;
        googleProxyFailures++;
        if (googleProxyFailures >= GOOGLE_PROXY_FAILURE_LIMIT) proxyDown = true;
        console.warn(`  google proxy failed (${googleProxyFailures}${proxyDown ? ', direct for the rest of the run' : ''}): ${redactProxy(err?.message || err)}`);
        break;
      }
      if (GOOGLE_BACKOFF_STATUSES.has(res.status) && retry < GOOGLE_PROXY_SESSION_RETRIES) {
        await res.body?.cancel?.().catch(() => {});
        sessionRotations[worker]++;
        continue;
      }
      if (res.ok) googleProxied++;
      return res;
    }
    // Without a proxy the single paced worker already spaces direct requests.
    return googleProxy ? directGoogle(url, init, queueIndex) : fetchImpl(url, { ...init, signal: AbortSignal.timeout(googleTimeout()) });
  }
  async function fetchOne(feed, queueIndex, worker = 0) {
    const google = isGoogleNews(feed.url);
    if (google) {
      if (googleBackoff) {
        // A worker that was pacing when another hit the backoff resumes here next run.
        stopAt(queueIndex);
        return { error: GOOGLE_HELD_OFF };
      }
      if (googleBudgetExceeded || nowImpl() >= googleDeadline) {
        googleBudgetExceeded = true;
        stopAt(queueIndex);
        return { error: GOOGLE_BUDGET_HELD_OFF };
      }
    }
    try {
      const init = {
        headers: {
          ...rssFetchHeadersForHost(new URL(feed.url).hostname),
          Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
        },
      };
      const res = google
        ? await googleRequest(feed.url, init, worker, queueIndex)
        : await fetchImpl(feed.url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (res.heldOff) return { error: res.heldOff };
      if (GOOGLE_BACKOFF_STATUSES.has(res.status) && google) {
        googleBackoff = true;
        // Advance past the attempted search so one persistently failing query
        // cannot wedge the cursor and starve healthy searches.
        stopAt(queueIndex + 1);
      }
      if (!res.ok) return { error: `HTTP ${res.status}` };
      const items = parseFeedItems(await readBoundedText(res), now);
      // A 200 with no parsable item is reported as empty: a Google search with
      // no result for the day looks the same as a broken page.
      return items.length > 0 ? { items } : { empty: true };
    } catch (err) {
      if (google && nowImpl() >= googleDeadline) {
        googleBudgetExceeded = true;
        // Retry the interrupted search with a full timeout on the next batch.
        stopAt(queueIndex);
      }
      return { error: err?.name === 'TimeoutError' ? 'timeout' : String(err?.message || err) };
    }
  }
  const pool = async (queue, concurrency, delayMs = 0) => {
    let nextIndex = 0;
    const worker = async (workerId) => {
      for (let idx = nextIndex++; idx < queue.length; idx = nextIndex++) {
        const feed = queue[idx];
        const google = isGoogleNews(feed.url);
        if (delayMs > 0 && idx > 0 && !(google && googleStopped())) {
          if (google && nowImpl() + delayMs >= googleDeadline) {
            googleBudgetExceeded = true;
            stopAt(idx);
          } else {
            await sleepImpl(delayMs);
          }
        }
        results.set(feed.url, await fetchOne(feed, idx, workerId));
      }
    };
    await Promise.all(Array.from({ length: concurrency }, (_, workerId) => worker(workerId)));
  };
  await Promise.all([
    pool(feeds.filter((f) => !isGoogleNews(f.url)), FETCH_CONCURRENCY),
    fetchGoogle ? pool(rotateFeeds(googleFeeds, startOffset), googleConcurrency, googleDelayMs) : null,
  ]);
  const nextGoogleOffset = !fetchGoogle || googleFeeds.length === 0
    ? startOffset
    : googleStoppedAt === null
      ? 0
      : (startOffset + googleStoppedAt) % googleFeeds.length;
  return { results, googleBackoff, googleBudgetExceeded, nextGoogleOffset, googleProxied, googleProxyFailures };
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
    editions[edition] = { ...editions[edition], [kind]: decodeFeedEntry(parseJson(results[i])) };
    byFeed.set(url, editions);
  });
  return byFeed;
}

/**
 * Folds each captured item into its stored record and decides where it lives.
 * A record already filed under another day (an undated copy that now has a
 * date) moves: it is written under its new day and removed from the old one.
 * @param {Array<{feed:object,item:object,field:string,days:string[]}>} items
 * @param {Map<string, object>} existing stored records keyed `${day}\n${field}`
 * @param {(item:object, feed:object) => object} observe the digest state for an item
 * @returns {{ recordsByDay: Map<string, Map<string, object>>, removals: Map<string, Set<string>>, states: Record<string, number> }}
 */
export function planWrites(items, existing, observe, now) {
  const current = new Map(existing);
  const recordsByDay = new Map();
  const removals = new Map();
  const states = {};
  for (const { feed, item, field, days } of items) {
    const holders = days.filter((d) => current.has(`${d}\n${field}`));
    const prev = foldRecords(holders.map((d) => current.get(`${d}\n${field}`)));
    // mergeRecord keeps the first known date, so the record is filed by it.
    const { day, moveFrom } = placeRecord(prev?.publishedAt ?? item.publishedAt ?? null, now, holders);
    const digest = observe({ ...item, firstSeenAt: prev?.firstSeenAt ?? now }, feed);
    const record = mergeRecord(prev, {
      feed: feed.name, url: feed.url, lang: feed.lang, editions: feed.editions,
      title: item.title, link: item.link, originPublisher: item.originPublisher, publishedAt: item.publishedAt,
      seenAt: now, rank: item.rank, digest,
    });
    for (const old of moveFrom) {
      current.delete(`${old}\n${field}`);
      recordsByDay.get(old)?.delete(field);
      if (!removals.has(old)) removals.set(old, new Set());
      removals.get(old).add(field);
    }
    current.set(`${day}\n${field}`, record);
    removals.get(day)?.delete(field);
    if (!recordsByDay.has(day)) recordsByDay.set(day, new Map());
    recordsByDay.get(day).set(field, record);
    states[digest.state] = (states[digest.state] ?? 0) + 1;
  }
  return { recordsByDay, removals, states };
}

async function main() {
  const { store: storePath } = parseArgs(process.argv.slice(2));
  loadEnvFile(import.meta.url);
  const redis = redisClient();
  const store = storePath ? fileStore(storePath) : redisStore(redis);
  const now = Date.now();

  const feeds = referenceFeeds(readJson('./shared/news-catalog.json'), readJson('./shared/source-tiers.json'));
  const google = await store.claimGoogle(now);
  const googleProxy = process.env.PROXY_URL?.trim() || null;
  const { results, googleBackoff, googleBudgetExceeded, nextGoogleOffset, googleProxied, googleProxyFailures } = await fetchFeeds(feeds, {
    now, fetchGoogle: google.fetch, googleOffset: google.offset, googleProxy,
  });
  // Only 429/503 throttling sets the cross-run backoff hold; budget exhaustion
  // ends only this batch and saves nextGoogleOffset for the next scheduled run.
  if (googleBackoff) await store.backoffGoogle(now);
  // Searches held back after a Google 429/503 or budget cutoff were never requested.
  const attempted = feeds.filter((feed) => results.has(feed.url) && !GOOGLE_SKIPPED_ERRORS.has(results.get(feed.url).error));
  const fetched = attempted.filter((feed) => results.get(feed.url).items);
  const empty = attempted.filter((feed) => results.get(feed.url).empty);
  const failed = attempted.filter((feed) => results.get(feed.url).error);

  const items = fetched.flatMap((feed) => results.get(feed.url).items
    .filter((item) => item.publishedAt === null || item.publishedAt >= now - REFERENCE_WINDOW_MS)
    .map((item) => ({ feed, item, field: recordField(feed.url, item.link, item.title), days: lookupDays(item.publishedAt, now) })));

  const fieldsByDay = new Map();
  for (const { field, days } of items) for (const day of days) fieldsByDay.set(day, (fieldsByDay.get(day) ?? new Set()).add(field));
  const existing = await store.read(fieldsByDay);
  const digestEntries = await readDigestEntries(redis, fetched);
  const { recordsByDay, removals, states } = planWrites(items, existing, (item, feed) => observeDigest(item, digestEntries.get(feed.url) ?? {}, now), now);

  const googleSearches = feeds.filter((feed) => isGoogleNews(feed.url) && results.has(feed.url));
  const run = {
    ts: now, feeds: feeds.length, fetched: fetched.length, empty: empty.map((feed) => feed.name), failed: failed.map((feed) => feed.name),
    googleFetched: google.fetch, googleSkip: google.skip, googleBackoff, googleBudgetExceeded,
    googleSearches: googleSearches.length,
    googleAnswered: googleSearches.filter((feed) => !results.get(feed.url).error).length,
    googleProxy: Boolean(googleProxy), googleProxied, googleProxyFailures,
  };
  await store.write(recordsByDay, run, removals, google.fetch ? { googleCursor: nextGoogleOffset } : {});

  console.log(`feeds=${feeds.length} attempted=${attempted.length} heldOff=${results.size - attempted.length} fetched=${fetched.length} empty=${empty.length} failed=${failed.length} google=${google.fetch ? 'fetched' : `skipped:${google.skip}`} googleBackoff=${googleBackoff} googleBudgetExceeded=${googleBudgetExceeded} googleOffset=${google.offset}->${nextGoogleOffset} googleProxy=${googleProxy ? `${googleProxied} answered, ${googleProxyFailures} tunnel failures` : 'off'} items=${items.length} ${Object.entries(states).map(([s, n]) => `${s}=${n}`).join(' ')}`);
  for (const feed of failed) console.log(`  failed: ${feed.name}: ${redactProxy(results.get(feed.url)?.error ?? 'unknown')}`);
}

if (isMainModule(import.meta.url, process.argv[1])) {
  main().catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
}

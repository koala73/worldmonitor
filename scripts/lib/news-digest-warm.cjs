'use strict';

// The relay's digest warm loop. A feed's rows are fetched only while a digest
// that includes it builds, and a digest builds only when someone requests that
// (edition, language) pair. Without this loop a feed in a language no reader
// requests is never fetched, so whole-catalog readers (get_media_perspective,
// country headlines) miss it. The loop requests every pair in
// scripts/shared/news-digest-warm-cells.json through the normal digest path,
// so it reuses that path's fetch, row keys, guards and last-good gate.
//
// Each cell is requested just after its own cached body expires. A request
// before that is a cache hit and rebuilds nothing; every second after it is a
// second in which a reader finds no body and waits for a full rebuild. The
// response's generatedAt says when the body expires, whoever built it, so a
// restarted relay or a body a reader built needs no special case.
//
// Lives in scripts/lib so tests can run it without booting the relay.

const { buildClassifyDigestHeaders, resolveClassifyApiBase } = require('./classify-digest-request.cjs');

// How long the digest handler caches a body (DIGEST_CACHE_TTL_S in
// server/worldmonitor/news/v1/_lastgood-store.ts; a test pins the two).
const DIGEST_WARM_BODY_TTL_MS = 900_000;
// generatedAt is stamped as the build ends, just before Redis starts the TTL.
// This covers that write, normally under a second, and small clock differences.
const DIGEST_WARM_EXPIRY_MARGIN_MS = 3_000;
// The write may take up to its 5 s Redis timeout, so a body this little past
// its TTL is about to expire: ask again after one more margin.
const DIGEST_WARM_LATE_EXPIRY_MS = 10_000;
// A body served later than that means the clocks disagree or something in
// between caches the response. Ask again soon, but never in a tight loop.
const DIGEST_WARM_OVERDUE_RETRY_MS = 30_000;
// First requests start evenly across this window, so a relay that boots with
// every body expired does not start every build at once.
const DIGEST_WARM_SPREAD_MS = 12 * 60 * 1000;
// The digest answers within its own 25 s response deadline.
const DIGEST_WARM_REQUEST_TIMEOUT_MS = 35_000;
const DIGEST_WARM_HEARTBEAT_KEY = 'relay:heartbeat:news-digest-warm';
// Health keeps the probe soft until the first healthy heartbeat writes this.
const DIGEST_WARM_ACTIVATION_KEY = 'seed-activated:news:digest-warm:v1';
const DIGEST_WARM_HEARTBEAT_INTERVAL_MS = 15 * 60 * 1000;
// A cell answers at least once in this long, or the heartbeat counts it failed.
const DIGEST_WARM_RESULT_MAX_AGE_MS = 17 * 60 * 1000;
// Health alarms after 64 min (api/health.js); the key must outlive that
// boundary so a late heartbeat reads as STALE_SEED, not EMPTY.
const DIGEST_WARM_HEARTBEAT_TTL_SECONDS = 68 * 60;

function buildDigestWarmUrl(cell, env = process.env) {
  const variant = encodeURIComponent(cell.edition);
  const lang = encodeURIComponent(cell.lang);
  return `${resolveClassifyApiBase(env)}/api/news/v1/list-feed-digest?variant=${variant}&lang=${lang}`;
}

function count(value) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * fresh: the digest served a current build. stale: it served a last-good
 * replay, so this request's build did not publish. failed: nothing served.
 */
function classifyDigestWarmResponse(status, body) {
  if (status < 200 || status >= 300) return { outcome: 'failed', reason: `http-${status}` };
  const coverage = body && typeof body === 'object' ? body.coverage : null;
  if (!coverage || typeof coverage !== 'object') return { outcome: 'failed', reason: 'malformed' };
  const feeds = { feedTotal: count(coverage.feedTotal), feedCompleted: count(coverage.feedCompleted) };
  if (coverage.state === 'unavailable') {
    return { outcome: 'failed', reason: coverage.staleReason || 'unavailable', ...feeds };
  }
  if (coverage.servedStale) {
    return { outcome: 'stale', reason: coverage.staleReason || 'stale', ...feeds };
  }
  return { outcome: 'fresh', reason: '', generatedAt: Date.parse(body.generatedAt), ...feeds };
}

async function fetchDigestWarmCell(cell, {
  fetchImpl = globalThis.fetch,
  env = process.env,
  userAgent,
  relayKey,
  timeoutMs = DIGEST_WARM_REQUEST_TIMEOUT_MS,
} = {}) {
  try {
    const resp = await fetchImpl(buildDigestWarmUrl(cell, env), {
      headers: buildClassifyDigestHeaders({ userAgent, relayKey }),
      // fetch would carry the relay key to a redirect target on another
      // origin; the digest never redirects, so a redirect is a failed cell.
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = resp.ok ? await resp.json() : null;
    return classifyDigestWarmResponse(resp.status, body);
  } catch (error) {
    const name = error && typeof error === 'object' ? error.name : '';
    return { outcome: 'failed', reason: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'error' };
  }
}

/**
 * How long to wait before asking for a cell again: until the body it just
 * served has expired. A replay or a failure left no new body, so it waits a
 * whole TTL, as if the request had built one.
 */
function digestWarmDelayMs(result, now) {
  const ageMs = result.outcome === 'fresh' ? now - result.generatedAt : 0;
  if (!(ageMs > 0)) return DIGEST_WARM_BODY_TTL_MS + DIGEST_WARM_EXPIRY_MARGIN_MS;
  if (ageMs >= DIGEST_WARM_BODY_TTL_MS + DIGEST_WARM_LATE_EXPIRY_MS) return DIGEST_WARM_OVERDUE_RETRY_MS;
  return Math.max(0, DIGEST_WARM_BODY_TTL_MS - ageMs) + DIGEST_WARM_EXPIRY_MARGIN_MS;
}

/**
 * Runs one endless loop per cell, plus one that hands a summary of every
 * cell's last answer to onHeartbeat once the first requests have settled and
 * then at each heartbeat interval. No cell waits for another. Never settles.
 */
function runDigestWarmLoop(cells, {
  fetchCell,
  onHeartbeat = async () => {},
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
  spreadMs = DIGEST_WARM_SPREAD_MS,
} = {}) {
  const gapMs = cells.length > 1 ? spreadMs / (cells.length - 1) : 0;
  const latest = new Map();

  const warmCell = async (cell, index) => {
    await sleep(Math.round(index * gapMs));
    for (;;) {
      let result;
      try {
        result = await fetchCell(cell);
      } catch {
        result = { outcome: 'failed', reason: 'error' };
      }
      latest.set(cell, { result, at: now() });
      await sleep(digestWarmDelayMs(result, now()));
    }
  };

  const heartbeat = async () => {
    await sleep(spreadMs + DIGEST_WARM_REQUEST_TIMEOUT_MS);
    for (;;) {
      const at = now();
      const results = cells.map((cell) => {
        const last = latest.get(cell);
        const current = last && at - last.at <= DIGEST_WARM_RESULT_MAX_AGE_MS;
        return { ...cell, ...(current ? last.result : { outcome: 'failed', reason: 'overdue' }) };
      });
      try {
        await onHeartbeat(summarizeDigestWarm(results, at));
      } catch (error) {
        console.warn('[DigestWarm] Heartbeat error:', error?.message || error);
      }
      await sleep(DIGEST_WARM_HEARTBEAT_INTERVAL_MS);
    }
  };

  return Promise.all([...cells.map(warmCell), heartbeat()]);
}

function summarizeDigestWarm(results, fetchedAt) {
  const totals = { fresh: 0, stale: 0, failed: 0 };
  const languages = {};
  const failures = [];
  for (const result of results) {
    totals[result.outcome] += 1;
    const lang = (languages[result.lang] ??= { cells: 0, served: 0, feedTotal: 0, feedCompleted: 0 });
    lang.cells += 1;
    if (result.outcome !== 'failed') lang.served += 1;
    lang.feedTotal += result.feedTotal ?? 0;
    lang.feedCompleted += result.feedCompleted ?? 0;
    if (result.outcome !== 'fresh') failures.push(`${result.edition}:${result.lang}:${result.reason}`);
  }
  return {
    fetchedAt,
    // Health's record count: cells whose last answer served news.
    recordCount: totals.fresh + totals.stale,
    cells: results.length,
    ...totals,
    languages,
    failures,
  };
}

/**
 * The heartbeat vouches for the loop only when at least half its cells served
 * news. Below that, the heartbeat ages and health reports the loop stale.
 */
function shouldPublishDigestWarmHeartbeat(summary) {
  return summary.cells > 0 && summary.recordCount * 2 >= summary.cells;
}

module.exports = {
  DIGEST_WARM_ACTIVATION_KEY,
  DIGEST_WARM_BODY_TTL_MS,
  DIGEST_WARM_EXPIRY_MARGIN_MS,
  DIGEST_WARM_HEARTBEAT_INTERVAL_MS,
  DIGEST_WARM_HEARTBEAT_KEY,
  DIGEST_WARM_HEARTBEAT_TTL_SECONDS,
  DIGEST_WARM_OVERDUE_RETRY_MS,
  DIGEST_WARM_REQUEST_TIMEOUT_MS,
  DIGEST_WARM_RESULT_MAX_AGE_MS,
  DIGEST_WARM_SPREAD_MS,
  buildDigestWarmUrl,
  classifyDigestWarmResponse,
  digestWarmDelayMs,
  fetchDigestWarmCell,
  runDigestWarmLoop,
  shouldPublishDigestWarmHeartbeat,
  summarizeDigestWarm,
};

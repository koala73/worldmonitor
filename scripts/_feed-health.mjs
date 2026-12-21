/**
 * #4920 (a): pure feed-health payload builder.
 *
 * Consumed by scripts/validate-rss-feeds.mjs after its validation run to
 * turn per-feed results into the published `news:feed-health:v1` payload,
 * carrying cross-run state (consecutive-empty streaks) so "silent zero"
 * Google News wrappers — feeds that respond 200 with zero items when
 * Google's ranking shifts — become visible instead of rotting quietly.
 *
 * #6624: CBC is native RSS (not a GNews wrapper) and is Canada's only
 * default-on source. Wrapper-only `silentZeros` would never flag a
 * sustained CBC 403/empty. The same consecutive-empty streak therefore
 * also publishes `sustainedFailures` so a persistent fetch failure
 * surfaces on the existing feed-health path.
 *
 * #12826: list every native (non-wrapper) feed past that streak in
 * `sustainedFailures`. Seed-meta `status=error` still alarms only for
 * CBC — ordinary third-party outages must stay visible without marking
 * `seed-meta:news:feed-health` unhealthy.
 *
 * Pure module: no I/O. The caller reads the previous payload from Redis
 * and passes it in.
 */

/** A Google News search wrapper — the class of feed that silently zeroes. */
export function isGoogleNewsWrapper(url) {
  return typeof url === 'string' && url.includes('news.google.com/rss/');
}

/** Catalogued CBC native RSS (www or apex). Not a GNews workaround. */
export function isCbcRss(url) {
  return typeof url === 'string' && /^https?:\/\/(?:www\.)?cbc\.ca\//i.test(url);
}

/**
 * Consecutive EMPTY runs (this run included) before a wrapper feed is
 * flagged as a silent zero. One empty run can be Google jitter; two daily
 * runs of zero items on a search wrapper is a real coverage hole.
 */
export const SILENT_ZERO_THRESHOLD = 2;

/**
 * Same window as silent-zeros: one native 403/empty is a blip; two consecutive
 * DEAD/EMPTY runs list the feed as a sustained failure (#6624, #12826).
 */
export const SUSTAINED_FAILURE_THRESHOLD = SILENT_ZERO_THRESHOLD;

/** Cause published in seed-meta with status=error; the health endpoints relay it. */
export const SUSTAINED_ALARM_ERROR_CODE = 'CBC_FEED_SUSTAINED_FAILURE';

/**
 * Listed failures that escalate seed-meta to error.
 * CBC only: listing every third-party outage must not flip the seed unhealthy (#12826).
 */
export function sustainedAlarms(payload) {
  const listed = Array.isArray(payload?.sustainedFailures) ? payload.sustainedFailures : [];
  return listed.filter((feed) => isCbcRss(feed.url));
}

/**
 * @param {Array<{ name: string; url: string; status: 'OK'|'STALE'|'DEAD'|'EMPTY'|'SKIP'; detail?: string; catalog?: string }>} results
 * @param {{ feeds?: Record<string, { consecutiveEmpty?: number }> } | null} previousPayload
 * @param {number} nowMs
 */
export function buildFeedHealthPayload(results, previousPayload, nowMs) {
  const prevFeeds = previousPayload && typeof previousPayload === 'object' && previousPayload.feeds
    ? previousPayload.feeds
    : {};

  const feeds = {};
  const summary = { ok: 0, stale: 0, dead: 0, empty: 0, skipped: 0 };
  const silentZeros = [];
  const sustainedFailures = [];

  for (const result of results) {
    const key = result.url;
    const status = result.status;
    if (status === 'OK') summary.ok++;
    else if (status === 'STALE') summary.stale++;
    else if (status === 'DEAD') summary.dead++;
    else if (status === 'EMPTY') summary.empty++;
    else summary.skipped++;

    const wrapper = isGoogleNewsWrapper(result.url);
    const cbc = isCbcRss(result.url);
    const prevStreak = Number.isFinite(prevFeeds[key]?.consecutiveEmpty)
      ? prevFeeds[key].consecutiveEmpty
      : 0;
    // DEAD counts toward the streak too — a wrapper that flips between
    // "200 with zero items" and timeouts is still delivering nothing.
    // Native 403s land as DEAD; empty bodies as EMPTY. Either is "nothing".
    const deliveredNothing = status === 'EMPTY' || status === 'DEAD';
    const consecutiveEmpty = deliveredNothing ? prevStreak + 1 : 0;
    const native = !wrapper;
    const sustainedFailure = native && consecutiveEmpty >= SUSTAINED_FAILURE_THRESHOLD;

    const entry = {
      name: result.name,
      status,
      catalog: result.catalog ?? 'client',
      wrapper,
      consecutiveEmpty,
    };
    if (cbc) entry.cbc = true;
    if (sustainedFailure) entry.sustainedFailure = true;
    if (result.detail) entry.detail = String(result.detail).slice(0, 120);
    feeds[key] = entry;

    if (wrapper && consecutiveEmpty >= SILENT_ZERO_THRESHOLD) {
      silentZeros.push({ name: result.name, url: result.url, consecutiveEmpty });
    }
    if (sustainedFailure) {
      sustainedFailures.push({
        name: result.name,
        url: result.url,
        consecutiveEmpty,
        status,
      });
    }
  }

  silentZeros.sort((a, b) => b.consecutiveEmpty - a.consecutiveEmpty || a.name.localeCompare(b.name));
  sustainedFailures.sort((a, b) => b.consecutiveEmpty - a.consecutiveEmpty || a.name.localeCompare(b.name));

  return {
    v: 1,
    checkedAt: nowMs,
    summary,
    feedCount: results.length,
    silentZeros,
    sustainedFailures,
    feeds,
  };
}

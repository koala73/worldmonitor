import { createHash } from 'node:crypto';

import { buildDedupMaterial, notificationQueueingEnabled } from '../shared/notification-dedup.cjs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// #8398: relay-emitted watchlist_story_alert events must not carry a link
// outside the item's registered publisher set. CJS require (not ESM import)
// because the digest-notifications cron bundles scripts/lib as CJS-adjacent
// helpers and the relay gate module is dependency-free CJS by design.
const { gateRelayStoryLink } = require('./publisher-link-relay-gate.cjs');
import { buildWatchlistStoryEvents, resolveWatchlistScoreMin, WATCHLIST_STORY_EVENT_TYPE } from './watchlist-story-events.mjs';

export const WATCHLIST_SCAN_DEDUP_TTL_SECONDS = 24 * 60 * 60;
const WATCHLIST_SCAN_WINDOW_MS = 24 * 60 * 60 * 1000;
const WATCHLIST_SCAN_ACCUMULATORS = [
  'digest:accumulator:v1:full:en',
  'digest:accumulator:v1:finance:en',
];

function flatArrayToObject(flat) {
  const obj = Object.create(null);
  if (!Array.isArray(flat)) return obj;
  for (let i = 0; i + 1 < flat.length; i += 2) {
    obj[flat[i]] = flat[i + 1];
  }
  return obj;
}

export async function publishWatchlistNotificationEvent(
  { eventType, payload, severity, dedupTtl = WATCHLIST_SCAN_DEDUP_TTL_SECONDS },
  { upstashRest, nowMs = () => Date.now(), logger = console } = {},
) {
  if (typeof upstashRest !== 'function') throw new Error('upstashRest dependency is required');
  if (!notificationQueueingEnabled()) return false;
  const dedupMaterial = buildDedupMaterial(eventType, payload?.title, payload?.coalesceKey);
  const dedupHash = createHash('sha256').update(dedupMaterial).digest('hex').slice(0, 16);
  const dedupKey = `wm:notif:scan-dedup:${eventType}:${dedupHash}`;
  const isNew = (await upstashRest('SET', dedupKey, '1', 'NX', 'EX', String(dedupTtl))) === 'OK';
  if (!isNew) return false;
  const msg = JSON.stringify({ eventType, payload, severity, publishedAt: nowMs() });
  let pushed;
  try {
    pushed = await upstashRest('LPUSH', 'wm:events:queue', msg);
  } catch (err) {
    logger.warn?.(`[digest] watchlist LPUSH failed for ${eventType} - rolling back dedup key: ${err?.message ?? err}`);
    try { await upstashRest('DEL', dedupKey); } catch {}
    return false;
  }
  if (typeof pushed !== 'number') {
    logger.warn?.(`[digest] watchlist LPUSH failed for ${eventType} - rolling back dedup key`);
    try { await upstashRest('DEL', dedupKey); } catch {}
    return false;
  }
  logger.log?.(
    `[digest] watchlist queued ${severity} ${eventType}: ` +
      `${String(payload?.title ?? '').slice(0, 60)} tickers=${(payload?.tickers ?? []).join(',')}`,
  );
  return true;
}

export async function scanAndEnqueueWatchlistStoryEvents(nowMs, {
  env = process.env,
  upstashRest,
  upstashPipeline,
  readStoryTracksChunked,
  accumulatorCache,
  fieldsForAccumulator,
  tickerDictionary,
  publishNotificationEvent,
  logger = console,
  accumulators = WATCHLIST_SCAN_ACCUMULATORS,
  scanWindowMs = WATCHLIST_SCAN_WINDOW_MS,
} = {}) {
  try {
    if (typeof upstashRest !== 'function') throw new Error('upstashRest dependency is required');
    if (!accumulatorCache) {
      if (typeof upstashPipeline !== 'function') throw new Error('upstashPipeline dependency is required');
      if (typeof readStoryTracksChunked !== 'function') throw new Error('readStoryTracksChunked dependency is required');
    }

    const scoreMin = resolveWatchlistScoreMin(env);
    const seenHashes = new Set();
    const hashes = [];
    let trackResults;

    if (accumulatorCache) {
      const windowStartMs = nowMs - scanWindowMs;
      // Load accumulators sequentially so hashes present in multiple
      // accumulators (e.g. full:en and finance:en) populate the shared
      // track cache on the first pass instead of fetching base fields twice.
      const windows = [];
      for (const accKey of accumulators) {
        const fields = typeof fieldsForAccumulator === 'function'
          ? fieldsForAccumulator(accKey)
          : ['title', 'currentScore', 'description', 'link'];
        const win = await accumulatorCache.getAccumulatorWindow(
          accKey,
          windowStartMs,
          fields,
          { skipOnRangeFailure: true },
        );
        if (win === null) {
          logger.warn?.('[digest] watchlist scan: story-track read failed - skipping this tick');
          return { hashes: 0, candidates: 0, events: 0, enqueued: 0, scoreMin, skipped: 'track_read_failed' };
        }
        if (win.rangeReadFailed) {
          logger.warn?.(`[digest] watchlist scan: accumulator range read failed for ${accKey} - skipping accumulator`);
          continue;
        }
        windows.push(win);
      }
      const hashIndexByHash = new Map();
      trackResults = [];
      for (const win of windows) {
        for (let i = 0; i < win.hashes.length; i++) {
          const h = win.hashes[i];
          if (typeof h !== 'string' || h.length === 0) continue;
          const existingIdx = hashIndexByHash.get(h);
          if (existingIdx === undefined) {
            hashIndexByHash.set(h, hashes.length);
            hashes.push(h);
            trackResults.push(win.trackResults[i]);
          } else if (
            (!Array.isArray(trackResults[existingIdx]?.result) || trackResults[existingIdx].result.length === 0)
            && Array.isArray(win.trackResults[i]?.result)
            && win.trackResults[i].result.length > 0
          ) {
            trackResults[existingIdx] = win.trackResults[i];
          }
        }
      }
      if (hashes.length === 0) return { hashes: 0, candidates: 0, events: 0, enqueued: 0, scoreMin };
    } else {
      const windowStart = String(nowMs - scanWindowMs);
      const memberLists = await Promise.all(
        accumulators.map((accKey) =>
          upstashRest('ZRANGEBYSCORE', accKey, windowStart, String(nowMs)),
        ),
      );
      for (const members of memberLists) {
        if (!Array.isArray(members)) continue;
        for (const h of members) {
          if (typeof h === 'string' && h.length > 0 && !seenHashes.has(h)) {
            seenHashes.add(h);
            hashes.push(h);
          }
        }
      }
      if (hashes.length === 0) return { hashes: 0, candidates: 0, events: 0, enqueued: 0, scoreMin };

      trackResults = await readStoryTracksChunked(hashes, upstashPipeline, {
        fields: ['title', 'currentScore', 'description', 'link'],
      });
      if (trackResults === null) {
        logger.warn?.('[digest] watchlist scan: story-track read failed - skipping this tick');
        return { hashes: hashes.length, candidates: 0, events: 0, enqueued: 0, scoreMin, skipped: 'track_read_failed' };
      }
    }

    const candidates = [];
    for (let i = 0; i < hashes.length; i++) {
      const raw = trackResults[i]?.result;
      if (!Array.isArray(raw) || raw.length === 0) continue;
      const track = flatArrayToObject(raw);
      if (!track.title) continue;
      const currentScore = parseInt(track.currentScore ?? '0', 10);
      if (!Number.isFinite(currentScore) || currentScore < scoreMin) continue;
      // #8398: the candidate's source MUST be known before the event is
      // built (the builder gates the link against the source's publisher
      // family). story:track rows do not carry the feed label, so resolve
      // it here from story:sources:v1 — the same SMEMBERS read the old code
      // did after building events. A story with no resolvable source keeps
      // source '' and the builder blanks the link (fail-closed).
      candidates.push({
        hash: hashes[i],
        title: track.title,
        description: typeof track.description === 'string' ? track.description : '',
        link: track.link ?? '',
        source: '',
        currentScore,
      });
    }
    if (candidates.length === 0) return { hashes: hashes.length, candidates: 0, events: 0, enqueued: 0, scoreMin };

    try {
      if (accumulatorCache) {
        const sourcesByHash = await accumulatorCache.getSourcesForHashes(
          candidates.map(({ hash }) => hash),
        );
        for (const candidate of candidates) {
          const members = sourcesByHash.get(candidate.hash) ?? [];
          if (members.length === 0) continue;
          candidate.source =
            members.find((m) => gateRelayStoryLink(candidate.link, m) !== '') ?? members[0];
        }
      } else {
        const srcResults = await upstashPipeline(
          candidates.map(({ hash }) => ['SMEMBERS', `story:sources:v1:${hash}`]),
        );
        for (let i = 0; i < candidates.length; i++) {
          const arr = srcResults[i]?.result;
          if (!Array.isArray(arr)) continue;
          const members = arr.filter((m) => typeof m === 'string' && m.length > 0);
          if (members.length === 0) continue;
          // #8398 review: story:sources:v1 is a SET over every feed label that
          // mentioned the story — a merged cluster carries several publishers,
          // and SMEMBERS order is undefined. Prefer the member that authorizes
          // the persisted link so a corroborated story keeps its link; fall
          // back to the first member for payload.source.
          candidates[i].source =
            members.find((m) => gateRelayStoryLink(candidates[i].link, m) !== '') ?? members[0];
        }
      }
    } catch { /* best-effort — unresolved sources fail closed at the builder */ }

    const eventEntries = [];
    for (const candidate of candidates) {
      for (const event of buildWatchlistStoryEvents([candidate], tickerDictionary, scoreMin)) {
        eventEntries.push({ event });
      }
    }

    const events = eventEntries.map(({ event }) => event);
    const publish = publishNotificationEvent ??
      ((event) => publishWatchlistNotificationEvent(event, { upstashRest, logger }));
    let enqueued = 0;
    for (const ev of events) {
      if (await publish(ev)) enqueued++;
    }
    logger.log?.(
      `[digest] watchlist scan: hashes=${hashes.length} candidates=${candidates.length} ` +
        `events=${events.length} enqueued=${enqueued} score_min=${scoreMin} ` +
        `event_type=${WATCHLIST_STORY_EVENT_TYPE}`,
    );
    return { hashes: hashes.length, candidates: candidates.length, events: events.length, enqueued, scoreMin };
  } catch (err) {
    logger.warn?.(`[digest] watchlist scan failed (non-fatal): ${err?.message ?? err}`);
    return { hashes: 0, candidates: 0, events: 0, enqueued: 0, error: err?.message ?? String(err) };
  }
}

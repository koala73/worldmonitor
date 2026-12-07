/**
 * Per-run in-memory cache for `digest:accumulator:v1:<variant>:<lang>` ZSETs,
 * `story:track:v1:<hash>` hashes, and `story:sources:v1:<hash>` sets.
 *
 * Why this exists:
 *   Previously each user's per-rule `lastSentAt` millisecond timestamp missed
 *   `createDigestMemo` and re-ran `ZRANGEBYSCORE` + 17K-21K `HMGET` commands
 *   (~7-10 MB) + `SMEMBERS` per user, plus again for the watchlist scan, the
 *   send loop, and the Pass 2 default-brief loop.
 *
 *   Loading each accumulator once per 30-min cron tick with `WITHSCORES` and
 *   widening the loaded range incrementally if a later rule asks for an older
 *   window ensures every `story:track:v1:<hash>` and `story:sources:v1:<hash>`
 *   is fetched from Upstash at most once per tick across all passes while
 *   preserving exact per-rule window filtering and bail-on-failure semantics.
 */

export const BASE_STORY_TRACK_FIELDS = Object.freeze([
  'title',
  'severity',
  'publishedAt',
  'isOpinion',
  'isFeelGood',
  'isEphemeralLiveCoverage',
  'link',
  'description',
  'mentionCount',
  'firstSeen',
  'lastSeen',
  'currentScore',
  'category',
  'entityCorroborationCount',
]);

/**
 * Parse a Redis `ZRANGEBYSCORE ... WITHSCORES` flat reply `[member, score, ...]`.
 * @param {unknown} raw
 * @returns {Array<{ hash: string, scoreMs: number }> | null}
 */
export function parseZRangeWithScores(raw) {
  if (!Array.isArray(raw)) return null;
  const entries = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const hash = raw[i];
    const scoreMs = Number(raw[i + 1]);
    if (typeof hash === 'string' && hash.length > 0 && Number.isFinite(scoreMs)) {
      entries.push({ hash, scoreMs });
    }
  }
  return entries;
}

function mergeFlatTrack(target, flat) {
  if (!Array.isArray(flat)) return;
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const field = flat[i];
    const value = flat[i + 1];
    if (typeof field === 'string' && typeof value === 'string') {
      target[field] = value;
    }
  }
}

/**
 * Create a per-cron-tick cache over digest accumulators, story tracks, and
 * story source sets.
 *
 * @param {{
 *   upstashRest: (...args: string[]) => Promise<unknown>,
 *   upstashPipeline: (commands: Array<string[]>) => Promise<Array<{ result?: unknown, error?: string }>>,
 *   readStoryTracksChunked: (hashes: string[], pipelineFn: Function, opts: { fields: string[] }) => Promise<Array<{ result?: unknown, error?: string }> | null>,
 * }} deps
 */
export function createDigestAccumulatorCache({
  upstashRest,
  upstashPipeline,
  readStoryTracksChunked,
}) {
  if (typeof upstashRest !== 'function') throw new Error('upstashRest dependency is required');
  if (typeof upstashPipeline !== 'function') throw new Error('upstashPipeline dependency is required');
  if (typeof readStoryTracksChunked !== 'function') throw new Error('readStoryTracksChunked dependency is required');

  /** @type {Map<string, { loadedFromMs: number, loadedToMs: number, entries: Map<string, number> }>} */
  const accByKey = new Map();
  /** @type {Map<string, Record<string, string>>} */
  const trackByHash = new Map();
  /** @type {Map<string, Set<string>>} */
  const loadedFieldsByHash = new Map();
  /** @type {Map<string, string[]>} */
  const sourcesByHash = new Map();

  async function ensureAccumulatorRange(accKey, windowStartMs, windowEndMs) {
    let acc = accByKey.get(accKey);
    if (!acc) {
      const raw = await upstashRest(
        'ZRANGEBYSCORE', accKey, String(windowStartMs), String(windowEndMs), 'WITHSCORES',
      );
      const parsed = parseZRangeWithScores(raw);
      if (parsed === null) return null;
      const entries = new Map();
      for (const { hash, scoreMs } of parsed) {
        entries.set(hash, scoreMs);
      }
      acc = { loadedFromMs: windowStartMs, loadedToMs: windowEndMs, entries };
      accByKey.set(accKey, acc);
      return acc;
    }

    if (windowStartMs < acc.loadedFromMs) {
      const raw = await upstashRest(
        'ZRANGEBYSCORE', accKey, String(windowStartMs), String(acc.loadedFromMs), 'WITHSCORES',
      );
      const parsed = parseZRangeWithScores(raw);
      if (parsed === null) return null;
      for (const { hash, scoreMs } of parsed) {
        acc.entries.set(hash, scoreMs);
      }
      acc.loadedFromMs = windowStartMs;
    }

    if (windowEndMs > acc.loadedToMs) {
      const raw = await upstashRest(
        'ZRANGEBYSCORE', accKey, String(acc.loadedToMs), String(windowEndMs), 'WITHSCORES',
      );
      const parsed = parseZRangeWithScores(raw);
      if (parsed === null) return null;
      for (const { hash, scoreMs } of parsed) {
        acc.entries.set(hash, scoreMs);
      }
      acc.loadedToMs = windowEndMs;
    }

    return acc;
  }

  /**
   * Read matching hashes and their `story:track:v1:<hash>` fields for one
   * accumulator window. Returns `null` on track-chunk failure (bail-on-failure
   * contract) so callers skip the tick instead of shipping a partial digest.
   * When `skipOnRangeFailure` is true, a failed `ZRANGEBYSCORE` returns
   * `{ hashes: [], trackResults: [], incomplete: true, rangeReadFailed: true }`
   * without caching an empty range so multi-accumulator callers (e.g.
   * Watchlist scan) can skip only the failed accumulator while still bailing
   * on track-chunk failures.
   *
   * @param {string} accKey
   * @param {number} windowStartMs
   * @param {number} windowEndMs
   * @param {readonly string[]} fields
   * @param {{ skipOnRangeFailure?: boolean }} [options]
   * @returns {Promise<{ hashes: string[], trackResults: Array<{ result: string[] }>, incomplete?: boolean, rangeReadFailed?: boolean } | null>}
   */
  async function getAccumulatorWindow(
    accKey,
    windowStartMs,
    windowEndMs,
    fields,
    { skipOnRangeFailure = false } = {},
  ) {
    if (!Array.isArray(fields) || fields.length === 0) {
      throw new Error('Story-track fields are required');
    }
    const acc = await ensureAccumulatorRange(accKey, windowStartMs, windowEndMs);
    if (!acc) {
      return skipOnRangeFailure
        ? { hashes: [], trackResults: [], incomplete: true, rangeReadFailed: true }
        : null;
    }

    const matching = [];
    for (const [hash, scoreMs] of acc.entries) {
      if (scoreMs >= windowStartMs && scoreMs <= windowEndMs) {
        matching.push({ hash, scoreMs });
      }
    }
    matching.sort((a, b) => a.scoreMs - b.scoreMs);
    const hashes = matching.map((entry) => entry.hash);
    if (hashes.length === 0) return { hashes: [], trackResults: [] };

    // Group missing hashes by their exact missing field set so hashes that
    // already have base fields from another accumulator only fetch the new
    // field(s) (e.g. a variant corroboration field) instead of re-reading all
    // 14 base fields alongside newly discovered hashes.
    /** @type {Map<string, { fields: string[], hashes: string[] }>} */
    const missingGroups = new Map();
    for (const hash of hashes) {
      const loaded = loadedFieldsByHash.get(hash);
      const hashMissingFields = [];
      for (const field of fields) {
        if (!loaded || !loaded.has(field)) {
          hashMissingFields.push(field);
        }
      }
      if (hashMissingFields.length === 0) continue;
      const groupKey = hashMissingFields.join('\0');
      let group = missingGroups.get(groupKey);
      if (!group) {
        group = { fields: hashMissingFields, hashes: [] };
        missingGroups.set(groupKey, group);
      }
      group.hashes.push(hash);
    }

    let hasRowError = false;
    for (const { fields: fieldsToFetch, hashes: groupHashes } of missingGroups.values()) {
      const rawResults = await readStoryTracksChunked(groupHashes, upstashPipeline, {
        fields: fieldsToFetch,
      });
      if (rawResults === null) return null;

      for (let i = 0; i < groupHashes.length; i++) {
        const row = rawResults[i];
        if (!row || row.error) {
          hasRowError = true;
          continue;
        }
        const hash = groupHashes[i];
        let track = trackByHash.get(hash);
        if (!track) {
          track = Object.create(null);
          trackByHash.set(hash, track);
        }
        mergeFlatTrack(track, row.result);
        let loaded = loadedFieldsByHash.get(hash);
        if (!loaded) {
          loaded = new Set();
          loadedFieldsByHash.set(hash, loaded);
        }
        for (const field of fieldsToFetch) loaded.add(field);
      }
    }

    const trackResults = hashes.map((hash) => {
      const track = trackByHash.get(hash);
      if (!track) return { result: [] };
      const flat = [];
      for (const field of fields) {
        const value = track[field];
        if (typeof value === 'string') {
          flat.push(field, value);
        }
      }
      return { result: flat };
    });

    return { hashes, trackResults, incomplete: hasRowError };
  }

  /**
   * Read `story:sources:v1:<hash>` for each requested hash, fetching only hashes
   * not yet seen this tick. Throws on pipeline failure so callers keep their
   * existing best-effort fallback without caching empty lists on error.
   *
   * Per-row SMEMBERS failures are omitted from both `sourcesByHash` and the
   * returned Map (rather than mapped to `[]`) so callers can distinguish a
   * confirmed empty source set (`out.has(hash) === true`, `[]`) from an
   * unconfirmed per-row failure (`out.has(hash) === false`) and avoid caching
   * degraded pools.
   *
   * @param {readonly string[]} hashes
   * @returns {Promise<Map<string, string[]>>}
   */
  async function getSourcesForHashes(hashes) {
    const unique = [];
    const seen = new Set();
    for (const hash of hashes) {
      if (typeof hash === 'string' && hash.length > 0 && !seen.has(hash)) {
        seen.add(hash);
        unique.push(hash);
      }
    }

    const missing = unique.filter((hash) => !sourcesByHash.has(hash));
    if (missing.length > 0) {
      const results = await upstashPipeline(
        missing.map((hash) => ['SMEMBERS', `story:sources:v1:${hash}`]),
      );
      if (!Array.isArray(results) || results.length !== missing.length) {
        throw new Error(`Invalid story:sources SMEMBERS pipeline response (${Array.isArray(results) ? results.length : 'non-array'}/${missing.length})`);
      }
      for (let i = 0; i < missing.length; i++) {
        const entry = results[i];
        if (!entry || entry.error || !Array.isArray(entry.result)) continue;
        const members = entry.result.filter((m) => typeof m === 'string' && m.length > 0);
        sourcesByHash.set(missing[i], members);
      }
    }

    const out = new Map();
    for (const hash of unique) {
      if (sourcesByHash.has(hash)) {
        out.set(hash, sourcesByHash.get(hash));
      }
    }
    return out;
  }

  return {
    getAccumulatorWindow,
    getSourcesForHashes,
  };
}

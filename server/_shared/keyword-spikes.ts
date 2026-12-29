/**
 * Keyword spikes over the story accumulator: which terms appear in far more
 * headlines in the last few hours than in the two days before.
 *
 * The MCP tool `get_keyword_spikes` and WM Analyst's data router both call
 * this, so they share one computation and one 10-minute cache row. A cold
 * call reads up to 1,600 story rows and 800 source sets through pipelines.
 */
import { readJsonFromUpstash, redisPipeline, setCachedData } from '../../api/_upstash-json.js';
import { DEFAULT_SPIKE_MULTIPLIER, computeKeywordSpikesFromStories } from '../../shared/keyword-spike-core.js';

const KEYWORD_SPIKE_BASELINE_MS = 48 * 60 * 60 * 1000; // digest:accumulator retention
const KEYWORD_SPIKE_CACHE_TTL_S = 600;
const KEYWORD_SPIKE_MAX_STORIES = 800;
const KEYWORD_SPIKE_MAX_STORED = 25;
const DIGEST_ACCUMULATOR_KEY_MCP = 'digest:accumulator:v1:full:en';

export interface KeywordSpikesRequest {
  /** 1 to 12. */
  windowHours: number;
  /** A term needs this many stories in the window. 2 to 20. */
  minCount: number;
  /** Spikes returned, largest first. 1 to 25. */
  limit: number;
}

export interface KeywordSpikesResult {
  spikes: unknown[];
  window_hours: number;
  baseline_hours: number;
  story_count: number;
  sample_truncated: boolean;
  generatedAt: string;
  /** Set when the result is empty or partial for a reason other than "nothing is spiking". */
  note?: string;
}

export async function loadKeywordSpikes({ windowHours, minCount, limit }: KeywordSpikesRequest): Promise<KeywordSpikesResult> {
  // v3 invalidates v2 title-only sampleHeadlines (no source/link/sourceNames).
  const cacheKey = `intelligence:keyword-spikes:mcp:v3:${windowHours}h:${minCount}`;
  // App-owned cache key (#7674): this tool is its own writer, so read and
  // write it through the deployment-prefixed default. A preview deploy
  // computes and caches into its own namespace instead of leaking into
  // production rows.
  // A cache-read failure must degrade to live computation, not surface as a
  // tool error: readJsonFromUpstash throws on network failure (unlike
  // redisPipeline, which returns null).
  let cached: { spikes?: unknown[] } | null = null;
  try {
    cached = await readJsonFromUpstash(cacheKey) as { spikes?: unknown[] } | null;
  } catch {
    cached = null;
  }
  if (cached && Array.isArray(cached.spikes)) {
    return { ...(cached as unknown as KeywordSpikesResult), spikes: cached.spikes.slice(0, limit) };
  }

  const nowMs = Date.now();
  const windowMs = windowHours * 60 * 60 * 1000;
  const windowStart = nowMs - windowMs;
  const emptyResult = {
    spikes: [] as unknown[],
    window_hours: windowHours,
    baseline_hours: 0,
    story_count: 0,
    sample_truncated: false,
    generatedAt: new Date(nowMs).toISOString(),
  };

  // Read recent and pre-window cohorts independently. A single newest-first
  // cap can be consumed entirely by a busy recent window, which proves
  // nothing about whether older baseline rows exist.
  // App-owned state (#7674): the digest route writes the accumulator and
  // the story rows through the prefix-aware server helpers, so the MCP
  // reader must request the same deployment-namespaced keys (runRedisPipeline
  // (…, false) in server/worldmonitor/news/v1/list-feed-digest.ts). The
  // unprefixed reads here made every preview deployment consume — and the
  // spike cache write below leak into — the production namespace.
  const zres = await redisPipeline([
    [
      'ZRANGE', DIGEST_ACCUMULATOR_KEY_MCP,
      String(nowMs), String(windowStart),
      'BYSCORE', 'REV', 'WITHSCORES', 'LIMIT', '0', String(KEYWORD_SPIKE_MAX_STORIES),
    ],
    [
      'ZRANGE', DIGEST_ACCUMULATOR_KEY_MCP,
      String(windowStart - 1), String(nowMs - KEYWORD_SPIKE_BASELINE_MS),
      'BYSCORE', 'REV', 'WITHSCORES', 'LIMIT', '0', String(KEYWORD_SPIKE_MAX_STORIES),
    ],
  ]) as Array<{ result?: unknown; error?: unknown }> | null;
  const recentFlat = zres?.[0]?.result;
  const baselineFlat = zres?.[1]?.result;
  if (!Array.isArray(recentFlat) || !Array.isArray(baselineFlat)) {
    return { ...emptyResult, note: 'story accumulator unavailable or empty' };
  }

  if (recentFlat.length === 0 && baselineFlat.length === 0) {
    return { ...emptyResult, note: 'story accumulator unavailable or empty' };
  }

  const parseEntries = (flat: unknown[]): {
    entries: Array<{ hash: string; lastSeenMs: number }>;
    malformed: boolean;
  } => {
    const entries: Array<{ hash: string; lastSeenMs: number }> = [];
    let malformed = flat.length % 2 !== 0;
    for (let i = 0; i + 1 < flat.length; i += 2) {
      const rawHash = flat[i];
      const hash = typeof rawHash === 'string' ? rawHash : '';
      const lastSeenMs = Number(flat[i + 1]);
      if (hash && Number.isFinite(lastSeenMs)) entries.push({ hash, lastSeenMs });
      else malformed = true;
    }
    return { entries, malformed };
  };
  const recentParsed = parseEntries(recentFlat);
  const baselineParsed = parseEntries(baselineFlat);
  if (recentParsed.malformed || baselineParsed.malformed) {
    return { ...emptyResult, note: 'story accumulator returned an unreadable payload' };
  }

  const recentEntries = recentParsed.entries;
  const baselineEntries = baselineParsed.entries;
  const sampleTruncated = recentEntries.length >= KEYWORD_SPIKE_MAX_STORIES
    || baselineEntries.length >= KEYWORD_SPIKE_MAX_STORIES;
  if (baselineEntries.length === 0) {
    return {
      ...emptyResult,
      story_count: recentEntries.length,
      sample_truncated: sampleTruncated,
      note: 'baseline unavailable: no pre-window stories were present; spikes were not computed or cached',
    };
  }

  const oldestBaselineMs = baselineEntries[baselineEntries.length - 1]!.lastSeenMs;
  const baselineDurationMs = Math.min(
    KEYWORD_SPIKE_BASELINE_MS - windowMs,
    windowStart - oldestBaselineMs,
  );
  const entries = [...recentEntries, ...baselineEntries];

  // Any chunk failure means the corpus is incomplete: spikes computed from
  // it can be both false (missing baseline stories) and missing (dropped
  // recent stories), so the result is reported with a note and never cached.
  let degraded = false;
  const chunkInto = <T,>(items: T[], size: number): T[][] => {
    const chunks: T[][] = [];
    for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
    return chunks;
  };

  const titles = new Map<string, string>();
  const links = new Map<string, string>();
  const HMGET_CHUNK = 200;
  const hmgetChunks = chunkInto(entries, HMGET_CHUNK);
  const hmgetResults = await Promise.all(hmgetChunks.map(chunk => redisPipeline(
    chunk.map(entry => ['HMGET', `story:track:v1:${entry.hash}`, 'title', 'link']),
  ) as Promise<Array<{ result?: unknown }> | null>));
  hmgetChunks.forEach((chunk, chunkIdx) => {
    const res = hmgetResults[chunkIdx];
    if (!Array.isArray(res) || res.length !== chunk.length) degraded = true;
    chunk.forEach((entry, idx) => {
      const reply = res?.[idx];
      const fields = reply?.result;
      if (!reply || Object.prototype.hasOwnProperty.call(reply, 'error')
        || !Array.isArray(fields) || fields.length !== 2) {
        degraded = true;
        return;
      }
      const title = fields[0];
      if (typeof title !== 'string' || !title) {
        degraded = true;
        return;
      }
      titles.set(entry.hash, title);
      const link = fields[1];
      if (typeof link === 'string' && link) links.set(entry.hash, link);
    });
  });

  const recentHashes = entries
    .filter(entry => entry.lastSeenMs >= windowStart && titles.has(entry.hash))
    .map(entry => entry.hash);
  const sourcesByHash = new Map<string, string[]>();
  const SMEMBERS_CHUNK = 200;
  const smembersChunks = chunkInto(recentHashes, SMEMBERS_CHUNK);
  const smembersResults = await Promise.all(smembersChunks.map(chunk => redisPipeline(
    chunk.map(hash => ['SMEMBERS', `story:sources:v1:${hash}`]),
  ) as Promise<Array<{ result?: unknown }> | null>));
  smembersChunks.forEach((chunk, chunkIdx) => {
    const res = smembersResults[chunkIdx];
    if (!Array.isArray(res) || res.length !== chunk.length) degraded = true;
    chunk.forEach((hash, idx) => {
      const reply = res?.[idx];
      const members = reply?.result;
      if (!reply || Object.prototype.hasOwnProperty.call(reply, 'error')
        || !Array.isArray(members) || members.some(member => typeof member !== 'string')) {
        degraded = true;
        return;
      }
      sourcesByHash.set(hash, members);
    });
  });

  const stories = entries
    .filter(entry => titles.has(entry.hash))
    .map(entry => ({
      title: titles.get(entry.hash) as string,
      lastSeenMs: entry.lastSeenMs,
      sources: sourcesByHash.get(entry.hash) ?? [],
      link: links.get(entry.hash) ?? '',
    }));

  const spikes = computeKeywordSpikesFromStories(stories, {
    nowMs,
    windowMs,
    baselineDurationMs,
    minSpikeCount: minCount,
    spikeMultiplier: DEFAULT_SPIKE_MULTIPLIER,
  }).slice(0, KEYWORD_SPIKE_MAX_STORED).map(spike => ({
    term: spike.term,
    count: spike.count,
    baseline: Math.round(spike.baseline * 100) / 100,
    multiplier: Math.round(spike.multiplier * 100) / 100,
    uniqueSources: spike.uniqueSources,
    sourceNames: spike.sourceNames,
    sampleHeadlines: spike.sampleHeadlines.map((sample) => ({
      title: sample.title,
      source: sample.source,
      link: sample.link,
    })),
  }));

  const payload = {
    ...emptyResult,
    spikes,
    story_count: stories.length,
    baseline_hours: baselineDurationMs / 3_600_000,
    sample_truncated: sampleTruncated,
  };
  if (degraded) {
    return {
      ...payload,
      spikes: payload.spikes.slice(0, limit),
      note: 'partial story-store read; spikes may be incomplete and were not cached',
    };
  }
  await setCachedData(cacheKey, payload, KEYWORD_SPIKE_CACHE_TTL_S);
  return { ...payload, spikes: payload.spikes.slice(0, limit) };

}

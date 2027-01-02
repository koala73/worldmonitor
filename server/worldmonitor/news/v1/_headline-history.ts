/**
 * Headline history: every headline an edition's digest served, kept for up
 * to a week (by language, see Retention) so Cmd+K can find one after it has
 * left the dashboard, plus the last day of headlines it had no slot for (see
 * Unserved).
 *
 * The dashboard holds only the current digest (20 items per category), and
 * the alert relay titles a news alert with the served digest item's title,
 * verbatim (scripts/lib/digest-stale-gate.cjs). A headline that alerted a few
 * hours ago has usually aged out, so searching the loaded items cannot find
 * it. Not covered here: alerts the relay raises from X accounts, which are
 * not digest items, and items whose link the publisher gate blanked.
 *
 * Storage: one Redis hash per (edition, language, UTC day served).
 *   news:headline-history:v1:<edition>:<lang>:<YYYY-MM-DD>
 *   field = article URL + "\n" + hash of the normalized title,
 *   value = {t,s,l,p,a} (title, source, link, publishedAt, last served at).
 * Each digest build sends its served items in one HSET, so the write is one
 * command however many items there are, and a rebuild overwrites the same
 * fields. A headline served on three days is in three buckets; the reader
 * keeps its newest copy.
 *
 * The title is part of the field because publishers retitle articles, and an
 * alert quotes the wording served at the time. With the URL alone as the
 * field, a retitle overwrote the wording an earlier alert had used. Now each
 * wording a URL was served under is its own row, on write and on read, and a
 * search lists one row per URL: the wording that matches.
 *
 * Wordings per URL: a build writes at most 12 and a search reads the 12
 * served last. Both are hard limits. What a bucket holds for one URL is not:
 * the write is a blind HSET, so a title that changes on every build adds a
 * field per build. That is measured, not enforced (see Size); the ceiling is
 * the 1,000 fields a build may write.
 *
 * Buckets are keyed by the day the headline was SERVED, not published: an
 * alert sent two hours ago can be for an article published thirty hours ago,
 * and the window must still cover it.
 *
 * Retention is per language (headlineHistoryRetentionDays): English 7 days,
 * the 17 languages in HEADLINE_HISTORY_THREE_DAY_LANGUAGES 3 days, every
 * other code 1 day. A route's window is clamped to it, so the 7-day route
 * searches 3 days of French and 1 day of Ukrainian, and says so in
 * `windowHours`. A bucket expires when the last of its entries leaves that
 * window (buildHeadlineHistoryWrite), so no bucket outlives what a search
 * can read.
 *
 * Size, estimated from a read-only scan of the production digest
 * accumulators on 2026-11-17 (members served in the last 24 hours per
 * cell): an edition serves about 1,600 distinct headlines per day in one
 * language (tech/en 1,900). Each is stored in about 480 bytes: a 300-byte
 * value (78 title, 166 link, 12 source, plus JSON) and a 180-byte field, so
 * one large cell is about 0.8 MB per day. A cell exists for every (edition,
 * language) a digest was built for: 167 that day, serving about 123,000 per
 * day. A cell holds at most its retention plus one day of buckets:
 *   en        6 cells,  5,900 a day, 8 days   about  23 MB
 *   3-day    98 cells, 73,500 a day, 4 days   about 141 MB
 *   1-day    63 cells, 43,200 a day, 2 days   about  42 MB
 * About 205 MB at the peak, where one 9-day expiry for every cell held about
 * 530 MB. The 63 one-day cells cover 44 languages, most of which the
 * dashboard has no interface for (the digest builds a cell for any feed
 * language asked for). Retitles are inside those counts: per day, 2%
 * (tech/en) to 6% (finance/en) more rows than distinct URLs, and no URL under
 * more than 8 wordings in 48 hours. That is a floor, because the
 * accumulators merge near-identical wordings.
 * A search reads values only: a 24-hour search reads two buckets (about
 * 1 MB), a 3-day search four (about 3 MB), a 7-day English search eight
 * (about 4 MB), which is why the read is memoized per isolate, why a read
 * the memo cannot answer is charged to the caller (INDEX_READS_PER_CALLER),
 * and why the window stops at seven days.
 *
 * Unserved: a category shows 20 items, so a build fetches about ten headlines
 * for each one it serves. On 2027-01-02 two outlets reported a debris injury in
 * Abu Dhabi, both lost that cut, and a search for the city could not find it.
 * Rows past a feed's first ITEMS_PER_FEED lose out the same way, and the parser
 * keeps the fresh ones of its first 100 for this (searchOverflowItems).
 * Those rows are kept too, apart from the served ones because there are far
 * more of them: one hash per (edition, language, 6-hour slot), searched for
 * UNSERVED_HOURS on every route.
 *   news:headline-unserved:v1:<edition>:<lang>:<slot start, ISO hour>
 * A build writes only headlines published in the last UNSERVED_MAX_AGE_MS, so a
 * row leaves UNSERVED_HOURS after its last build, about 30 hours after
 * publication. Measured that day, full/en: 3,048 rows inside six hours (about
 * 1.4 MB a build, one build every 2.7 minutes) and 9,951 inside 24 hours, about
 * 3 MB for a search to read. Six-hour slots keep that read to 30 hours of rows
 * where day buckets would read up to 48.
 * The feed caches hold the same rows, but not for long and not cheaply: reading
 * them at search time took 1,898 keys and 7.4 MB compressed, and 31% of the
 * headlines served in the last 24 hours were already gone from every one.
 *
 * Revocations: an article an operator revoked (_shared/digest-revocations.ts)
 * is left out of every answer. Only the headlines are memoized. The revoked
 * set is read on every request, and a request whose check fails answers
 * `unavailable`, which the handler marks uncacheable.
 */
import { headlineTitleKey } from '../../../../src/shared/headline-title-key';
import { joinsStory } from '../../../../src/shared/same-story';
import { withoutOwnSourceSuffix } from '../../../../src/utils/headline-title';
import { publisherFamilyFor } from '../../../../shared/publisher-families.js';
import { readRevokedUrlSet } from '../../../_shared/digest-revocations';
import { hashString } from '../../../_shared/hash';
import { checkScopedRateLimit } from '../../../_shared/rate-limit';
import { isRedisConfigured, runRedisPipeline } from '../../../_shared/redis';

export const HEADLINE_HISTORY_FREE_HOURS = 24;
export const HEADLINE_HISTORY_PRO_HOURS = 7 * 24;
export const HEADLINE_SEARCH_MAX_RESULTS = 20;
export const HEADLINE_SEARCH_MIN_QUERY_CHARS = 2;

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

import { headlineHistoryRetentionDays, headlineHistoryWindowHours } from '../../../../src/shared/headline-history-window';
export * from '../../../../src/shared/headline-history-window';
/** A digest serves at most 20 items in each of about 20 categories. */
const MAX_ITEMS_PER_WRITE = 1000;
/** How long an unserved headline can be found, on every route. */
const UNSERVED_HOURS = 24;
const UNSERVED_SLOT_MS = 6 * HOUR_MS;
/** A build records unserved headlines no older than this; the alert pool keeps its rows as long. */
export const UNSERVED_MAX_AGE_MS = 6 * HOUR_MS;
/** Newest first, so the rows left out are ones earlier builds already wrote. */
export const MAX_UNSERVED_PER_WRITE = 4000;
/** Matches a search compares for same-story copies after ranking; the rest stay unlisted past 20 rows anyway. */
const MAX_STORY_SCAN = 400;
const MAX_OTHER_SOURCES = 10;
/** Search rank of a title that is the query; a title holding it as a phrase is 1, one holding its words 0. */
const WHOLE_TITLE = 2;
/**
 * Wordings of one URL a build writes, and wordings of one URL a search reads.
 * The most one URL was served under in 48 hours of full/en and finance/en was
 * 8 (market live pages, production 2026-11-17).
 */
const MAX_TITLES_PER_LINK = 12;
const MAX_TITLE_CHARS = 500;
export const MAX_SOURCE_CHARS = 200;
const MAX_LINK_CHARS = 2048;
const INDEX_TTL_MS = 60_000;
const MAX_INDEXES = 6;
/**
 * Index reads one caller may cause in ten minutes. The memo bounds reads only
 * while callers ask for the cells it holds, and the cell is the caller's
 * choice: rotating seven (edition, language) pairs missed the memo on every
 * request, so each request read a whole index. A miss is therefore charged to
 * the caller before Redis is read, and a caller with nothing left is answered
 * from the copy the isolate still holds, or told the search did not run.
 *
 * The budget is per caller, not per isolate: an isolate-wide budget would let
 * one caller spend it and leave search unavailable for everyone else there.
 *
 * Why 12. The dashboard asks once per typing pause and keeps an answer for two
 * minutes, so a query is one to four requests, and a user stays on one edition
 * and language. Such a caller misses once a minute on a warm isolate (the memo
 * expiring): 10 in ten minutes. If instead every request lands on an isolate
 * with no copy, 12 is three four-request queries in ten minutes, and after
 * that the loaded headlines are still searched; only the history rows wait.
 *
 * What it caps. One caller reads at most 72 indexes an hour. With unserved
 * headlines included (~3 MB for full/en), a 24-hour read of a large cell is
 * about 4 MB (about 290 MB an hour, where the route limit alone at 60 req/min
 * would allow over 14 GB). The Pro route reads at most about 7 MB (English,
 * 7 days served + 24 hours unserved; a 3-day language about 6 MB), so at most
 * about 500 MB an hour, and that route needs a Pro account.
 * Served cell sizes, estimated on production 2026-11-17 from the digest
 * accumulators at 300 bytes a value: 37 cells read 0.5 MB or more for 24 hours,
 * and 34 of them are not English (full/pt, tech/zh and full/zh are as large as
 * full/en), so the language is no discount.
 */
const INDEX_READ_SCOPE = 'headline-history-index-read:caller';
const INDEX_READS_PER_CALLER = 12;
const INDEX_READ_WINDOW = '10 m';
/**
 * How old a held copy may be and still answer a caller with no budget left.
 * The search applies the window and the revocations on every request, so an
 * older copy is short only of the headlines served since it was read.
 */
const STALE_INDEX_MAX_MS = 10 * 60_000;

type RedisCommand = Array<string | number>;

/** What the digest build hands over for each item it served. */
export interface ServedHeadline {
  title: string;
  source: string;
  /** Already passed the publisher-link gate; an empty link is not indexed. */
  link: string;
  publishedAt: number;
}

export interface HeadlineHistoryEntry {
  title: string;
  source: string;
  link: string;
  publishedAt: number;
  lastServedAt: number;
}

export interface HeadlineOutlet {
  source: string;
  title: string;
  link: string;
  publishedAt: number;
}

/** One row of a search answer: a story, under the headline that ranked first. */
export interface HeadlineSearchRow extends HeadlineHistoryEntry {
  /** Other publishers whose copy of the story also matched, in rank order. One newsroom's desks are one publisher. */
  otherSources: string[];
  /** Metadata for each outlet in otherSources so clients can revalidate membership when merging with loaded rows. */
  otherHeadlines: HeadlineOutlet[];
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function headlineHistoryBucketKey(variant: string, lang: string, atMs: number): string {
  return `news:headline-history:v1:${variant}:${lang}:${utcDay(atMs)}`;
}

function unservedSlotKey(variant: string, lang: string, atMs: number): string {
  const slotStart = Math.floor(atMs / UNSERVED_SLOT_MS) * UNSERVED_SLOT_MS;
  return `news:headline-unserved:v1:${variant}:${lang}:${new Date(slotStart).toISOString().slice(0, 13)}`;
}

/**
 * The hash field for one wording of one article: the URL, then a hash of the
 * normalized title. The title is part of the field so that a retitled article
 * adds a field instead of overwriting the wording served before.
 *
 * hashString is not collision-resistant, and need not be here. The URL is in
 * the field verbatim, so a collision can only be between two wordings of the
 * same URL, where the later one overwrites the earlier: what a URL-only field
 * did for every retitle. Nothing reads the field name; the reader takes the
 * URL and title from the value.
 */
function headlineHistoryField(link: string, titleKey: string): string {
  return `${link}\n${hashString(titleKey)}`;
}

/**
 * The Redis commands that record one digest build's served items: one HSET of
 * every indexable item into today's bucket, then the bucket's expiry.
 *
 * The expiry is the start of the served day plus the language's retention
 * plus one day. The bucket for day D holds entries served from D 00:00 up to
 * D+1 00:00, and a search over R days needs an entry until R days after it
 * was served, so the last entry (served just before D+1) is needed until
 * D+1+R. At that instant the search's cutoff is D+1 and readIndex no longer
 * lists bucket D, so no read finds it missing: the extra day is the partial
 * served day and nothing more. English buckets live 8 days from the day's
 * start, 3-day languages 4, the rest 2.
 */
export function buildHeadlineHistoryWrite(
  items: readonly ServedHeadline[],
  variant: string,
  lang: string,
  nowMs: number,
): RedisCommand[] {
  const fields = headlineFields(items, nowMs, MAX_ITEMS_PER_WRITE);
  if (fields.size === 0) return [];
  const key = headlineHistoryBucketKey(variant, lang, nowMs);
  const dayStartMs = Math.floor(nowMs / DAY_MS) * DAY_MS;
  return [
    ['HSET', key, ...[...fields].flat()],
    ['EXPIREAT', key, Math.floor((dayStartMs + (headlineHistoryRetentionDays(lang) + 1) * DAY_MS) / 1000)],
  ];
}

/** The indexable items as hash fields, in order, up to `limit`. */
function headlineFields(items: readonly ServedHeadline[], nowMs: number, limit: number): Map<string, string> {
  const fields = new Map<string, string>();
  const titlesPerLink = new Map<string, number>();
  for (const item of items) {
    if (fields.size >= limit) break;
    const title = typeof item.title === 'string' ? item.title.replace(/\s+/g, ' ').trim() : '';
    const link = typeof item.link === 'string' ? item.link : '';
    const source = typeof item.source === 'string' ? item.source.replace(/\s+/g, ' ').trim() : '';
    if (!title || title.length > MAX_TITLE_CHARS || !source || source.length > MAX_SOURCE_CHARS) continue;
    if (!/^https?:\/\//i.test(link) || link.length > MAX_LINK_CHARS) continue;
    // A title with no letter or digit has nothing to match a query against.
    const titleKey = headlineTitleKey(title);
    if (!titleKey) continue;
    const field = headlineHistoryField(link, titleKey);
    if (fields.has(field)) continue;
    const titles = titlesPerLink.get(link) ?? 0;
    if (titles >= MAX_TITLES_PER_LINK) continue;
    titlesPerLink.set(link, titles + 1);
    fields.set(field, JSON.stringify({
      t: title,
      s: source,
      l: link,
      p: Number.isFinite(item.publishedAt) ? item.publishedAt : 0,
      a: nowMs,
    }));
  }
  return fields;
}

/**
 * Record the headlines one digest build fetched and did not serve. Returns
 * whether Redis confirmed the write. A slot expires when its last possible row
 * leaves the search window.
 */
export async function writeUnservedHeadlines(
  items: readonly ServedHeadline[],
  variant: string,
  lang: string,
  nowMs: number,
): Promise<boolean> {
  const fresh = items
    .filter((item) => item.publishedAt >= nowMs - UNSERVED_MAX_AGE_MS)
    .sort((a, b) => b.publishedAt - a.publishedAt);
  const fields = headlineFields(fresh, nowMs, MAX_UNSERVED_PER_WRITE);
  if (fields.size === 0) return true;
  if (fresh.length > MAX_UNSERVED_PER_WRITE) {
    console.warn(`[digest] unserved headlines left out ${fresh.length - MAX_UNSERVED_PER_WRITE} oldest of ${fresh.length} for ${variant}:${lang}`);
  }
  if (process.env.LOCAL_API_MODE === 'tauri-sidecar' || !isRedisConfigured()) return true;
  const key = unservedSlotKey(variant, lang, nowMs);
  const slotEnd = (Math.floor(nowMs / UNSERVED_SLOT_MS) + 1) * UNSERVED_SLOT_MS;
  const results = await runRedisPipeline([
    ['HSET', key, ...[...fields].flat()],
    ['EXPIREAT', key, Math.floor((slotEnd + UNSERVED_HOURS * HOUR_MS) / 1000)],
  ], false);
  return results.length === 2 && results.every((result) => !result?.error);
}

/**
 * Record one digest build's served items. Returns whether Redis confirmed the
 * write. Keys carry the deployment prefix, so a preview build never writes
 * the production index. A deployment with no Redis (local dev, the desktop
 * sidecar) has no index to fall behind, so there the answer is true.
 */
export async function writeHeadlineHistory(
  items: readonly ServedHeadline[],
  variant: string,
  lang: string,
  nowMs: number,
  timeoutMs?: number,
): Promise<boolean> {
  const commands = buildHeadlineHistoryWrite(items, variant, lang, nowMs);
  if (commands.length === 0) return true;
  if (process.env.LOCAL_API_MODE === 'tauri-sidecar' || !isRedisConfigured()) return true;
  const results = await runRedisPipeline(commands, false, timeoutMs);
  return results.length === commands.length && results.every((result) => !result?.error);
}

interface PoolEntry extends HeadlineHistoryEntry {
  /** headlineTitleKey(title): what the query is matched against. */
  key: string;
  /** When it leaves the window. Unserved rows leave first (UNSERVED_HOURS). */
  until: number;
  /** Whether this wording was served by a digest (gets its own per-URL wording allowance). */
  served: boolean;
}

/**
 * What the window's buckets hold, before operator revocations are applied.
 * This is the part that is memoized; revocations are read on every request.
 */
interface HeadlineIndex {
  readable: boolean;
  /** One entry per wording of an article URL, last served first. */
  entries: PoolEntry[];
}

function parseEntry(raw: unknown, windowMs: number, served: boolean): PoolEntry | null {
  if (typeof raw !== 'string') return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const { t, s, l, p, a } = value as Record<string, unknown>;
  if (typeof t !== 'string' || typeof s !== 'string' || typeof l !== 'string') return null;
  if (typeof a !== 'number' || !Number.isFinite(a)) return null;
  if (!t || !/^https?:\/\//i.test(l)) return null;
  const key = headlineTitleKey(t);
  if (!key) return null;
  return {
    title: t,
    source: s,
    link: l,
    publishedAt: typeof p === 'number' && Number.isFinite(p) ? p : 0,
    lastServedAt: a,
    key,
    until: a + windowMs,
    served,
  };
}

const UNREADABLE: HeadlineIndex = { readable: false, entries: [] };

async function readIndex(variant: string, lang: string, windowHours: number, nowMs: number): Promise<HeadlineIndex> {
  const cutoff = nowMs - windowHours * HOUR_MS;
  const servedKeyList: string[] = [];
  for (let day = Math.floor(cutoff / DAY_MS); day <= Math.floor(nowMs / DAY_MS); day += 1) {
    servedKeyList.push(headlineHistoryBucketKey(variant, lang, day * DAY_MS));
  }
  const unservedMs = Math.min(windowHours, UNSERVED_HOURS) * HOUR_MS;
  const unservedKeyList: string[] = [];
  // Non-English editions also fetch and serve English feeds (isServerFeedReachableForLanguage),
  // while unserved writes stay language-scoped to avoid 62x write amplification.
  // Reading the edition's English unserved slots alongside the locale's own keeps
  // non-English Cmd+K users from missing ~95% of unserved headlines at zero write cost.
  const unservedLangs = lang === 'en' ? ['en'] : [lang, 'en'];
  for (const unservedLang of unservedLangs) {
    for (let slot = Math.floor((nowMs - unservedMs) / UNSERVED_SLOT_MS); slot <= Math.floor(nowMs / UNSERVED_SLOT_MS); slot += 1) {
      unservedKeyList.push(unservedSlotKey(variant, unservedLang, slot * UNSERVED_SLOT_MS));
    }
  }
  // Keep served and unserved reads in separate pipelines: a slow or failed
  // unserved-slot read degrades to served history instead of failing search closed.
  const [servedResults, unservedResults] = await Promise.all([
    runRedisPipeline(servedKeyList.map((key) => ['HVALS', key]), false),
    runRedisPipeline(unservedKeyList.map((key) => ['HVALS', key]), false),
  ]);
  // A short or errored served read is not an empty index.
  if (servedResults.length !== servedKeyList.length) return UNREADABLE;
  if (servedResults.some((result) => result?.error || !Array.isArray(result?.result))) return UNREADABLE;

  const unservedFailed = unservedResults.length !== unservedKeyList.length
    || unservedResults.some((result) => result?.error || !Array.isArray(result?.result));
  if (unservedFailed) {
    console.warn(`[headline-history] unserved slot read degraded for ${variant}:${lang}`);
  }

  // A headline served on several days is in several buckets: keep the copy
  // served last. A copy is one wording of one URL, so an article that was
  // retitled keeps a row for each wording it was served under.
  const byWording = new Map<string, PoolEntry>();
  const ingest = (results: typeof servedResults, windowMs: number, served: boolean) => {
    for (const result of results) {
      if (result?.error || !Array.isArray(result?.result)) continue;
      for (const raw of result.result as unknown[]) {
        const entry = parseEntry(raw, windowMs, served);
        if (!entry || entry.until < nowMs) continue;
        const id = `${entry.link}\n${entry.key}`;
        const seen = byWording.get(id);
        if (seen) {
          seen.until = Math.max(seen.until, entry.until);
          // Served, then fetched without a slot: keep the served timestamp so a
          // later unserved fetch of an older wording cannot displace more recently
          // served wordings from the 12-per-URL served limit.
          if (seen.served && !entry.served) continue;
          entry.until = seen.until;
        }
        if (!seen || (entry.served && !seen.served) || entry.lastServedAt > seen.lastServedAt) byWording.set(id, entry);
      }
    }
  };
  ingest(servedResults, windowHours * HOUR_MS, true);
  ingest(unservedResults, unservedMs, false);
  // Last served first, so a search that walks the entries in order meets the
  // copy to list for a title before its older copies. Bound served and unserved
  // wordings per URL separately so unserved retitles never displace served history.
  const servedTitlesPerLink = new Map<string, number>();
  const unservedTitlesPerLink = new Map<string, number>();
  const entries = [...byWording.values()]
    .sort((a, b) => b.lastServedAt - a.lastServedAt || b.publishedAt - a.publishedAt)
    .filter((entry) => {
      const counts = entry.served ? servedTitlesPerLink : unservedTitlesPerLink;
      const titles = counts.get(entry.link) ?? 0;
      if (titles >= MAX_TITLES_PER_LINK) return false;
      counts.set(entry.link, titles + 1);
      return true;
    });
  return { readable: true, entries };
}

/**
 * One read per (edition, language, window) serves every query this isolate
 * gets for a minute. Only the headlines are held: which of them an operator
 * has revoked is asked again on every request (searchHeadlineHistory).
 */
const indexes = new Map<string, { at: number; promise: Promise<HeadlineIndex> }>();

type IndexReadLimiter = typeof checkScopedRateLimit;
let indexReadLimiter: IndexReadLimiter | null = null;

/**
 * Charges under way, by caller and index. Requests from one caller that miss
 * one index together share one read, so they share one charge. An entry lives
 * only until the limiter answers.
 */
const charging = new Map<string, ReturnType<IndexReadLimiter>>();

function chargeIndexRead(id: string, caller: string): ReturnType<IndexReadLimiter> {
  const key = `${caller}\n${id}`;
  let charge = charging.get(key);
  if (!charge) {
    charge = (indexReadLimiter
      ? indexReadLimiter(INDEX_READ_SCOPE, INDEX_READS_PER_CALLER, INDEX_READ_WINDOW, caller)
      : checkScopedRateLimit(INDEX_READ_SCOPE, INDEX_READS_PER_CALLER, INDEX_READ_WINDOW, caller)
    ).finally(() => charging.delete(key));
    charging.set(key, charge);
  }
  return charge;
}

/** The held copy of an index, if it is no older than maxAgeMs. */
function heldIndex(id: string, nowMs: number, maxAgeMs: number): Promise<HeadlineIndex> | null {
  const held = indexes.get(id);
  return held && nowMs - held.at >= 0 && nowMs - held.at < maxAgeMs ? held.promise : null;
}

async function loadIndex(
  variant: string,
  lang: string,
  windowHours: number,
  caller: string,
  nowMs: number,
): Promise<HeadlineIndex> {
  const id = `${variant}:${lang}:${windowHours}`;
  const memoized = heldIndex(id, nowMs, INDEX_TTL_MS);
  if (memoized) return memoized;
  // No Redis (local dev, the desktop sidecar): no index to read or to charge for.
  if (process.env.LOCAL_API_MODE === 'tauri-sidecar' || !isRedisConfigured()) return UNREADABLE;
  // A miss: the read is charged to this caller before Redis is asked.
  const budget = await chargeIndexRead(id, caller);
  // Another caller may have started the read meanwhile: join it, not read again.
  const started = heldIndex(id, nowMs, INDEX_TTL_MS);
  if (started) return started;
  // The refusal is this caller's alone. It is not memoized and replaces
  // nothing, so the next caller with budget reads for everyone.
  //
  // A limiter that could not decide does not refuse.
  // Redis-degraded scoped limits intentionally stay availability-first here:
  // a self-hosted Redis 6 behind the REST proxy is degraded on every call (no
  // Lua, no EXPIRE NX), so refusing would switch the history off there for
  // good. The route limit still caps requests, as it did before this budget.
  if (!budget.allowed && !budget.degraded) return heldIndex(id, nowMs, STALE_INDEX_MAX_MS) ?? UNREADABLE;
  const promise = readIndex(variant, lang, windowHours, nowMs).catch(() => UNREADABLE);
  indexes.delete(id);
  indexes.set(id, { at: nowMs, promise });
  while (indexes.size > MAX_INDEXES) indexes.delete(indexes.keys().next().value as string);
  // A failed read is not reused: the next query reads again.
  void promise.then((index) => {
    if (!index.readable && indexes.get(id)?.promise === promise) indexes.delete(id);
  });
  return promise;
}

/**
 * The query as the words to match, or null when it is too short to search.
 * Every word is kept: the route promises that all of them match, and the last
 * word of a pasted headline is often the one that tells two stories apart.
 * The request validator caps the query at 120 characters, which caps the words.
 */
export function headlineQueryWords(query: string): string[] | null {
  const key = headlineTitleKey(query);
  if (key.length < HEADLINE_SEARCH_MIN_QUERY_CHARS) return null;
  return key.split(' ');
}

export interface HeadlineHistorySearch {
  headlines: HeadlineSearchRow[];
  searchedHeadlines: number;
  windowHours: number;
  /** complete | unavailable. Unavailable searched nothing. */
  state: 'complete' | 'unavailable';
  newestServedAt: number;
}

/**
 * Headlines the (edition, language) digest served in the window, or fetched in
 * the last day, whose title holds every query word. A title that is the query
 * ranks first, then one holding the words as a phrase; within a rank, newest
 * publication first. Copies of one story are one row, under the copy that
 * ranked first.
 *
 * The window is the route's, cut to the language's retention, and the answer
 * names the window it used: the 7-day route searches 72 hours of French. The
 * cut comes before the index is loaded, so only the buckets inside it are
 * read, and every route that ends up with the same window shares one index.
 */
export async function searchHeadlineHistory(
  words: readonly string[],
  variant: string,
  lang: string,
  requestedHours: number,
  /** Who is charged when the index has to be read: an account or an address. */
  caller: string,
  nowMs = Date.now(),
): Promise<HeadlineHistorySearch> {
  const windowHours = headlineHistoryWindowHours(requestedHours, lang);
  // Revocations are read for every request and never memoized: an article an
  // operator pulled a second ago must not be answered from a minute-old view,
  // and a check that failed must fail this request closed.
  const [index, revoked] = await Promise.all([
    loadIndex(variant, lang, windowHours, caller, nowMs),
    readRevokedUrlSet(),
  ]);
  if (!index.readable || !revoked.readable) {
    return { headlines: [], searchedHeadlines: 0, windowHours, state: 'unavailable', newestServedAt: 0 };
  }
  const phrase = words.join(' ');
  // A repeated word asks nothing new, so each distinct word is tested once.
  const distinctWords = [...new Set(words)];
  const matches: Array<{ entry: PoolEntry; rank: number; copies: PoolEntry[] }> = [];
  // One row per title, so a wire story syndicated under two URLs is listed
  // once; the other copies only add their outlets to it. Decided after the
  // revoked URLs are out, so revoking one copy leaves the other listed.
  const titles = new Map<string, PoolEntry[]>();
  let newestServedAt = 0;
  // The memoized index is up to a minute old and the window keeps moving, so
  // each row's own end is checked here too.
  for (const entry of index.entries) {
    if (entry.until < nowMs) continue;
    if (revoked.urls.has(entry.link)) continue;
    const known = titles.get(entry.key);
    if (known) {
      known.push(entry);
      continue;
    }
    const copies: PoolEntry[] = [];
    titles.set(entry.key, copies);
    if (entry.lastServedAt > newestServedAt) newestServedAt = entry.lastServedAt;
    if (!distinctWords.every((word) => entry.key.includes(word))) continue;
    // The title typed or pasted whole, with or without the outlet a feed appends to it.
    const whole = entry.key === phrase || headlineTitleKey(withoutOwnSourceSuffix(entry.title, entry.source)) === phrase;
    matches.push({ entry, rank: whole ? WHOLE_TITLE : Number(entry.key.includes(phrase)), copies });
  }
  matches.sort((a, b) =>
    b.rank - a.rank
    || (b.entry.publishedAt || b.entry.lastServedAt) - (a.entry.publishedAt || a.entry.lastServedAt)
    || b.entry.lastServedAt - a.entry.lastServedAt);
  // One row per article, then one per story. Where several wordings of a URL match, the first in
  // rank order is listed: the wording that holds the query as a phrase (the
  // title an alert quoted), otherwise the wording served last.
  const links = new Set<string>();
  const listed: Array<{ members: [PoolEntry, ...PoolEntry[]]; otherSources: string[]; otherHeadlines: HeadlineOutlet[]; families: Set<string> }> = [];
  for (const { entry, copies } of matches.slice(0, MAX_STORY_SCAN)) {
    if (links.has(entry.link)) continue;
    links.add(entry.link);
    // The title asked for ranks first, so no other wording can absorb it.
    // A second article of a publisher already in a row is a row of its own.
    const family = publisherFamilyFor(entry.source);
    let story = listed.find((row) => !row.families.has(family) && joinsStory(row.members, entry));
    const outlets = [...copies];
    if (story) {
      outlets.unshift(entry);
    } else {
      if (listed.length >= HEADLINE_SEARCH_MAX_RESULTS) continue;
      story = { members: [entry], otherSources: [], otherHeadlines: [], families: new Set([family]) };
      listed.push(story);
    }
    for (const outlet of outlets) {
      const outletFamily = publisherFamilyFor(outlet.source);
      if (story.families.has(outletFamily) || !joinsStory(story.members, outlet)) continue;
      story.families.add(outletFamily);
      story.members.push(outlet);
      if (story.otherSources.length < MAX_OTHER_SOURCES) {
        story.otherSources.push(outlet.source);
        story.otherHeadlines.push({
          source: outlet.source,
          title: outlet.title,
          link: outlet.link,
          publishedAt: outlet.publishedAt,
        });
      }
    }
  }
  return {
    headlines: listed.map(({ members: [entry], otherSources, otherHeadlines }) => ({
      title: entry.title,
      source: entry.source,
      link: entry.link,
      publishedAt: entry.publishedAt,
      lastServedAt: entry.lastServedAt,
      otherSources,
      otherHeadlines,
    })),
    searchedHeadlines: titles.size,
    windowHours,
    state: 'complete',
    newestServedAt,
  };
}

export const __testing__ = {
  resetPools(): void { indexes.clear(); charging.clear(); },
  /** Replace the limiter that charges index reads; null restores the shared one. */
  setIndexReadLimiter(limiter: IndexReadLimiter | null): void { indexReadLimiter = limiter; },
};

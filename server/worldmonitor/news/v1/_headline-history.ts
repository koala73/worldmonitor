/**
 * Headline history: every headline an edition's digest served, kept for up
 * to a week (by language, see Retention) so Cmd+K can find one after it has
 * left the dashboard.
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
 * Revocations: an article an operator revoked (_shared/digest-revocations.ts)
 * is left out of every answer. Only the headlines are memoized. The revoked
 * set is read on every request, and a request whose check fails answers
 * `unavailable`, which the handler marks uncacheable.
 */
import { headlineTitleKey } from '../../../../src/shared/headline-title-key';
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

/**
 * Days of headline history kept per digest language, decided by the owner on
 * 2026-11-17 from how many real sessions read each feed language.
 *
 * Measured in Umami, real browser sessions 2026-10-18 to 2026-11-16, browser
 * language mapped to the feed language (unsupported languages count as en):
 * en 66.6%; fr 6.5, de 4.1, zh 3.7, es 3.5, it 3.0, tr 2.1, pt 1.8, ar 1.8,
 * ja 1.65, ru 1.2, pl 0.9, ko 0.7, nl 0.6, vi 0.37, cs 0.33, sv 0.31,
 * th 0.31 (each at least about 1,000 session-days in the 30 days); then uk
 * 0.13, hu 0.12, el 0.12, ro 0.12, fa 0.07, hr 0.04, bg 0.04, hi 0.01, sw
 * 0.00 (each under about 15 session-days a day). Revisit with a fresh
 * measurement before moving a language between tiers.
 */
const HEADLINE_HISTORY_ENGLISH_DAYS = 7;
const HEADLINE_HISTORY_STANDARD_DAYS = 3;
const HEADLINE_HISTORY_RARE_DAYS = 1;
export const HEADLINE_HISTORY_THREE_DAY_LANGUAGES: ReadonlySet<string> = new Set([
  'fr', 'de', 'zh', 'es', 'it', 'tr', 'pt', 'ar', 'ja', 'ru', 'pl', 'ko', 'nl', 'vi', 'cs', 'sv', 'th',
]);
/**
 * The interface languages that keep one day: uk, hu, el, ro, fa, hr, bg, hi,
 * sw. Listed for the record only. Any code in neither list keeps one day too,
 * including feed languages with no interface and codes added later, so a new
 * cell name cannot grow storage until someone puts it in a list.
 */
export const HEADLINE_HISTORY_ONE_DAY_LANGUAGES: ReadonlySet<string> = new Set([
  'uk', 'hu', 'el', 'ro', 'fa', 'hr', 'bg', 'hi', 'sw',
]);

/**
 * Days of history kept for a digest language. The base code decides, so
 * zh-TW follows zh. Editions do not change it.
 */
export function headlineHistoryRetentionDays(lang: string): number {
  const base = (typeof lang === 'string' ? lang : '').toLowerCase().split(/[-_]/)[0] ?? '';
  if (base === 'en') return HEADLINE_HISTORY_ENGLISH_DAYS;
  if (HEADLINE_HISTORY_THREE_DAY_LANGUAGES.has(base)) return HEADLINE_HISTORY_STANDARD_DAYS;
  return HEADLINE_HISTORY_RARE_DAYS;
}

/** The window a route asks for, cut to what the language keeps. */
export function headlineHistoryWindowHours(requestedHours: number, lang: string): number {
  return Math.min(requestedHours, headlineHistoryRetentionDays(lang) * 24);
}
/** A digest serves at most 20 items in each of about 20 categories. */
const MAX_ITEMS_PER_WRITE = 1000;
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
 * What it caps. One caller reads at most 72 indexes an hour. A 24-hour read
 * of a large cell is about 0.6 to 1 MB, so about 70 MB an hour, where the
 * route limit alone (60 requests a minute) allowed about 3.6 GB. The Pro
 * route reads at most about 4 MB (English, 7 days; a 3-day language about
 * 3 MB, a 1-day language the same as the 24-hour route), so at most about
 * 290 MB an hour, and that route needs a Pro account.
 * Cell sizes, estimated on production 2026-11-17 from the digest accumulators
 * at 300 bytes a value: 37 cells read 0.5 MB or more for 24 hours, and 34 of
 * them are not English (full/pt, tech/zh and full/zh are as large as full/en),
 * so the language is no discount.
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

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function headlineHistoryBucketKey(variant: string, lang: string, atMs: number): string {
  return `news:headline-history:v1:${variant}:${lang}:${utcDay(atMs)}`;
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
  const fields = new Map<string, string>();
  const titlesPerLink = new Map<string, number>();
  for (const item of items) {
    if (fields.size >= MAX_ITEMS_PER_WRITE) break;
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
  if (fields.size === 0) return [];
  const key = headlineHistoryBucketKey(variant, lang, nowMs);
  const dayStartMs = Math.floor(nowMs / DAY_MS) * DAY_MS;
  return [
    ['HSET', key, ...[...fields].flat()],
    ['EXPIREAT', key, Math.floor((dayStartMs + (headlineHistoryRetentionDays(lang) + 1) * DAY_MS) / 1000)],
  ];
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

function parseEntry(raw: unknown): PoolEntry | null {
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
  };
}

const UNREADABLE: HeadlineIndex = { readable: false, entries: [] };

async function readIndex(variant: string, lang: string, windowHours: number, nowMs: number): Promise<HeadlineIndex> {
  const cutoff = nowMs - windowHours * HOUR_MS;
  const keys: string[] = [];
  for (let day = Math.floor(cutoff / DAY_MS); day <= Math.floor(nowMs / DAY_MS); day += 1) {
    keys.push(headlineHistoryBucketKey(variant, lang, day * DAY_MS));
  }
  const results = await runRedisPipeline(keys.map((key) => ['HVALS', key]), false);
  // A short or errored read is not an empty index.
  if (results.length !== keys.length) return UNREADABLE;
  if (results.some((result) => result?.error || !Array.isArray(result?.result))) return UNREADABLE;

  // A headline served on several days is in several buckets: keep the copy
  // served last. A copy is one wording of one URL, so an article that was
  // retitled keeps a row for each wording it was served under.
  const byWording = new Map<string, PoolEntry>();
  for (const result of results) {
    for (const raw of result.result as unknown[]) {
      const entry = parseEntry(raw);
      if (!entry || entry.lastServedAt < cutoff) continue;
      const id = `${entry.link}\n${entry.key}`;
      const seen = byWording.get(id);
      if (!seen || entry.lastServedAt > seen.lastServedAt) byWording.set(id, entry);
    }
  }
  // Last served first, so a search that walks the entries in order meets the
  // copy to list for a title before its older copies, and so the wordings
  // kept for a URL are the ones served last.
  const titlesPerLink = new Map<string, number>();
  const entries = [...byWording.values()]
    .sort((a, b) => b.lastServedAt - a.lastServedAt || b.publishedAt - a.publishedAt)
    .filter((entry) => {
      const titles = titlesPerLink.get(entry.link) ?? 0;
      if (titles >= MAX_TITLES_PER_LINK) return false;
      titlesPerLink.set(entry.link, titles + 1);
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
  headlines: HeadlineHistoryEntry[];
  searchedHeadlines: number;
  windowHours: number;
  /** complete | unavailable. Unavailable searched nothing. */
  state: 'complete' | 'unavailable';
  newestServedAt: number;
}

/**
 * Headlines the (edition, language) digest served in the window whose title
 * holds every query word. A title holding the words as one phrase ranks
 * first; within a rank, newest publication first.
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
  const matches: Array<{ entry: PoolEntry; phrase: boolean }> = [];
  // One row per title, so a wire story syndicated under two URLs is listed
  // once. Decided after the revoked URLs are out, so revoking one copy leaves
  // the other listed.
  const titles = new Set<string>();
  let newestServedAt = 0;
  // The memoized index is up to a minute old and the window keeps moving, so
  // the cutoff is applied here too. Entries are last served first: the first
  // one outside the window ends the walk.
  const cutoff = nowMs - windowHours * HOUR_MS;
  for (const entry of index.entries) {
    if (entry.lastServedAt < cutoff) break;
    if (revoked.urls.has(entry.link) || titles.has(entry.key)) continue;
    titles.add(entry.key);
    if (entry.lastServedAt > newestServedAt) newestServedAt = entry.lastServedAt;
    if (!distinctWords.every((word) => entry.key.includes(word))) continue;
    matches.push({ entry, phrase: entry.key.includes(phrase) });
  }
  matches.sort((a, b) =>
    Number(b.phrase) - Number(a.phrase)
    || (b.entry.publishedAt || b.entry.lastServedAt) - (a.entry.publishedAt || a.entry.lastServedAt)
    || b.entry.lastServedAt - a.entry.lastServedAt);
  // One row per article. Where several wordings of a URL match, the first in
  // rank order is listed: the wording that holds the query as a phrase (the
  // title an alert quoted), otherwise the wording served last.
  const links = new Set<string>();
  const listed: PoolEntry[] = [];
  for (const { entry } of matches) {
    if (links.has(entry.link)) continue;
    links.add(entry.link);
    listed.push(entry);
    if (listed.length >= HEADLINE_SEARCH_MAX_RESULTS) break;
  }
  return {
    headlines: listed.map((entry) => ({
      title: entry.title,
      source: entry.source,
      link: entry.link,
      publishedAt: entry.publishedAt,
      lastServedAt: entry.lastServedAt,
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

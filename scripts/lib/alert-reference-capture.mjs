// Reference capture for the pre-classifier loss audit (#11492). The breaking
// wires and tier-1 feeds are read directly through the day, and each item is
// recorded with what the digest's own cache showed for it at that moment, so
// a story the digest dropped before the classifier still leaves a trace. Pure:
// scripts/record-alert-reference-feeds.mjs does the fetches and Redis writes.
import { createHash } from 'node:crypto';
import { normalizeFeedDateZone } from '../../shared/feed-date-zone.js';
import { extractTitleTag } from '../../server/worldmonitor/news/v1/list-feed-digest.ts';
import { stripAttributionSuffix } from '../shared/story-identity.js';
import { BREAKING_WIRES } from './alert-miss-audit.mjs';

export const REFERENCE_KEY_PREFIX = 'shadow:alert-reference:v1:';
export const REFERENCE_RUNS_KEY = 'shadow:alert-reference-runs:v1';
export const REFERENCE_RETENTION_DAYS = 9;
// ITEMS_PER_FEED in server/worldmonitor/news/v1/list-feed-digest.ts.
export const DIGEST_ITEMS_PER_FEED = 5;
// COUNTRY_ITEMS_PER_FEED there: country rows stop at this date rank.
export const DIGEST_COUNTRY_ROWS_END = 100;
// The digest's usableFeedDateMs: an item dated further ahead is malformed.
const FUTURE_DATE_TOLERANCE_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

// Google News searches cover a 1-day or longer window, so a fetch every 30-40
// minutes loses nothing. Scheduled runs (:07/:27/:47) start up to about 30
// minutes apart once GitHub delays them, so a 30-minute claim leaves room for a
// throttled attempt plus one retry inside MAX_GOOGLE_GAP_MS (90 min). A 55-minute
// claim did not: one throttled batch on 2026-12-12 left a 105-minute gap and
// failed the day (#12383). The backoff only stops rapid manual re-triggers; it
// starts when the batch finishes, so it must expire before the next scheduled
// run (seen 14 minutes later) or that run skips its retry (#11492, #12383).
export const REFERENCE_GOOGLE_KEY = 'shadow:alert-reference-google:v1';
export const REFERENCE_GOOGLE_CURSOR_KEY = 'shadow:alert-reference-google-cursor:v1';
export const GOOGLE_INTERVAL_S = 30 * 60;
export const GOOGLE_BACKOFF_S = 5 * 60;

/**
 * Rotates a feed list to start at `offset` (wrapped modulo length) so a
 * budget-limited or throttled Google batch resumes from omitted tail searches
 * on the next run instead of starving them (#11492).
 */
export function rotateFeeds(feeds, offset = 0) {
  if (feeds.length === 0) return [];
  const start = ((Number.isInteger(offset) ? offset : 0) % feeds.length + feeds.length) % feeds.length;
  return start === 0 ? [...feeds] : [...feeds.slice(start), ...feeds.slice(0, start)];
}

/**
 * Whether a run fetches the Google News searches, given the stored gate
 * `{reason:'schedule'|'backoff', until}` (Redis keeps it with an expiry, the
 * file store with `until`). A run that fetches claims the next interval.
 */
export function googleDecision(gate, now) {
  if (gate && gate.until > now) return { fetch: false, skip: gate.reason === 'backoff' ? 'backoff' : 'schedule' };
  return { fetch: true, skip: null, claim: { reason: 'schedule', until: now + GOOGLE_INTERVAL_S * 1000 } };
}
export const googleBackoffGate = (now) => ({ reason: 'backoff', until: now + GOOGLE_BACKOFF_S * 1000 });
export const isGoogleNews = (url) => new URL(url).hostname === 'news.google.com';

export const rssFeedKey = (edition, url) => `rss:feed:v11:${edition}:${url}`;
export const rssFeedCountryKey = (edition, url) => `rss:feed-country:v1:${edition}:${url}`;
export const referenceDayKey = (day) => `${REFERENCE_KEY_PREFIX}${day}`;
export const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

const namesWire = (name) => BREAKING_WIRES.some((wire) => name.toLowerCase().startsWith(wire.toLowerCase()));
// The `full` build fetches the intel placements and stores them under `full`.
const storageEdition = (edition) => (edition === 'intel' ? 'full' : edition);

/**
 * Server-fetched feeds that are tier 1 or a breaking wire, one per URL.
 * @param {{feeds: Array<{name:string,url:string,lang?:string,placements:Array<{edition:string,serverOrder?:number}>}>}} catalog
 * @param {Record<string, number>} tiers source name -> tier
 * @returns {Array<{name:string,url:string,lang:string,editions:string[]}>}
 */
export function referenceFeeds(catalog, tiers) {
  const byUrl = new Map();
  for (const feed of catalog.feeds) {
    const editions = feed.placements.filter((p) => p.serverOrder !== undefined).map((p) => storageEdition(p.edition));
    if (editions.length === 0 || !(tiers[feed.name] === 1 || namesWire(feed.name))) continue;
    const seen = byUrl.get(feed.url);
    if (seen) seen.editions = [...new Set([...seen.editions, ...editions])].sort();
    else byUrl.set(feed.url, { name: feed.name, url: feed.url, lang: feed.lang ?? 'en', editions: [...new Set(editions)].sort() });
  }
  return [...byUrl.values()];
}

// The digest's decodeXmlEntities; `&amp;` last so `&amp;lt;` decodes once.
function decodeXmlEntities(s) {
  const codePoint = (n) => (Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '');
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => codePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => codePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

function blocks(xml, tag) {
  // ASCII only, so indexes in `lower` stay aligned with `xml` (`İ` lowercases to two units).
  const lower = xml.replace(/[A-Z]+/g, (run) => run.toLowerCase());
  const out = [];
  let pos = 0;
  for (;;) {
    const open = lower.indexOf(`<${tag}`, pos);
    if (open < 0) break;
    const next = lower[open + tag.length + 1];
    if (next !== '>' && !/\s/.test(next ?? '')) {
      pos = open + 1;
      continue;
    }
    const close = lower.indexOf(`</${tag}>`, open);
    if (close < 0) break;
    out.push(xml.slice(open + tag.length + 2, close));
    pos = close + tag.length + 3;
  }
  return out;
}

// The digest's own tag reader: CDATA or text, entities decoded either way. Its
// linear scanners replaced a tag regex that backtracks quadratically on
// unterminated markup in a publisher-controlled body.
const tagText = (block, tag) => extractTitleTag(block, tag);

// RSS <source> names the origin publisher (Google News searches); the
// digest's title gates strip it from the headline, as feedItemOriginPublisher does.
const DIALECTS = {
  item: { title: 'title', link: (b) => tagText(b, 'link'), dates: ['pubDate', 'dc:date', 'dc:Date.Issued', 'published'], source: (b) => tagText(b, 'source') },
  entry: { title: 'title', link: (b) => decodeXmlEntities(b.match(/<link[^<>]+href=["']([^"']+)["']/)?.[1] ?? ''), dates: ['published', 'updated', 'dc:date', 'dc:Date.Issued'], source: () => '' },
  url: { title: 'news:title', link: (b) => tagText(b, 'loc'), dates: ['news:publication_date'], source: () => '' },
};

/**
 * Titled items in document order. RSS items, then Atom entries, then news
 * sitemap urls, whichever the body has. `publishedAt` is null when the date is
 * missing, unparseable or more than an hour ahead of `now`, as the digest
 * treats it.
 * @returns {Array<{title:string,link:string,originPublisher:string,publishedAt:number|null,rank:number}>}
 */
// The digest keeps at most 100 rows a feed (5 served plus 95 country rows), so
// later items cannot be ranked against it anyway.
export const MAX_ITEMS_PER_FEED = 200;

// The recorder keeps items published in the last 36 hours, so a copy dated on
// a day can first be captured up to 36 hours after that day ends.
export const REFERENCE_WINDOW_MS = 36 * 60 * 60 * 1000;

export function parseFeedItems(xml, now = Date.now()) {
  const tag = ['item', 'entry', 'url'].find((t) => blocks(xml, t).length > 0);
  if (!tag) return [];
  const dialect = DIALECTS[tag];
  const items = [];
  for (const block of blocks(xml, tag)) {
    if (items.length >= MAX_ITEMS_PER_FEED) break;
    const title = tagText(block, dialect.title);
    if (!title) continue;
    const link = dialect.link(block);
    const raw = dialect.dates.map((d) => tagText(block, d)).find(Boolean);
    // The digest's usableFeedDateMs: zone names and zone-less shapes Date cannot read.
    const ms = raw ? new Date(normalizeFeedDateZone(raw)).getTime() : NaN;
    items.push({
      title,
      link: /^https?:\/\//i.test(link) ? link : '',
      originPublisher: dialect.source(block),
      publishedAt: Number.isFinite(ms) && ms <= now + FUTURE_DATE_TOLERANCE_MS ? Math.min(ms, now) : null,
      rank: items.length,
    });
  }
  return items;
}

const NORMALIZED_TITLE_SCAN = 2_000;

/** Port of the digest's normalizeTitle, the input to story:track:v1 hashes. */
export function normalizeTitle(title) {
  const stripped = stripAttributionSuffix(String(title).toLowerCase(), { allowPipe: false });
  return stripped.slice(0, NORMALIZED_TITLE_SCAN)
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

export const sha256Hex = (text) => createHash('sha256').update(text).digest('hex');
/** The story:track:v1 / story:alias:v1 hash of a headline. */
export const titleHash = (title) => sha256Hex(normalizeTitle(title));

/**
 * What the digest showed for an item, best first. Merges keep the best state
 * seen across captures; the loss audit maps each to the gate that lost it.
 *   kept               in the feed entry's items
 *   beyondCap          in the same parse's country rows, past the per-feed cap
 *   beyondCapInferred  absent, the parse dropped items to the cap, and its country rows
 *                      do not cover every dropped rank (another edition, or a parse past 100 rows)
 *   notListed          parsed after it appeared yet absent: a parse gate (date, link, title),
 *                      or the upstream served the digest a different list (Google News searches do)
 *   fetchFailed        no entry, an empty parse, or a failed fetch
 *   notParsedSince     the entry's last full parse predates the item
 */
export const DIGEST_STATES = ['kept', 'beyondCap', 'beyondCapInferred', 'notListed', 'fetchFailed', 'notParsedSince'];
const stateRank = (state) => {
  const rank = DIGEST_STATES.indexOf(state);
  return rank < 0 ? DIGEST_STATES.length : rank;
};

function rowIndex(rows, item, normalized) {
  if (!Array.isArray(rows)) return -1;
  return rows.findIndex((row) => (item.link && row?.link === item.link) || (normalized && normalizeTitle(row?.title ?? '') === normalized));
}

function observeEdition(item, normalized, { entry, country } = {}) {
  if (!entry || typeof entry !== 'object') return { state: 'fetchFailed', rank: null };
  const kept = rowIndex(entry.items, item, normalized);
  if (kept >= 0) return { state: 'kept', rank: kept };
  const sameParse = country && typeof entry.parsedAt === 'number' && country.parsedAt === entry.parsedAt && Array.isArray(country.items);
  const beyond = sameParse ? rowIndex(country.items, item, normalized) : -1;
  if (beyond >= 0) return { state: 'beyondCap', rank: DIGEST_ITEMS_PER_FEED + beyond };
  if (!entry.parsedTotal || entry.attempt?.failure) return { state: 'fetchFailed', rank: null };
  if (typeof entry.parsedAt !== 'number' || entry.parsedAt < (item.publishedAt ?? item.firstSeenAt)) return { state: 'notParsedSince', rank: null };
  const dropped = Number(entry.droppedFeedCap) || 0;
  if (dropped > 0 && (!sameParse || DIGEST_ITEMS_PER_FEED + dropped > DIGEST_COUNTRY_ROWS_END)) return { state: 'beyondCapInferred', rank: null };
  return { state: 'notListed', rank: null };
}

const better = (a, b) => {
  const byState = stateRank(a.state) - stateRank(b.state);
  if (byState !== 0) return byState < 0;
  return (a.rank ?? Infinity) < (b.rank ?? Infinity);
};

/**
 * The best digest state over a feed's editions.
 * @param {{title:string,link:string,publishedAt:number|null,firstSeenAt:number}} item
 * @param {Record<string, {entry?:object|null,country?:object|null}>} entriesByEdition
 * @returns {{state:string,rank:number|null,observedAt:number}}
 */
export function observeDigest(item, entriesByEdition, observedAt) {
  const normalized = normalizeTitle(item.title);
  const editions = Object.values(entriesByEdition);
  const observations = (editions.length ? editions : [{}]).map((slot) => observeEdition(item, normalized, slot));
  const best = observations.reduce((a, b) => (better(b, a) ? b : a));
  return { ...best, observedAt };
}

/**
 * One capture folded into the stored record. Idempotent: folding the same
 * observation twice gives the same record.
 * @param {object|null} prev stored record
 * @param {{feed:string,url:string,lang:string,editions:string[],title:string,link:string,originPublisher:string,publishedAt:number|null,seenAt:number,rank:number,digest:{state:string,rank:number|null,observedAt:number}}} obs
 */
export function mergeRecord(prev, obs) {
  const { seenAt, rank, digest, ...identity } = obs;
  if (!prev) return { ...identity, firstSeenAt: seenAt, lastSeenAt: seenAt, bestRank: rank, digest };
  const keepDigest = better(prev.digest, digest) || (!better(digest, prev.digest) && prev.digest.observedAt <= digest.observedAt);
  return {
    ...prev,
    editions: [...new Set([...prev.editions, ...identity.editions])].sort(),
    publishedAt: prev.publishedAt ?? identity.publishedAt,
    // An item without <source> parses to '', so only a non-empty publisher counts.
    originPublisher: prev.originPublisher || identity.originPublisher || '',
    firstSeenAt: Math.min(prev.firstSeenAt, seenAt),
    lastSeenAt: Math.max(prev.lastSeenAt, seenAt),
    bestRank: Math.min(prev.bestRank, rank),
    digest: keepDigest ? prev.digest : digest,
  };
}

/** The record's hash field: one per feed, link and wording. */
export const recordField = (url, link, title) => sha256Hex(`${url}\n${link}\n${title}`).slice(0, 16);

/**
 * Days whose hash may already hold the item: every retained day, since an
 * undated copy is filed under the day it was first seen, plus the publication
 * day. Sorted oldest first.
 */
export function lookupDays(publishedAt, seenAt) {
  const retained = Array.from({ length: REFERENCE_RETENTION_DAYS }, (_, i) => utcDay(seenAt - (REFERENCE_RETENTION_DAYS - 1 - i) * DAY_MS));
  return [...new Set([...retained, ...(publishedAt === null ? [] : [utcDay(publishedAt)])])].sort();
}

/**
 * Where a capture's record lives: a dated item under its publication day, an
 * undated one under the earliest day already holding it, else the capture
 * day. Every other day holding the field is folded in and cleared, so a record
 * filed undated and dated later moves instead of being counted twice.
 * @param {number|null} publishedAt
 * @param {number} seenAt
 * @param {string[]} holders days whose hash holds the field
 * @returns {{ day: string, moveFrom: string[] }}
 */
export function placeRecord(publishedAt, seenAt, holders) {
  const sorted = [...new Set(holders)].sort();
  const day = publishedAt !== null ? utcDay(publishedAt) : sorted[0] ?? utcDay(seenAt);
  return { day, moveFrom: sorted.filter((d) => d !== day) };
}

/** Stored copies of one record folded into one, keeping the widest seen window and best state. */
export function foldRecords(records) {
  if (records.length === 0) return null;
  return records.reduce((a, b) => [b.firstSeenAt, b.lastSeenAt].reduce(
    (acc, seenAt) => mergeRecord(acc, { ...b, seenAt, rank: b.bestRank }),
    a,
  ));
}

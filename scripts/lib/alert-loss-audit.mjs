// Loss audit (#11492): critical stories the digest dropped before the relay's
// classifier ever saw them. The miss audit (alert-miss-audit.mjs) starts at the
// relay's queue, so a story lost earlier leaves no row there. Every capture tick
// reads the reference feeds directly, records per item how far it got through
// the digest at that moment, and keeps the furthest stage. The evidence expires
// within hours (feed copies, the alert pool, label rows), so it has to be
// recorded as the day runs. Pure: scripts/capture-alert-reference.mjs and
// scripts/audit-alert-losses.mjs do the I/O.
import { createHash } from 'node:crypto';
import { STORY_MATCH_MIN, groupStories, namesWire, stems } from './alert-miss-audit.mjs';
import { jaccardSimilarity } from './brief-dedup-jaccard.mjs';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const CAPTURE_PREFIX = 'alerts:loss-capture:v1:';
export const TICKS_KEY = `${CAPTURE_PREFIX}ticks`;
export const dayKey = (day) => `${CAPTURE_PREFIX}items:${day}`;
export const RETENTION_DAYS = 9;
const RETENTION_S = (RETENTION_DAYS * DAY_MS) / 1000;
const HSET_FIELDS_PER_COMMAND = 300;

// ITEMS_PER_FEED in server/worldmonitor/news/v1/list-feed-digest.ts: past-cap
// rows rank after the kept ones.
export const DIGEST_KEPT_ROWS = 5;
const WINDOW_PAST_MS = 48 * HOUR_MS;
const WINDOW_FUTURE_MS = HOUR_MS;
// A day is trusted only when no stretch of it went unobserved for longer.
const MAX_TICK_GAP_MS = HOUR_MS;

/** How far an item got through the digest, in pipeline order. */
export const STAGES = ['absent', 'pastCap', 'kept', 'pooled', 'served', 'labelled'];
const stageIndex = (stage) => STAGES.indexOf(stage);
const furtherStage = (a, b) => (stageIndex(a) >= stageIndex(b) ? a : b);

export const isReferenceFeed = (name, tier) => namesWire(name) || tier === 1;
// 30-day country searches rarely fill the cap, so they are fetched about hourly
// to keep Google News load down; their stored copy is still read every tick.
const COUNTRY_FEED = /^(AP|Reuters) — /;
export const isDirectFetchDue = (name, now) => !COUNTRY_FEED.test(name) || new Date(now).getUTCMinutes() < 10;

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export function decodeEntities(text) {
  return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code) => {
    if (code[0] !== '#') return NAMED_ENTITIES[code.toLowerCase()] ?? match;
    const point = code[1] === 'x' || code[1] === 'X' ? Number.parseInt(code.slice(2), 16) : Number.parseInt(code.slice(1), 10);
    return Number.isFinite(point) && point <= 0x10ffff ? String.fromCodePoint(point) : match;
  });
}

const cleanText = (text) => decodeEntities(text.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')).replace(/\s+/g, ' ').trim();

function tagText(block, tag) {
  const match = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?(?<!/)>([\\s\\S]*?)</${tag}\\s*>`, 'i'));
  return match ? cleanText(match[1]) : '';
}

function itemLink(block) {
  const text = tagText(block, 'link');
  if (text) return text;
  const links = [...block.matchAll(/<link\b([^>]*)>/gi)].map((m) => m[1]).filter((attrs) => /\bhref=/i.test(attrs));
  const chosen = links.find((attrs) => !/\brel=["'](?!alternate["'])/i.test(attrs)) ?? links[0];
  const href = chosen?.match(/\bhref=["']([^"']*)["']/i)?.[1];
  return href ? decodeEntities(href).trim() : '';
}

const DATE_TAGS = ['pubDate', 'published', 'updated', 'dc:date'];
function itemDate(block) {
  for (const tag of DATE_TAGS) {
    const ms = Date.parse(tagText(block, tag));
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

/**
 * Items of an RSS or Atom document: { title, link, publishedAt|null }. Written
 * apart from the digest's parser so a parse bug there cannot hide its own loss.
 * The capture passes the digest's own date reader as `dateOf(block, isAtom)`:
 * the date decides whether the digest dropped an item as undated, so it has to
 * be the digest's reading, not this parser's.
 */
export function parseFeedItems(xml, dateOf = itemDate) {
  return [...String(xml).matchAll(/<(item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/\1\s*>/gi)].flatMap(([, tag, block]) => {
    const title = tagText(block, 'title');
    return title ? [{ title, link: itemLink(block), publishedAt: dateOf(block, tag.toLowerCase() === 'entry') }] : [];
  });
}

export const normalizeTitle = (title) => decodeEntities(String(title ?? '')).toLowerCase().replace(/\s+/g, ' ').trim();
export const itemId = (feedUrl, title) => createHash('sha256').update(`${feedUrl}\n${normalizeTitle(title)}`).digest('hex').slice(0, 16);
export const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const finiteOrNull = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/**
 * The digest's stored copy of one feed: the rows it kept, the rows past its
 * per-feed cap (valid only from the same parse), and what the parse reported.
 * Null when the feed has no stored entry.
 */
export function storedFeedCopy(entry, countryEntry) {
  if (!entry || typeof entry !== 'object') return null;
  const parsedAt = finiteOrNull(entry.parsedAt);
  const inline = Array.isArray(entry.countryItems) ? entry.countryItems : null;
  const sameParse = countryEntry && parsedAt !== null && countryEntry.parsedAt === parsedAt && Array.isArray(countryEntry.items);
  const failure = entry.attempt?.failure ?? (entry.attempt?.negativeCache ? 'negative-cache' : null);
  return {
    kept: Array.isArray(entry.items) ? entry.items : [],
    pastCap: inline ?? (sameParse ? countryEntry.items : []),
    parsedAt,
    failure,
    droppedUndated: Number(entry.droppedUndated) || 0,
  };
}

export function servedDigestRows(digest) {
  const buckets = digest?.categories && typeof digest.categories === 'object' ? Object.values(digest.categories) : [];
  return [
    ...(Array.isArray(digest?.items) ? digest.items : []),
    ...buckets.flatMap((bucket) => (Array.isArray(bucket) ? bucket : Array.isArray(bucket?.items) ? bucket.items : [])),
  ];
}

function rowFinder(rows) {
  const byTitle = new Map();
  const byLink = new Map();
  rows.forEach((row, index) => {
    const title = normalizeTitle(row?.title);
    if (title && !byTitle.has(title)) byTitle.set(title, index);
    if (row?.link && !byLink.has(row.link)) byLink.set(row.link, index);
  });
  return ({ title, link }) => byTitle.get(normalizeTitle(title)) ?? (link ? byLink.get(link) : undefined);
}

/**
 * What one tick saw of each reference item, before labels.
 * @param {{ now: number,
 *   feeds: Array<{ name: string, url: string, lang: string,
 *     direct: Array<{title:string,link:string,publishedAt:number|null}> | null,
 *     stored: ReturnType<typeof storedFeedCopy> }>,
 *   poolRows: Array<{title:string,link?:string}>, servedRows: Array<{title:string,link?:string}> }} input
 * `digest` on an observation is null when no feed had a stored copy this tick
 * (an evidence hole): such a tick says nothing about why an item is missing.
 */
export function observeTick({ now, feeds, poolRows, servedRows }) {
  const inPool = rowFinder(poolRows);
  const inServed = rowFinder(servedRows);
  const evidenceHole = feeds.length > 0 && feeds.every((feed) => !feed.stored);
  const observations = new Map();
  for (const feed of feeds) {
    const { stored } = feed;
    const inKept = rowFinder(stored?.kept ?? []);
    const inPastCap = rowFinder(stored?.pastCap ?? []);
    const digest = evidenceHole ? null : stored ? { parsedAt: stored.parsedAt, failure: stored.failure } : { parsedAt: null, failure: 'missing' };
    // Stored rows first: their title is the one the relay keys labels on.
    for (const row of [...(stored?.kept ?? []), ...(stored?.pastCap ?? []), ...(feed.direct ?? [])]) {
      const title = typeof row?.title === 'string' ? row.title.trim() : '';
      if (!title) continue;
      const id = itemId(feed.url, title);
      const seen = observations.get(id);
      if (seen) {
        seen.publishedAt ??= finiteOrNull(row.publishedAt);
        seen.link ||= row.link ?? '';
        continue;
      }
      observations.set(id, {
        id, feed: feed.name, feedUrl: feed.url, lang: feed.lang, title, link: row.link ?? '',
        publishedAt: finiteOrNull(row.publishedAt), seenAt: now, digest, droppedUndated: stored?.droppedUndated ?? 0,
        inKept, inPastCap,
      });
    }
  }
  return [...observations.values()]
    .filter((o) => o.publishedAt === null || (o.publishedAt >= now - WINDOW_PAST_MS && o.publishedAt <= now + WINDOW_FUTURE_MS))
    .map(({ inKept, inPastCap, ...o }) => {
      const kept = inKept(o);
      const pastCap = kept === undefined ? inPastCap(o) : undefined;
      const reached = [
        kept !== undefined ? 'kept' : pastCap !== undefined ? 'pastCap' : 'absent',
        ...(inPool(o) !== undefined ? ['pooled'] : []),
        ...(inServed(o) !== undefined ? ['served'] : []),
      ];
      return {
        ...o,
        stage: reached.reduce(furtherStage),
        rank: kept ?? (pastCap !== undefined ? DIGEST_KEPT_ROWS + pastCap : null),
        label: null,
        skipped: false,
      };
    });
}

export function labelVerdict(raw) {
  let row = raw;
  try {
    if (typeof raw === 'string') row = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof row?.level !== 'string') return null;
  return row.level === '_skip' ? { skipped: true } : { level: row.level };
}

/** An observation with the label rows found for its title (story row, pool row). */
export function withLabels(observation, rawRows) {
  const verdicts = rawRows.map(labelVerdict).filter(Boolean);
  const level = verdicts.find((v) => v.level)?.level ?? null;
  return {
    ...observation,
    label: level,
    skipped: verdicts.some((v) => v.skipped),
    stage: level ? 'labelled' : observation.stage,
  };
}

const lowerRank = (a, b) => (a === null || a === undefined ? b ?? null : b === null || b === undefined ? a : Math.min(a, b));

/**
 * Fold one tick's observation into the stored record. Monotone: stage only
 * rises, bestRank only falls, a label sticks, so re-running a tick converges
 * to the same record apart from sightings and lastSeenAt. A digest parse is
 * evidence about the item only when it ran after the item was first seen.
 */
export function mergeObservation(prev, obs) {
  const firstSeenAt = Math.min(prev?.firstSeenAt ?? obs.seenAt, obs.seenAt);
  const liveParse = Boolean(obs.digest && obs.digest.failure === null && obs.digest.parsedAt !== null && obs.digest.parsedAt >= firstSeenAt);
  const failure = !obs.digest || liveParse ? null : obs.digest.failure ?? 'no parse after the item appeared';
  return {
    id: obs.id,
    feed: prev?.feed ?? obs.feed,
    feedUrl: prev?.feedUrl ?? obs.feedUrl,
    lang: prev?.lang ?? obs.lang,
    title: prev?.title ?? obs.title,
    link: prev?.link || obs.link,
    publishedAt: prev?.publishedAt ?? obs.publishedAt,
    firstSeenAt,
    lastSeenAt: Math.max(prev?.lastSeenAt ?? obs.seenAt, obs.seenAt),
    sightings: (prev?.sightings ?? 0) + 1,
    stage: prev ? furtherStage(prev.stage, obs.stage) : obs.stage,
    bestRank: lowerRank(prev?.bestRank, obs.rank),
    label: prev?.label ?? obs.label ?? null,
    skipped: Boolean(prev?.skipped || obs.skipped),
    digestHealthy: Boolean(prev?.digestHealthy || liveParse),
    digestFailure: failure ?? prev?.digestFailure ?? null,
    droppedUndated: Math.max(prev?.droppedUndated ?? 0, obs.droppedUndated ?? 0),
  };
}

// sightings and lastSeenAt move every tick; writing every record for them alone
// would rewrite the whole day each tick, so they advance only with a real change.
const evidence = ({ sightings, lastSeenAt, ...rest }) => JSON.stringify(rest);
export const recordChanged = (prev, next) => !prev || evidence(prev) !== evidence(next);

/**
 * The day hashes that may already hold an observation's record, oldest first.
 * A dated item lives under its publish day. An undated one lives under the day
 * it was first seen, which may be any retained day.
 */
export function candidateDays(obs, now) {
  if (obs.publishedAt !== null) return [utcDay(obs.publishedAt)];
  return Array.from({ length: RETENTION_DAYS }, (_, i) => utcDay(now - (RETENTION_DAYS - 1 - i) * DAY_MS));
}

export function captureWrites({ records, tick }) {
  const commands = [];
  for (const [day, rows] of Map.groupBy(records, (r) => r.day)) {
    for (let i = 0; i < rows.length; i += HSET_FIELDS_PER_COMMAND) {
      commands.push(['HSET', dayKey(day), ...rows.slice(i, i + HSET_FIELDS_PER_COMMAND).flatMap(({ record }) => [record.id, JSON.stringify(record)])]);
    }
    commands.push(['EXPIRE', dayKey(day), String(RETENTION_S)]);
  }
  commands.push(
    ['ZADD', TICKS_KEY, String(tick.ts), JSON.stringify(tick)],
    ['ZREMRANGEBYSCORE', TICKS_KEY, '-inf', `(${tick.ts - RETENTION_DAYS * DAY_MS}`],
    ['EXPIRE', TICKS_KEY, String(RETENTION_S)],
  );
  return commands;
}

const countNames = (ticks, field) => {
  const counts = new Map();
  for (const tick of ticks) for (const name of tick[field] ?? []) counts.set(name, (counts.get(name) ?? 0) + 1);
  return counts;
};

/**
 * Whether the ticks observed the whole day. Three things leave part of it
 * unobserved: a gap between ticks (from and to the day's edges), a tick whose
 * pipeline reads came back empty (no stored copy for any feed, no alert pool,
 * no served digest), and a feed whose direct read failed or parsed nothing on
 * more than half the ticks it was due, since only that read sees the items the
 * digest never stored.
 */
export function dayCoverage(ticks, from, to) {
  const inDay = ticks.filter((t) => t.ts >= from && t.ts < to).sort((a, b) => a.ts - b.ts);
  const points = [from, ...inDay.map((t) => t.ts), to];
  let largestGapMs = 0;
  for (let i = 1; i < points.length; i++) largestGapMs = Math.max(largestGapMs, points[i] - points[i - 1]);
  const holes = inDay.filter((t) => (t.feeds > 0 && t.storedMissing === t.feeds) || t.poolItems === null || t.servedItems === null).length;
  const fetchFailures = countNames(inDay, 'fetchFailed');
  const emptyFetches = countNames(inDay, 'fetchEmpty');
  const misses = new Map(fetchFailures);
  for (const [name, count] of emptyFetches) misses.set(name, (misses.get(name) ?? 0) + count);
  const unreadFeeds = [...misses]
    .filter(([name, count]) => count * 2 > inDay.filter((t) => isDirectFetchDue(name, t.ts)).length)
    .map(([name]) => name)
    .sort();
  return {
    ticks: inDay.length, largestGapMs, holes, fetchFailures, emptyFetches, unreadFeeds,
    complete: largestGapMs <= MAX_TICK_GAP_MS && holes === 0 && unreadFeeds.length === 0,
  };
}

/**
 * Whether one of the rows carries an item's story: the stems match the story
 * grouping uses, compared pairwise. Single-link groups chain different stories
 * through shared boilerplate (a run of "2026 ELECTIONS ... wins ... race -
 * Focus Taiwan" headlines), so whether a story was seen is never decided by
 * group membership. `accepts(row, item)` narrows the rows by time.
 */
function titleMatcher(rows, accepts = () => true) {
  const byStem = new Map();
  for (const row of rows) {
    if (typeof row?.title !== 'string') continue;
    const entry = { row, words: stems(row.title) };
    for (const word of entry.words) {
      if (!byStem.has(word)) byStem.set(word, []);
      byStem.get(word).push(entry);
    }
  }
  return (item) => {
    const words = stems(item.title);
    const tried = new Set();
    for (const word of words) {
      for (const entry of byStem.get(word) ?? []) {
        if (tried.has(entry)) continue;
        tried.add(entry);
        if (accepts(entry.row, item) && jaccardSimilarity(entry.words, words) >= STORY_MATCH_MIN) return true;
      }
    }
    return false;
  };
}

// A score-log row counts from an hour before the item was published or first
// seen, whichever is earlier, to a day after it was first seen; a capture that
// started late still sees rows queued before it.
const inScoreLogWindow = (row, item) => Number.isFinite(row.ts)
  && row.ts >= Math.min(item.firstSeenAt, item.publishedAt ?? Infinity) - HOUR_MS
  && row.ts <= item.firstSeenAt + DAY_MS;

// Where a lost story stopped, from its furthest member.
const GATES = [
  ['served', 'served but never labelled', () => 'served but never labelled (relay did not classify it)'],
  ['pooled', 'pool entry never labelled', () => 'pool entry never labelled'],
  ['kept', 'category cap without pool entry', () => 'category cap without pool entry'],
  ['pastCap', 'per-feed cap', (m) => `per-feed cap (best rank ${m.bestRank})`],
  ['fetchFailure', 'feed fetch failure', (m) => `feed fetch failure (digest: ${m.digestFailure ?? 'unknown'})`],
  ['undatedDrop', 'publish date dropped at parse', (m) => `publish date dropped at parse (the item has no parseable date; the feed's top rows had ${m.droppedUndated} such items)`],
  ['parseDrop', 'dropped at parse (feed filter)', () => 'dropped at parse (feed filter)'],
];
const GATE_LABELS = new Map(GATES.map(([kind, label]) => [kind, label]));
const GATE_TEXT = new Map(GATES.map(([kind, , text]) => [kind, text]));

function gateKind(member) {
  if (member.stage !== 'absent') return member.stage;
  if (!member.digestHealthy) return 'fetchFailure';
  // The digest drops an undated item at parse wherever it sits in the feed, but
  // counts droppedUndated only in its top rows, so the item's own date decides.
  return member.publishedAt === null ? 'undatedDrop' : 'parseDrop';
}

const rankOrLast = (m) => m.bestRank ?? Infinity;
const furthest = (members) => members.reduce((a, b) => {
  const byStage = stageIndex(b.stage) - stageIndex(a.stage);
  return byStage > 0 || (byStage === 0 && rankOrLast(b) < rankOrLast(a)) ? b : a;
});

/**
 * @param {{ from: number, to: number, items: object[], ticks: object[], scoreRows: object[],
 *           scoreLogChecked: boolean, isCritical: (title: string) => boolean }} input
 *   items: the day's stored records; ticks: tick records from the day and its
 *   settle window; scoreRows: score-log rows around the day.
 */
export function auditLosses({ from, to, items, ticks, scoreRows, scoreLogChecked, isCritical }) {
  const coverage = dayCoverage(ticks, from, to);
  const inScoreLog = titleMatcher(scoreLogChecked ? scoreRows.filter((r) => r.eventType === undefined || r.eventType === 'rss_alert') : [], inScoreLogWindow);
  const english = items.filter((item) => item.lang === 'en');
  const copyLabelled = titleMatcher(english.filter((m) => m.stage === 'labelled'));
  // A _skip row is written after the relay sent the title to its classifier, so
  // the story reached it; it is counted apart, not as a loss before it.
  const copySkipped = titleMatcher(english.filter((m) => m.skipped));
  const unseen = english.filter((m) => m.stage !== 'labelled' && !copyLabelled(m) && !inScoreLog(m));
  const skipped = new Set(unseen.filter((m) => m.skipped || copySkipped(m)));
  const open = new Set(unseen.filter((m) => !skipped.has(m)));
  // Stories are the reference groups, so a lost story is counted once even
  // when its seen copies linked its unseen ones.
  const stories = groupStories(english);
  const lost = stories
    .flatMap((members) => {
      const lostMembers = members.filter((m) => open.has(m));
      if (lostMembers.length === 0) return [];
      const criticalMembers = lostMembers.filter((m) => isCritical(m.title));
      const best = furthest(criticalMembers.length > 0 ? criticalMembers : lostMembers);
      const kind = gateKind(best);
      return [{
        kind,
        gate: GATE_TEXT.get(kind)(best),
        best,
        title: best.title,
        firstSeenAt: Math.min(...lostMembers.map((m) => m.firstSeenAt)),
        feeds: [...new Set(lostMembers.map((m) => m.feed))],
        critical: criticalMembers.length > 0,
      }];
    })
    .sort((a, b) => a.firstSeenAt - b.firstSeenAt);
  return {
    from, to, coverage, scoreLogChecked,
    referenceStories: stories.length,
    classifierSkipped: stories.filter((members) => members.some((m) => skipped.has(m)) && !members.some((m) => open.has(m))).length,
    lost,
    critical: lost.filter((s) => s.critical),
    otherLanguageStories: groupStories(items.filter((item) => item.lang !== 'en')).length,
  };
}

function recommendations({ coverage, critical }) {
  const capped = critical.filter((s) => s.kind === 'pastCap');
  const categoryCapped = critical.filter((s) => s.kind === 'kept');
  const lines = [];
  if (capped.length > 0) lines.push(`per-feed cap: ITEMS_PER_FEED would need to be at least ${Math.max(...capped.map((s) => s.best.bestRank)) + 1} to keep these`);
  if (categoryCapped.length > 0) lines.push(`category cap without pool entry: ${categoryCapped.length} critical ${categoryCapped.length === 1 ? 'story was' : 'stories were'} kept by the feed but never entered the alert pool`);
  if (critical.length > 0 && lines.length === 0) lines.push(`no cap change would keep these: they stopped at ${[...new Set(critical.map((s) => GATE_LABELS.get(s.kind)))].join(', ')}`);
  if (critical.length === 0) {
    lines.push(coverage.complete
      ? '0 critical stories lost before the classifier'
      : 'no critical loss in the captured ticks, but the day is INCOMPLETE, so this is not a clean result');
  }
  return lines;
}

const iso = (ms) => new Date(ms).toISOString();

/** The audit as printed lines. */
export function formatLossAudit(audit) {
  const { coverage } = audit;
  const lines = [
    `${iso(audit.from)} to ${iso(audit.to)}: ${coverage.ticks} ticks, largest gap ${Math.round(coverage.largestGapMs / 60_000)} min, ${coverage.holes} evidence holes, ${coverage.complete ? 'COMPLETE' : 'INCOMPLETE'}`,
  ];
  if (!audit.scoreLogChecked) lines.push('Score-log cross-check skipped: the day is past the score log\'s 7-day retention, so only label rows mark a story as seen');
  lines.push(
    `Reference stories: ${audit.referenceStories}`,
    `Stories never tracked (lost before the classifier): ${audit.lost.length}`,
    `  of those critical: ${audit.critical.length} (keyword classifier only; the relay also uses an LLM label)`,
    `Stories the relay's classifier returned no verdict for (not counted as losses): ${audit.classifierSkipped}`,
    `\nLost critical stories: ${audit.critical.length}`,
  );
  for (const story of audit.critical) {
    lines.push(`  ${iso(story.firstSeenAt)}  ${story.gate}  best rank=${story.best.bestRank ?? 'none'}  feeds=${story.feeds.join(', ')}`, `    ${story.title}`);
  }
  lines.push('\nLost stories by gate:');
  const byGate = Map.groupBy(audit.lost, (s) => s.kind);
  if (byGate.size === 0) lines.push('  none');
  for (const [kind, label] of GATE_LABELS) if (byGate.has(kind)) lines.push(`  ${label}: ${byGate.get(kind).length}`);
  lines.push('\nRecommendation:', ...recommendations(audit).map((line) => `  ${line}`));
  lines.push(`\nFeeds the direct read missed on more than half their ticks (the day is INCOMPLETE while any are listed): ${coverage.unreadFeeds.length}`);
  for (const name of coverage.unreadFeeds) lines.push(`  ${name}`);
  for (const [title, counts] of [['direct-fetch failures', coverage.fetchFailures], ['direct reads that parsed 0 items', coverage.emptyFetches]]) {
    lines.push(`Feeds with ${title}: ${counts.size}`);
    for (const [name, count] of [...counts].sort((a, b) => b[1] - a[1])) lines.push(`  ${name}: ${count} ${count === 1 ? 'tick' : 'ticks'}`);
  }
  lines.push(`Other-language reference stories (never alerted, not counted as losses): ${audit.otherLanguageStories}`);
  return lines;
}

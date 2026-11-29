// Pre-classifier loss audit (#11492). The miss audit starts at the relay's
// queue, so a story the digest dropped before the classifier was counted as
// neither delivered nor missed. This compares one day of reference records
// (scripts/record-alert-reference-feeds.mjs) with everything the pipeline
// tracked, served or scored, and names the gate behind each story it never
// saw. Pure: scripts/audit-alert-preclassifier-loss.mjs does the reads.
import { jaccardSimilarity } from './brief-dedup-jaccard.mjs';
import { BREAKING_WIRES, STORY_MATCH_MIN, groupStories, stems } from './alert-miss-audit.mjs';
import { DIGEST_STATES, normalizeTitle, titleHash } from './alert-reference-capture.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
// Two missed 20-minute ticks: a capture that began later than this after the
// day started saw only part of the day.
const PARTIAL_START_MS = 40 * 60 * 1000;

// The gate each best digest state stands for.
export const GATES = {
  kept: 'category_cap_no_pool',
  beyondCap: 'feed_cap',
  beyondCapInferred: 'feed_cap',
  notListed: 'parse_gate',
  fetchFailed: 'feed_fetch_failure',
  notParsedSince: 'feed_not_refreshed',
};

const LEVELS = ['info', 'low', 'medium', 'high', 'critical'];
const bestLevel = (levels) => levels.filter((l) => LEVELS.includes(l)).sort((a, b) => LEVELS.indexOf(b) - LEVELS.indexOf(a))[0] ?? null;

/**
 * A story's severity, best evidence first: the shared LLM label the relay
 * alerts with (scripts/ais-relay.cjs), else a fresh classify-event verdict on
 * the story's representative copy, else the keyword level. A story the
 * pipeline never saw rarely has a shared label, and the keyword classifier
 * rarely says critical, so the fresh verdict is what makes a lost story's
 * severity real.
 * @param {{cached:string|null, llm:string|null, keyword:string}} levels
 * @returns {{level:string, source:'llm-cache'|'llm'|'keyword'}}
 */
export function storyVerdict({ cached, llm, keyword }) {
  if (LEVELS.includes(cached)) return { level: cached, source: 'llm-cache' };
  if (LEVELS.includes(llm)) return { level: llm, source: 'llm' };
  return { level: keyword, source: 'keyword' };
}

/** The copy a story is classified by: a breaking wire's, else the first seen. */
export function representativeCopy(copies) {
  const byFirstSeen = [...copies].sort((a, b) => a.firstSeenAt - b.firstSeenAt);
  return byFirstSeen.find((c) => BREAKING_WIRES.some((wire) => c.feed.toLowerCase().startsWith(wire.toLowerCase()))) ?? byFirstSeen[0];
}

/** Share of the relay's critical headlines that `keywordLevel` alone calls critical. */
export function keywordRecall(scoredRows, keywordLevel) {
  const titles = [...new Set(scoredRows.filter((r) => r.severity === 'critical').map((r) => r.title))];
  return { critical: titles.length, keywordCritical: titles.filter((t) => keywordLevel(t) === 'critical').length };
}

/** Exact and fuzzy lookups over every headline the pipeline saw. */
function pipelineIndex(titles) {
  const exact = new Map();
  const byStem = new Map();
  const entries = [...new Map(titles.map((t) => [t.title, t])).values()].map(({ title, origin }) => ({ title, origin, stems: stems(title) }));
  entries.forEach((entry, i) => {
    const normalized = normalizeTitle(entry.title);
    if (normalized && !exact.has(normalized)) exact.set(normalized, entry);
    for (const stem of entry.stems) {
      if (!byStem.has(stem)) byStem.set(stem, []);
      byStem.get(stem).push(i);
    }
  });
  return {
    exact: (title) => exact.get(normalizeTitle(title)) ?? null,
    fuzzy(title) {
      const words = stems(title);
      const candidates = new Set([...words].flatMap((stem) => byStem.get(stem) ?? []));
      for (const i of candidates) if (jaccardSimilarity(words, entries[i].stems) >= STORY_MATCH_MIN) return entries[i];
      return null;
    },
  };
}

/**
 * Records the digest drops on purpose before any cap, split off so they never
 * count as lost: a title that is only an attribution suffix, and quote, tag
 * and section pages (list-feed-digest.ts hasHeadlineText, isReferencePageTitle).
 */
export function withoutDigestDroppedPages(records, { hasHeadlineText, isReferencePageTitle }) {
  const dropped = (r) => !hasHeadlineText(r.title, r.originPublisher ?? '') || isReferencePageTitle(r.title, r.originPublisher ?? '');
  return { records: records.filter((r) => !dropped(r)), excluded: records.filter(dropped) };
}

// An unknown stored state (a renamed state, a hand-edited row) sorts last and
// is reported under its own gate instead of borrowing a known one.
const UNKNOWN_GATE = 'unknown_digest_state';
const stateOrder = (state) => {
  const rank = DIGEST_STATES.indexOf(state);
  return rank < 0 ? DIGEST_STATES.length : rank;
};

function runGaps(start, end, stamps) {
  const marks = [start, ...stamps, end];
  return Math.max(...marks.slice(1).map((ts, i) => ts - marks[i]));
}

function coverage(runs, day) {
  const start = Date.parse(`${day}T00:00:00Z`);
  const end = start + DAY_MS;
  const inDay = runs.filter((r) => r.ts >= start && r.ts < end).sort((a, b) => a.ts - b.ts);
  // Runs logged before the hourly Google schedule fetched every feed.
  const googleRuns = inDay.filter((r) => r.googleFetched ?? true);
  const failures = new Map();
  for (const run of inDay) for (const feed of run.failed ?? []) failures.set(feed, (failures.get(feed) ?? 0) + 1);
  return {
    runs: inDay.length,
    largestGapMs: runGaps(start, end, inDay.map((r) => r.ts)),
    firstRunAt: inDay[0]?.ts ?? null,
    partial: inDay.length === 0 || inDay[0].ts - start > PARTIAL_START_MS,
    googleRuns: googleRuns.length,
    googleLargestGapMs: runGaps(start, end, googleRuns.map((r) => r.ts)),
    googleBackoffRuns: inDay.filter((r) => r.googleBackoff || r.googleSkip === 'backoff').length,
    feedFailures: [...failures].map(([feed, runCount]) => ({ feed, runs: runCount })).sort((a, b) => b.runs - a.runs || a.feed.localeCompare(b.feed)),
  };
}

const emptyCounts = () => ({ wordings: 0, seenExact: 0, seenFuzzy: 0, unseen: 0, lost: 0, lostCritical: 0, lostHigh: 0 });
const langOf = (copies) => (copies.some((c) => c.lang === 'en') ? 'en' : 'other');

/**
 * Whether the pipeline saw each wording is decided on its own copies, so a
 * seen wording cannot vouch for a different story it chains to. Lost stories
 * are the unseen wordings grouped.
 * @param {{ records: Array<{feed:string,url:string,lang:string,title:string,link:string,publishedAt:number|null,firstSeenAt:number,digest:{state:string,rank:number|null}}>,
 *           runs: Array<{ts:number,failed:string[],googleFetched?:boolean,googleSkip?:string|null,googleBackoff:boolean}>,
 *           day: string,
 *           pipeline: { trackedHashes: Set<string>, titles: Array<{title:string,origin:'served'|'scored'}> },
 *           labels: (title:string) => {cached:string|null, keyword:string},
 *           llmLevels?: Map<string,string> }} input
 *   `trackedHashes` holds every copy hash with a story:track or story:alias key.
 *   `labels` gives a headline's shared LLM label and keyword level;
 *   `llmLevels` holds fresh verdicts keyed by each unseen wording's
 *   representative title (`lostTitles` of a first pass names them).
 * @returns Counts (all, `en` feeds, other languages): wordings and how many
 *   were seen exactly, seen only fuzzily or not at all, then lost stories,
 *   lost critical and lost high stories. Also lost critical stories by verdict
 *   source, the representative title of every unseen wording, the largest lost
 *   story, each lost critical story with its gate, each critical wording seen
 *   only by a fuzzy match with the pipeline title it matched, capture
 *   coverage, and per feed a lower bound on the cap that would have kept every
 *   critical story the feed cap lost.
 */
export function auditLoss({ records, runs, day, pipeline, labels: labelsFor, llmLevels = new Map() }) {
  const exactIndex = pipelineIndex(pipeline.titles);
  const wordings = [...Map.groupBy(records, (r) => normalizeTitle(r.title) || r.title).values()];
  const seenExact = new Set(wordings.filter((copies) => copies.some((c) => pipeline.trackedHashes.has(titleHash(c.title)) || exactIndex.exact(c.title))));
  // A tracked wording's title was in the pipeline even when no served or
  // scored row carries it, so other wordings may match it directly (one hop).
  const index = pipelineIndex([...pipeline.titles, ...[...seenExact].map((copies) => ({ title: copies[0].title, origin: 'tracked' }))]);
  const counts = { all: emptyCounts(), en: emptyCounts(), other: emptyCounts() };
  const bump = (lang, key) => { counts.all[key]++; counts[lang][key]++; };
  const verdictOf = (copies, llm) => {
    const labels = copies.map((c) => labelsFor(c.title));
    return storyVerdict({ cached: bestLevel(labels.map((l) => l.cached)), llm, keyword: bestLevel(labels.map((l) => l.keyword)) ?? 'info' });
  };
  // Single-link groups can chain distinct stories, so each wording is judged
  // on its own and the group takes its most severe wording.
  const groupVerdict = (group) => group
    .map((w) => {
      const title = representativeCopy(w.copies).title;
      return { ...verdictOf(w.copies, llmLevels.get(title) ?? null), title };
    })
    .reduce((a, b) => (LEVELS.indexOf(b.level) > LEVELS.indexOf(a.level) ? b : a));

  const fuzzyCritical = [];
  const unseen = [];
  for (const copies of wordings) {
    const lang = langOf(copies);
    bump(lang, 'wordings');
    if (seenExact.has(copies)) {
      bump(lang, 'seenExact');
      continue;
    }
    const matched = copies.map((c) => index.fuzzy(c.title)).find(Boolean);
    if (matched) {
      bump(lang, 'seenFuzzy');
      const verdict = verdictOf(copies, null);
      if (verdict.level === 'critical') fuzzyCritical.push({ title: copies[0].title, matched: { title: matched.title, origin: matched.origin }, classSource: verdict.source });
      continue;
    }
    bump(lang, 'unseen');
    unseen.push({ title: copies[0].title, copies });
  }

  const lostTitles = [];
  const lostCriticalBySource = {};
  const lostCritical = [];
  const gates = {};
  const capNeed = new Map();
  let largestLost = null;
  for (const group of groupStories(unseen)) {
    const copies = group.flatMap((w) => w.copies);
    const lang = langOf(copies);
    const first = copies.reduce((a, b) => (a.firstSeenAt <= b.firstSeenAt ? a : b));
    const representative = representativeCopy(copies);
    bump(lang, 'lost');
    lostTitles.push(...group.map((w) => representativeCopy(w.copies).title));
    if (!largestLost || group.length > largestLost.wordings) largestLost = { wordings: group.length, title: representative.title };
    const bestRank = Math.min(...copies.map((c) => stateOrder(c.digest.state)));
    const bestState = DIGEST_STATES[bestRank] ?? copies.find((c) => stateOrder(c.digest.state) === bestRank).digest.state;
    const gate = GATES[bestState] ?? UNKNOWN_GATE;
    gates[gate] = (gates[gate] ?? 0) + 1;
    const verdict = groupVerdict(group);
    if (verdict.level !== 'critical') {
      if (verdict.level === 'high') bump(lang, 'lostHigh');
      continue;
    }
    bump(lang, 'lostCritical');
    lostCriticalBySource[verdict.source] = (lostCriticalBySource[verdict.source] ?? 0) + 1;
    const best = copies.filter((c) => c.digest.state === bestState);
    const ranks = best.map((c) => c.digest.rank).filter((r) => r !== null);
    lostCritical.push({
      title: first.title,
      firstSeenAt: first.firstSeenAt,
      publishedAt: first.publishedAt,
      gate,
      state: bestState,
      feeds: [...new Set(best.map((c) => c.feed))],
      rank: ranks.length ? Math.min(...ranks) : null,
      classSource: verdict.source,
      classifiedTitle: verdict.title,
      lang,
    });
    if (gate !== 'feed_cap') continue;
    for (const [feed, feedCopies] of Map.groupBy(best, (c) => c.feed)) {
      const feedRanks = feedCopies.map((c) => c.digest.rank).filter((r) => r !== null);
      const need = capNeed.get(feed) ?? { feed, cap: null, stories: 0, unranked: 0 };
      need.stories++;
      if (feedRanks.length) need.cap = Math.max(need.cap ?? 0, Math.min(...feedRanks) + 1);
      else need.unranked++;
      capNeed.set(feed, need);
    }
  }

  return {
    counts,
    gates,
    lostCritical: lostCritical.sort((a, b) => a.firstSeenAt - b.firstSeenAt),
    lostCriticalBySource,
    lostTitles,
    largestLost,
    fuzzyCritical,
    coverage: coverage(runs, day),
    capNeed: [...capNeed.values()].sort((a, b) => (b.cap ?? 0) - (a.cap ?? 0) || a.feed.localeCompare(b.feed)),
  };
}

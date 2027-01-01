// Pre-classifier loss audit (#11492). The miss audit starts at the relay's
// queue, so a story the digest dropped before the classifier was counted as
// neither delivered nor missed. This compares one day of reference records
// (scripts/record-alert-reference-feeds.mjs) with everything the pipeline
// tracked, served or scored, and names the gate behind each story it never
// saw. Pure: scripts/audit-alert-preclassifier-loss.mjs does the reads.
import { ALERT_POOL_WINDOW_MS } from '../../server/worldmonitor/news/v1/list-feed-digest.ts';
import { hasRetrospectivePrefix } from '../../shared/non-event-alert.js';
import googleNews from './google-news-article-link.cjs';
import { jaccardSimilarity } from './brief-dedup-jaccard.mjs';
import { BREAKING_WIRES, STORY_MATCH_MIN, groupStories, stems } from './alert-miss-audit.mjs';
import { DIGEST_STATES, REFERENCE_WINDOW_MS, normalizeTitle, sha256Hex, titleHash } from './alert-reference-capture.mjs';
import { MAX_CAPTURE_GAP_MS } from './alert-preclassifier-summary.mts';

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_GOOGLE_LOOKUPS = 8;

// Google can date an individual photo caption to the release of a year-end
// collection. Never infer a retrospective from age, "aftermath", or /pictures/ alone.
function isAnnualGallery(link) {
  const url = URL.parse(link);
  return url?.protocol === 'https:' && ['www.reuters.com', 'reuters.com'].includes(url.hostname)
    && /^\/pictures\/one-photo-every-week-20\d{2}-20\d{2}-\d{2}-\d{2}(?:\/|$)/.test(url.pathname);
}

/** Check only unseen critical wordings. Keep uncertain copies and recompute
 * grouping, severity and cap recommendations if any wording was excluded. */
export async function auditCriticalReferences(input, transport, previous) {
  const initial = auditLoss(input);
  // Recheck catalog eligibility on every run. Only reuse definitive decisions
  // for the same immutable Google article ID in this day's validated summary.
  const galleryChecksV1 = previous?.day === input.day ? { ...previous.galleryChecksV1 } : {};
  const links = new Map();
  const allowedHosts = new Set(['reuters.com']);
  const excluded = new Set();
  const retrospectives = [];
  let pendingRetrospectives = 0;
  // A copy is either definitive or needs a Google article lookup.
  function evidence(copy) {
    if (hasRetrospectivePrefix(copy.title)) return true;
    // The recorder gets url from the feed catalog. Both link and
    // originPublisher come from the item and cannot establish provenance.
    const source = URL.parse(copy.url);
    if (source?.protocol !== 'https:') return false;
    if (['reuters.com', 'www.reuters.com'].includes(source.hostname)) return isAnnualGallery(copy.link);
    const id = googleNews.googleNewsArticleId(copy.link);
    if (!id || !googleNews.googleNewsSiteHosts({ feeds: [copy] }).has('reuters.com')) return false;
    const key = sha256Hex(id);
    links.set(key, copy.link);
    return key;
  }
  // Rotate past the last attempt even on failure. Keep the cursor in the
  // full eligible order so resolving the last attempt cannot reset it.
  const wordings = initial.criticalWordings.map((copies) => ({ copies, checks: copies.map(evidence) }));
  const candidates = new Map();
  const ruledOut = new Set();
  for (const { checks } of wordings) {
    if (checks.includes(false)) continue;
    for (const id of checks) {
      if (typeof id !== 'string') continue;
      if (galleryChecksV1[id] === false) ruledOut.add(checks);
      if (!candidates.has(id)) candidates.set(id, []);
      candidates.get(id).push(checks);
    }
  }
  const keys = [...links.keys()];
  const start = previous?.day === input.day ? keys.indexOf(previous.galleryCursor) + 1 : 0;
  let galleryCursor;
  let attempts = 0;
  for (const key of [...keys.slice(start), ...keys.slice(0, start)]) {
    if (attempts === MAX_GOOGLE_LOOKUPS) break;
    if (Object.hasOwn(galleryChecksV1, key)) continue;
    // A negative result, including one found this run, rules out the whole
    // wording. Another wording can still need the same article.
    const affected = candidates.get(key);
    if (!affected?.some((checks) => !ruledOut.has(checks))) continue;
    attempts++;
    galleryCursor = key;
    const result = await googleNews.resolveGoogleNewsArticleLink(links.get(key), { transport, allowedHosts });
    if (result.outcome === 'resolved' || result.outcome === 'off-catalog') galleryChecksV1[key] = isAnnualGallery(result.link);
    if (galleryChecksV1[key] === false) for (const checks of affected) ruledOut.add(checks);
  }
  for (const { copies, checks } of wordings) {
    const results = checks.map((check) => typeof check === 'string' ? galleryChecksV1[check] : check);
    if (results.includes(false)) continue;
    if (results.includes(undefined)) {
      pendingRetrospectives++;
      continue;
    }
    retrospectives.push(copies[0].title);
    for (const copy of copies) excluded.add(copy);
  }
  const audit = excluded.size ? auditLoss({ ...input, records: input.records.filter((r) => !excluded.has(r)) }) : initial;
  return { ...audit, retrospectives, pendingRetrospectives, galleryChecksV1, galleryCursor };
}
// Match MAX_CAPTURE_GAP_MS (60 min): GitHub Actions midnight cron congestion
// routinely delays the first post-00:00 UTC tick to 00:34-00:56 UTC even when
// the previous day's 23:47 tick ran normally, so a tighter cutoff falsely
// flagged complete days as partial (#11492).
const PARTIAL_START_MS = MAX_CAPTURE_GAP_MS;

/** When every copy dated on `day` (YYYY-MM-DD) has had its chance to be captured. */
export const auditableFrom = (day) => Date.parse(`${day}T00:00:00Z`) + DAY_MS + REFERENCE_WINDOW_MS;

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

/**
 * Exact lookups over every headline the pipeline saw; fuzzy lookups only over
 * English ones, because 5-letter stems cross languages ("attacks" and
 * "attackiert" share one) and only English wordings are judged for losses.
 */
function pipelineIndex(titles) {
  const exact = new Map();
  const byStem = new Map();
  const byTitle = new Map();
  for (const { title, origin, english = true } of titles) {
    const seen = byTitle.get(title);
    // Served in English anywhere keeps a title a fuzzy target.
    if (seen) seen.english ||= english;
    else byTitle.set(title, { title, origin, english });
  }
  const entries = [...byTitle.values()].map((entry) => ({ ...entry, stems: stems(entry.title) }));
  entries.forEach((entry, i) => {
    const normalized = normalizeTitle(entry.title);
    if (normalized && !exact.has(normalized)) exact.set(normalized, entry);
    if (!entry.english) return;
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

// A Google batch only counts as a capture when nothing throttled it and
// nearly every search answered; otherwise results that rotated out before the
// next batch were never seen. Runs logged before the counts existed carry none.
const GOOGLE_CAPTURE_SHARE = 0.9;
const isGoogleCapture = (run) => !run.googleBackoff
  && (run.googleSearches === undefined || run.googleAnswered >= GOOGLE_CAPTURE_SHARE * run.googleSearches);

function coverage(runs, day, observedAt) {
  const start = Date.parse(`${day}T00:00:00Z`);
  // An audit of a day still under way measures gaps up to now.
  const end = Math.max(start, Math.min(start + DAY_MS, observedAt));
  const inDay = runs.filter((r) => r.ts >= start && r.ts < end).sort((a, b) => a.ts - b.ts);
  // Runs logged before the hourly Google schedule fetched every feed.
  const googleBatches = inDay.filter((r) => r.googleFetched ?? true);
  const googleRuns = googleBatches.filter(isGoogleCapture);
  const failures = new Map();
  for (const run of inDay) for (const feed of run.failed ?? []) failures.set(feed, (failures.get(feed) ?? 0) + 1);
  const emptyFeeds = new Set(inDay.flatMap((r) => r.empty ?? []));
  return {
    runs: inDay.length,
    largestGapMs: runGaps(start, end, inDay.map((r) => r.ts)),
    firstRunAt: inDay[0]?.ts ?? null,
    partial: inDay.length === 0 || inDay[0].ts - start > PARTIAL_START_MS,
    googleRuns: googleRuns.length,
    googlePartialRuns: googleBatches.length - googleRuns.length,
    googleLargestGapMs: runGaps(start, end, googleRuns.map((r) => r.ts)),
    googleBackoffRuns: inDay.filter((r) => r.googleBackoff || r.googleSkip === 'backoff').length,
    googleBudgetExceededRuns: inDay.filter((r) => r.googleBudgetExceeded).length,
    googleProxyRuns: googleBatches.filter((r) => r.googleProxy && r.googleProxied > 0).length,
    empty: { feeds: emptyFeeds.size, fetches: inDay.reduce((n, r) => n + (r.empty?.length ?? 0), 0) },
    feedFailures: [...failures].map(([feed, runCount]) => ({ feed, runs: runCount })).sort((a, b) => b.runs - a.runs || a.feed.localeCompare(b.feed)),
  };
}

const emptyCounts = () => ({ wordings: 0, seenExact: 0, seenFuzzy: 0, unseen: 0, lost: 0, lostCritical: 0, lostHigh: 0 });
// Realtime alerts are English only (scripts/lib/digest-stale-gate.cjs), so a
// story that could never alert is counted in its own lane and never as a miss.
export const NOT_ALERT_LANGUAGE_GATE = 'not_alert_language';

/**
 * Whether the pipeline saw each wording is decided on its own copies, so a
 * seen wording cannot vouch for a different story it chains to. Lost stories
 * are the unseen wordings grouped. A wording can alert when any copy passes
 * `alertable`; only those count toward lost critical, lost high, the gate
 * table and the cap recommendation.
 * @param {{ records: Array<{feed:string,url:string,lang:string,title:string,link:string,publishedAt:number|null,firstSeenAt:number,digest:{state:string,rank:number|null}}>,
 *           runs: Array<{ts:number,failed:string[],googleFetched?:boolean,googleSkip?:string|null,googleBackoff:boolean,googleBudgetExceeded?:boolean,googleProxy?:boolean,googleProxied?:number}>,
 *           day: string,
 *           pipeline: { trackedHashes: Set<string>, titles: Array<{title:string,origin:'served'|'scored',english?:boolean}> },
 *           labels: (title:string) => {cached:string|null, keyword:string},
 *           llmLevels?: Map<string,string>,
 *           alertable?: (copy:{feed:string,title:string}) => boolean,
 *           observedAt?: number }} input
 *   `trackedHashes` holds every copy hash with a story:track or story:alias key.
 *   A pipeline title with `english: false` matches exactly but never fuzzily.
 *   `labels` gives a headline's shared LLM label and keyword level;
 *   `llmLevels` holds fresh verdicts keyed by representative title
 *   (`classifyTitles` of a first pass names them: every alertable wording
 *   that was unseen or seen only fuzzily).
 * @returns Counts in two lanes, `alertable` and `notAlertable`, plus `all`:
 *   wordings and how many were seen exactly, seen only fuzzily or not at all,
 *   then lost stories, lost critical and lost high stories (alertable only).
 *   Also reference story counts, lost critical stories by verdict source, the
 *   titles to classify, the largest lost story, each lost critical story with
 *   its gate, each critical alertable wording seen only by a fuzzy match with
 *   the pipeline title it matched, capture coverage, and per feed a lower
 *   bound on the cap that would have kept every critical story the feed cap lost.
 */
export function auditLoss({ records, runs, day, pipeline, labels: labelsFor, llmLevels = new Map(), alertable = () => true, observedAt = Infinity }) {
  const exactIndex = pipelineIndex(pipeline.titles);
  const wordings = [...Map.groupBy(records, (r) => normalizeTitle(r.title) || r.title).values()]
    .map((copies) => ({ title: copies[0].title, copies, eligible: copies.some(alertable) }));
  const seenExact = new Set(wordings.filter((w) => w.copies.some((c) => pipeline.trackedHashes.has(titleHash(c.title)) || exactIndex.exact(c.title))));
  // A tracked wording's title was in the pipeline even when no served or
  // scored row carries it, so other wordings may match it directly (one hop).
  const index = pipelineIndex([...pipeline.titles, ...[...seenExact].map((w) => ({ title: w.title, origin: 'tracked', english: w.eligible }))]);
  const counts = { all: emptyCounts(), alertable: emptyCounts(), notAlertable: emptyCounts() };
  const bump = (eligible, key) => { counts.all[key]++; counts[eligible ? 'alertable' : 'notAlertable'][key]++; };
  const classifyTitles = [];
  const verdictOf = (w) => {
    const labels = w.copies.map((c) => labelsFor(c.title));
    const title = representativeCopy(w.copies).title;
    return { ...storyVerdict({ cached: bestLevel(labels.map((l) => l.cached)), llm: llmLevels.get(title) ?? null, keyword: bestLevel(labels.map((l) => l.keyword)) ?? 'info' }), title };
  };
  // Single-link groups can chain distinct stories, so each wording is judged
  // on its own and the group takes its most severe wording.
  const groupVerdict = (group) => group.map(verdictOf).reduce((a, b) => (LEVELS.indexOf(b.level) > LEVELS.indexOf(a.level) ? b : a));

  const fuzzyCritical = [];
  const criticalWordings = [];
  const unseen = [];
  for (const w of wordings) {
    bump(w.eligible, 'wordings');
    if (seenExact.has(w)) {
      bump(w.eligible, 'seenExact');
      continue;
    }
    if (w.eligible) classifyTitles.push(representativeCopy(w.copies).title);
    const matched = w.copies.map((c) => index.fuzzy(c.title)).find(Boolean);
    if (matched) {
      bump(w.eligible, 'seenFuzzy');
      const verdict = w.eligible ? verdictOf(w) : null;
      if (verdict?.level === 'critical') fuzzyCritical.push({ title: w.title, matched: { title: matched.title, origin: matched.origin }, classSource: verdict.source });
      continue;
    }
    bump(w.eligible, 'unseen');
    if (w.eligible && verdictOf(w).level === 'critical') criticalWordings.push(w.copies);
    unseen.push(w);
  }

  const lostCriticalBySource = {};
  const lostCritical = [];
  const gates = {};
  const notAlertGates = {};
  const capNeed = new Map();
  let largestLost = null;
  for (const group of groupStories(unseen)) {
    const eligible = group.filter((w) => w.eligible);
    bump(eligible.length > 0, 'lost');
    if (eligible.length === 0) {
      notAlertGates[NOT_ALERT_LANGUAGE_GATE] = (notAlertGates[NOT_ALERT_LANGUAGE_GATE] ?? 0) + 1;
      continue;
    }
    const copies = eligible.flatMap((w) => w.copies);
    const first = copies.reduce((a, b) => (a.firstSeenAt <= b.firstSeenAt ? a : b));
    if (!largestLost || group.length > largestLost.wordings) largestLost = { wordings: group.length, title: representativeCopy(copies).title };
    // A copy that could never alert (an Italian feed carrying the English
    // title) does not say which gate dropped the alertable ones.
    const gateCopies = copies.filter(alertable);
    const bestRank = Math.min(...gateCopies.map((c) => stateOrder(c.digest.state)));
    const bestState = DIGEST_STATES[bestRank] ?? gateCopies.find((c) => stateOrder(c.digest.state) === bestRank).digest.state;
    // A kept rank can come from a much later cache snapshot. If every
    // alertable copy was already too old for the pool at first capture,
    // we cannot infer a category cap loss or when the upstream listed it.
    const lateReference = bestState === 'kept' && gateCopies.every((c) =>
      Number.isFinite(c.publishedAt) && c.firstSeenAt - c.publishedAt > ALERT_POOL_WINDOW_MS);
    const gate = lateReference ? 'late_reference' : GATES[bestState] ?? UNKNOWN_GATE;
    gates[gate] = (gates[gate] ?? 0) + 1;
    const verdict = groupVerdict(eligible);
    if (verdict.level !== 'critical') {
      if (verdict.level === 'high') bump(true, 'lostHigh');
      continue;
    }
    bump(true, 'lostCritical');
    lostCriticalBySource[verdict.source] = (lostCriticalBySource[verdict.source] ?? 0) + 1;
    // Every copy the feed cap dropped, ranked or inferred, names a feed whose cap was too small.
    const best = gateCopies.filter((c) => (gate === 'feed_cap' ? GATES[c.digest.state] === gate : c.digest.state === bestState));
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
    referenceStories: { alertable: groupStories(wordings.filter((w) => w.eligible)).length, all: groupStories(wordings).length },
    gates,
    notAlertGates,
    lostCritical: lostCritical.sort((a, b) => a.firstSeenAt - b.firstSeenAt),
    lostCriticalBySource,
    criticalWordings,
    classifyTitles,
    largestLost,
    fuzzyCritical,
    coverage: coverage(runs, day, observedAt),
    capNeed: [...capNeed.values()].sort((a, b) => (b.cap ?? 0) - (a.cap ?? 0) || a.feed.localeCompare(b.feed)),
  };
}

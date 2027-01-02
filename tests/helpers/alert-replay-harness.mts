// Replays one recorded alert incident (tests/fixtures/alert-replays.json)
// through the code production runs, wording by wording in the order the relay
// queued them, so publisher coverage and cross-wording sightings accumulate
// from the earlier wordings:
//
//   digest: recordPublisherCoverage, toProtoItem (list-feed-digest.ts)
//   relay:  buildClassifyCandidateMap (digest-stale-gate.cjs), then, run from
//           the source of scripts/ais-relay.cjs, readObservedPublishers,
//           crossWordingFamilies, publishAlert and relayComputeImportanceScore
//   corroboration: recordSightings and crossWordingFamilies (news-corroboration.mjs)
//   notification relay: ruleDropReason (notification-relay.cjs), then the
//           reworded-repeat check (#10916) as checkAlertRewrite and
//           finishAlertRewrite run it: findRewriteAnchor, usersAlertedFor,
//           mergeStoryCoverage and recordAlertAnchor (news-alert-coverage.mjs)
//
// Seams: one in-memory sorted-set store stands in for Upstash (the digest's
// coverage write through fetch, the relay's upstashPipeline, the corroboration
// module's pipeline, the repeat check's anchors), Date.now is the wording's
// queue time, and the caller supplies the embedder and both judges (the
// cross-wording "same incident?" one and the repeat check's).
// publishNotificationEvent captures the event instead of queueing it. Each
// edition has one realtime subscriber: an alert that reaches it becomes an
// anchor for that subscriber, and a later wording the judge calls a repeat of
// one is not delivered to it.
import { readFileSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import { mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { evalCommand } from './redis-lua.mjs';

// Every Redis client in this process must miss production, whatever the shell exports.
process.env.UPSTASH_REDIS_REST_URL = 'https://redis.invalid';
process.env.UPSTASH_REDIS_REST_TOKEN = 'replay';
process.env.VERCEL_ENV = 'production';
process.env.CONVEX_URL ??= 'https://stub.convex.cloud';
process.env.CONVEX_NOTIFICATION_RELAY_SECRET ??= 'stub-secret';
process.env.IMPORTANCE_SCORE_LIVE = '1';

const { toProtoItem, __testing__: digest } = await import('../../server/worldmonitor/news/v1/list-feed-digest.ts');
const corroboration = await import('../../scripts/lib/news-corroboration.mjs');
const rewrite = await import('../../scripts/lib/news-alert-coverage.mjs');
const { normalizeForEmbedding } = await import('../../scripts/lib/brief-embedding.mjs');

const relayPath = fileURLToPath(new URL('../../scripts/ais-relay.cjs', import.meta.url));
const relayRequire = createRequire(relayPath);
const relaySource = readFileSync(relayPath, 'utf8');

const ModuleWithLoad = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const originalLoad = ModuleWithLoad._load;
ModuleWithLoad._load = function patchedLoad(this: unknown, request: string, ...rest: unknown[]) {
  if (request === 'resend') return { Resend: class {} };
  if (request === 'convex/browser') return { ConvexHttpClient: class { async query() {} } };
  return originalLoad.call(this, request, ...rest);
};
const { ruleDropReason } = relayRequire('./notification-relay.cjs');
ModuleWithLoad._load = originalLoad;
const { buildClassifyCandidateMap, effectiveCandidateRecencyAt } = relayRequire('./lib/digest-stale-gate.cjs');
const storyKey = relayRequire('./lib/news-story-key.cjs');
const NEWS_CATALOG = relayRequire('../scripts/shared/news-catalog.json');

export type Label = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type Reach = 'realtime' | 'local' | 'none';

export interface Wording {
  title: string;
  source: string;
  originPublisher?: string;
  link?: string;
  label: Label;
  variant: string;
  publishedAt: string;
  firstSeen?: string;
  seenAt: string;
  corroboration: number;
  observedScore: number;
  /** What the logged inputs score today when a tier-table fix moved it, with the reason. */
  loggedInputsScoreNow?: number;
  loggedInputsScoreNowBecause?: string;
  scoreNow: number;
  reaches: Reach;
  corroboratedBy?: string[];
  /** The earlier alert the repeat check skips this copy for, when it does. */
  repeatOf?: string;
  /** Why an earlier alert that is not a wording of the incident is in the set. It never counts toward the outcome. */
  context?: string;
}

export interface Match { candidate: string; earlier: string; similarity: number; same?: boolean }

/** The repeat check's two production replies for one shortlist: 0 or 1-based index, or 1-based indices for a compound headline. */
export interface RewriteVerdict { candidate: string; earlier: string[]; votes: Array<number | number[]> }

export interface Incident {
  id: string;
  expected: 'alert' | 'none';
  knownMiss?: string;
  wordings: Wording[];
  matches?: Match[];
  rewrites?: RewriteVerdict[];
}

export interface Replayed {
  wording: Wording;
  /** relayComputeImportanceScore on the inputs the score log recorded. */
  loggedInputsScore: number;
  published: boolean;
  score: number | null;
  /** Publisher families the coverage history held for the headline. */
  observedFamilies: string[];
  /** Families the cross-wording check counted, the wording's own included (payload.corroboratedBy). */
  corroboratedBy: string[];
  reaches: Reach;
  dropReason: string | null;
  /** The earlier alert the edition's subscriber already had, when the repeat check skips it. */
  repeatOf: string | null;
  /** The repeat check's own error. Production keeps the alert on one, so a replay must have none. */
  repeatCheckError: string | null;
}

export type Embed = (texts: string[]) => Promise<number[][]>;
export type Judge = (systemPrompt: string, userPrompt: string, opts?: unknown) => Promise<string | null>;

// Upstash's sorted-set commands as the replayed code uses them.
export class SortedSets {
  private sets = new Map<string, Map<string, number>>();

  private range(key: string, min: string, max: string) {
    const bound = (raw: string, low: boolean) => {
      if (raw === '-inf') return { value: -Infinity, open: false };
      if (raw === '+inf') return { value: Infinity, open: false };
      const open = raw.startsWith('(');
      const value = Number(open ? raw.slice(1) : raw);
      if (!Number.isFinite(value)) throw new Error(`bad ${low ? 'min' : 'max'} ${raw}`);
      return { value, open };
    };
    const lo = bound(String(min), true);
    const hi = bound(String(max), false);
    return [...(this.sets.get(key) ?? new Map())]
      .filter(([, s]) => (lo.open ? s > lo.value : s >= lo.value) && (hi.open ? s < hi.value : s <= hi.value))
      .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
  }

  run(command: unknown[]): unknown {
    if (String(command[0]).toUpperCase() === 'EVAL') return evalCommand(command, (verb: string, args: string[]) => this.run([verb, ...args]));
    const [verb, key, ...args] = command.map(String) as [string, string, ...string[]];
    switch (verb.toUpperCase()) {
      case 'MULTI': case 'EXEC': return 'OK';
      case 'EXPIRE': return 1;
      case 'ZADD': {
        let idx = 0;
        let nx = false;
        let xx = false;
        let gt = false;
        while (idx < args.length && (args[idx] === 'NX' || args[idx] === 'XX' || args[idx] === 'GT')) {
          if (args[idx] === 'NX') nx = true;
          else if (args[idx] === 'XX') xx = true;
          else if (args[idx] === 'GT') gt = true;
          idx++;
        }
        const pairs = args.slice(idx);
        const set = this.sets.get(key) ?? new Map<string, number>();
        this.sets.set(key, set);
        let added = 0;
        for (let i = 0; i + 1 < pairs.length; i += 2) {
          const score = Number(pairs[i]);
          const member = pairs[i + 1]!;
          const prior = set.get(member);
          if (prior === undefined) {
            if (!xx) {
              set.set(member, score);
              added++;
            }
          } else if (!nx && (!gt || score > prior)) {
            set.set(member, score);
          }
        }
        return added;
      }
      case 'ZREM': {
        const set = this.sets.get(key);
        return args.filter((member) => set?.delete(member)).length;
      }
      case 'ZMSCORE': {
        const set = this.sets.get(key);
        return args.map((member) => (set?.has(member) ? String(set.get(member)) : null));
      }
      case 'ZSCORE': {
        const set = this.sets.get(key);
        return set?.has(args[0]!) ? String(set.get(args[0]!)) : null;
      }
      case 'ZUNIONSTORE': {
        // ZUNIONSTORE dest numkeys key... AGGREGATE MAX, the only form the repeat check uses.
        const count = Number(args[0]);
        const union = new Map<string, number>();
        for (const source of args.slice(1, 1 + count)) {
          for (const [member, score] of this.sets.get(source) ?? []) union.set(member, Math.max(score, union.get(member) ?? -Infinity));
        }
        this.sets.set(key, union);
        return union.size;
      }
      case 'ZREVRANGEBYSCORE': {
        // ZREVRANGEBYSCORE key max min WITHSCORES LIMIT offset count
        const limit = args.indexOf('LIMIT');
        const rows = this.range(key, args[1]!, args[0]!).reverse()
          .slice(limit < 0 ? 0 : Number(args[limit + 1]), limit < 0 ? undefined : Number(args[limit + 1]) + Number(args[limit + 2]));
        return args.includes('WITHSCORES') ? rows.flatMap(([m, s]) => [m, String(s)]) : rows.map(([m]) => m);
      }
      case 'ZRANGEBYSCORE': {
        const rows = this.range(key, args[0]!, args[1]!);
        return args.includes('WITHSCORES') ? rows.flatMap(([m, s]) => [m, String(s)]) : rows.map(([m]) => m);
      }
      case 'ZREMRANGEBYSCORE': {
        const rows = this.range(key, args[0]!, args[1]!);
        for (const [m] of rows) this.sets.get(key)!.delete(m);
        return rows.length;
      }
      case 'ZREMRANGEBYRANK': {
        const rows = this.range(key, '-inf', '+inf');
        // Redis ranks: a negative index counts from the end, and a stop that
        // lands before the start (e.g. 0 -1001 on 501 members) removes nothing.
        const at = (i: number) => (i < 0 ? rows.length + i : i);
        const start = Math.max(0, at(Number(args[0])));
        const stop = Math.min(rows.length - 1, at(Number(args[1])));
        const doomed = stop < start ? [] : rows.slice(start, stop + 1);
        for (const [m] of doomed) this.sets.get(key)!.delete(m);
        return doomed.length;
      }
      default: throw new Error(`replay store has no ${verb}`);
    }
  }

  pipeline = async (commands: unknown[][]) => commands.map((command) => ({ result: this.run(command) }));
}

function relaySlice(from: string, to: string): string {
  const start = relaySource.indexOf(from);
  const end = start < 0 ? -1 : relaySource.indexOf(to, start);
  if (start < 0 || end < 0) {
    throw new Error(`scripts/ais-relay.cjs no longer has the replayed code from ${JSON.stringify(from)} to ${JSON.stringify(to)}`);
  }
  return relaySource.slice(start, end);
}

const SCORING = relaySlice('const RELAY_SOURCE_TIERS = {', '\nconst CLASSIFY_VALID_LEVELS');
const COUNTRIES = relaySlice('const THREAT_COUNTRY_NAME_TO_ISO2 = {', '\nfunction classifyCacheKey(');
const CROSS_WORDING = relaySlice('const CROSS_WORDING_MAX_CHECKS', '\nasync function seedClassifyForVariant(');
const PUBLISH_ALERT = relaySlice('  const notNewEvent = (', '\n  const parsedRows');

function loadRelay(store: SortedSets, bound: { recordSightings: unknown; crossWordingFamilies: unknown }) {
  const published: Array<Record<string, any>> = [];
  const context = vm.createContext({
    require: relayRequire,
    requireShared: (name: string) => {
      try { return relayRequire(`../shared/${name}`); } catch { return relayRequire(`./shared/${name}`); }
    },
    SAUDI_CIVIL_DEFENSE: relayRequire('./lib/saudi-civil-defense-alerts.cjs').SAUDI_CIVIL_DEFENSE,
    notifyPolicy: relayRequire('./lib/notification-publish-policy.cjs'),
    isRunningTally: relayRequire('../shared/running-tally.js').isRunningTally,
    isLiveBlogTopicHeader: relayRequire('../shared/live-blog-topic.js').isLiveBlogTopicHeader,
    isNonEventAlertHeadline: relayRequire('../shared/non-event-alert.js').isNonEventAlertHeadline,
    alertLatency: relayRequire('./lib/classify-digest-request.cjs').alertLatency,
    prioritizeCrossWordingCandidates: relayRequire('./lib/classify-digest-request.cjs').prioritizeCrossWordingCandidates,
    effectiveCandidateRecencyAt,
    ...storyKey,
    upstashPipeline: store.pipeline,
    newsCorroborationPromise: Promise.resolve(bound),
    // Off in production on 2026-11-18: the relay queued the Gulf News copy
    // 13,241 s after publication, which the 15-minute gate would have dropped.
    RELAY_GATES_READY: false,
    RELAY_RECENCY_MS: 15 * 60 * 1000,
    recordAlertLatency: () => {},
    publishNotificationEvent: async (event: Record<string, any>) => { published.push(event); },
    alertArticleLink: async (link: string) => link,
    console: { log: () => {}, warn: () => {}, error: () => {} },
    Date, setTimeout, clearTimeout,
  });
  for (const code of [SCORING, COUNTRIES, CROSS_WORDING]) vm.runInContext(code, context);
  const makePublishAlert = vm.runInContext(
    `(function (allTitles, variant, classifyNow, poolBacklogUntil, poolBacklog, classifyKeyFor, alertGateDrops, digestBuildAt, alertPoolBuildAt) {\n${PUBLISH_ALERT}\nreturn publishAlert;\n})`,
    context,
  );
  return {
    published,
    relayComputeImportanceScore: vm.runInContext('relayComputeImportanceScore', context),
    primaryCountryCodeFor: (title: string) => vm.runInContext(
      'notifyPolicy.resolvePrimaryNewsCountryCode(title, countriesNamedInHeadline(title), matchCountryNamesInText(title))',
      Object.assign(context, { title }),
    ) as string | null,
    readObservedPublishers: vm.runInContext('readObservedPublishers', context),
    crossWordingFamilies: vm.runInContext('crossWordingFamilies', context),
    newClassifyCycle: () => vm.runInContext('crossWordingChecksLeft = CROSS_WORDING_MAX_CHECKS', context),
    publishAlert: (allTitles: Map<string, unknown>, variant: string, at: number) =>
      makePublishAlert(allTitles, variant, at, 0, null, (t: string) => t, { tier4: 0, recency: 0 }, at, Number.NaN),
  };
}

const trustedFeedNames = new Set<string>(
  NEWS_CATALOG.feeds.filter((feed: { url: string }) => digest.isTrustedOriginAggregator(feed.url)).map((feed: { name: string }) => feed.name),
);

// The item parseRssXml would have produced: a trusted aggregator's <source>
// element is the only origin the digest accepts.
function parsedItem(w: Wording) {
  return {
    source: w.source,
    originPublisher: w.originPublisher ?? '',
    originPublisherTrusted: trustedFeedNames.has(w.source),
    title: w.title,
    link: w.link ?? '',
    publishedAt: Date.parse(w.publishedAt),
    isAlert: false,
    level: w.label,
    category: 'conflict',
    confidence: 0.9,
    classSource: 'llm' as const,
    importanceScore: 0,
    credibilityScore: 0,
    corroborationCount: w.corroboration,
    entityCorroborationCount: 0,
    lang: 'en',
    description: '',
    isOpinion: false,
    isFeelGood: false,
    isEphemeralLiveCoverage: false,
  };
}

/** The new headline and the earlier ones, in order, from the repeat check's prompt (rewriteJudgePrompt). */
export function parseRewritePrompt(userPrompt: string): { candidate: string; earlier: string[] } {
  const parsed = /^EARLIER:\n([\s\S]*)\n\nNEW:\n(.*)$/.exec(userPrompt);
  if (!parsed) throw new Error(`unexpected repeat-check prompt: ${userPrompt}`);
  const earlier = parsed[1]!.split('\n').map((line) => line
    .replace(/^\d+\. (\((?:under an hour|\d+ hours?) earlier\) )?/, '')
    .replace(/ \[also reported as: .*\]$/, ''));
  return { candidate: parsed[2]!, earlier };
}

/** Titles are compared as the embedder sees them, so a prompt or embed input maps back to its wording. */
export const sameTitle = (a: string, b: string) => normalizeForEmbedding(a) === normalizeForEmbedding(b);

/**
 * Count the leading query texts in an embed batch. `findRewriteAnchor` sends
 * `[title, ...clauses, ...anchors]` for a compound headline, where the clauses
 * are the ones the judge reads (one clause when the rest were threats), whereas
 * `news-corroboration.mjs` always sends `[title, ...earlierTitles]`. The batch
 * is lowercased and which clauses were threats depends on case, so the count
 * is the run of leading entries that are clauses of `texts[0]`, in order.
 */
export function embedQueryCount(texts: string[]): number {
  const clauses = rewrite.compoundClauses(texts[0] ?? '').map(normalizeForEmbedding);
  let found = 0;
  for (let next = 0; 1 + found < texts.length; found++) {
    const at = clauses.indexOf(texts[1 + found], next);
    if (at < 0) break;
    next = at + 1;
  }
  return found >= 1 && texts.length > 1 + found ? 1 + found : 1;
}

// Construct unit vectors U (Q x d) and V (A x d) whose pairwise dot products
// reproduce a recorded Q x A cosine matrix S, even when multiple correlated
// anchors share high cosines (where orthogonal anchors would exceed unit norm).
function fitCosineVectors(similarities: number[][]): { queryVectors: number[][]; anchorVectors: number[][]; maxErr: number } {
  const Q = similarities.length;
  const A = similarities[0]!.length;
  const d = Q + A;
  const U = Array.from({ length: Q }, (_, q) => {
    const v = new Array<number>(d).fill(0);
    v[q] = 1;
    return v;
  });
  const V = Array.from({ length: A }, (_, a) => {
    const v = new Array<number>(d).fill(0);
    for (let q = 0; q < Q; q++) v[q] = similarities[q]![a]!;
    v[Q + a] = 0.5;
    const norm = Math.hypot(...v) || 1;
    return v.map((x) => x / norm);
  });
  const dot = (x: number[], y: number[]) => x.reduce((sum, xi, i) => sum + xi * y[i]!, 0);
  const normalize = (v: number[]) => {
    const norm = Math.hypot(...v) || 1;
    for (let i = 0; i < v.length; i++) v[i] = v[i]! / norm;
  };
  for (let iter = 0; iter < 400; iter++) {
    let maxErr = 0;
    for (let q = 0; q < Q; q++) {
      for (let a = 0; a < A; a++) {
        const err = similarities[q]![a]! - dot(U[q]!, V[a]!);
        if (Math.abs(err) > maxErr) maxErr = Math.abs(err);
        for (let k = 0; k < d; k++) {
          U[q]![k] = U[q]![k]! + 0.5 * err * V[a]![k]!;
          V[a]![k] = V[a]![k]! + 0.5 * err * U[q]![k]!;
        }
        normalize(U[q]!);
        normalize(V[a]!);
      }
    }
    if (maxErr < 1e-9) break;
  }
  let maxErr = 0;
  for (let q = 0; q < Q; q++) {
    for (let a = 0; a < A; a++) {
      maxErr = Math.max(maxErr, Math.abs(similarities[q]![a]! - dot(U[q]!, V[a]!)));
    }
  }
  return { queryVectors: U, anchorVectors: V, maxErr };
}

/**
 * The embedder and judge answering from the incident's recorded matches. The
 * embedder returns vectors whose cosine to the candidate is the recorded
 * similarity, so the retrieval floor and the shortlist cut still run. A
 * question with no record is listed in `missing` and fails that check.
 */
export function recordedMatcher(incident: Incident) {
  const missing: string[] = [];
  const find = (candidate: string, earlier: string) =>
    incident.matches?.find((m) => sameTitle(m.candidate, candidate) && sameTitle(m.earlier, earlier));
  const embed: Embed = async (texts) => {
    const queryCount = embedQueryCount(texts);
    if (queryCount === 1) {
      const vectors: number[][] = [texts.map((_, i) => (i === 0 ? 1 : 0))];
      texts.slice(1).forEach((text, i) => {
        const similarity = find(texts[0]!, text)?.similarity;
        if (similarity === undefined) {
          missing.push(`similarity of ${JSON.stringify(texts[0])} to ${JSON.stringify(text)}`);
          throw new Error('no recorded similarity');
        }
        vectors.push(texts.map((_, j) => (j === 0 ? similarity : j === i + 1 ? Math.sqrt(1 - similarity ** 2) : 0)));
      });
      return vectors;
    }
    const queries = texts.slice(0, queryCount);
    const anchors = texts.slice(queryCount);
    const matrix = queries.map((query) =>
      anchors.map((anchor) => {
        const similarity = find(query, anchor)?.similarity;
        if (similarity === undefined) {
          missing.push(`similarity of ${JSON.stringify(query)} to ${JSON.stringify(anchor)}`);
          throw new Error('no recorded similarity');
        }
        return similarity;
      }),
    );
    const { queryVectors, anchorVectors, maxErr } = fitCosineVectors(matrix);
    if (maxErr > 1e-4) {
      missing.push(`inconsistent recorded similarity matrix for ${JSON.stringify(queries[0])} (maxErr=${maxErr.toExponential(2)})`);
      throw new Error('inconsistent recorded similarity matrix');
    }
    return [...queryVectors, ...anchorVectors];
  };
  const rewriteCalls = new Map<RewriteVerdict, number>();
  const judge: Judge = async (systemPrompt, userPrompt) => {
    if (systemPrompt === rewrite.REWRITE_JUDGE_SYSTEM_PROMPT || systemPrompt === rewrite.REWRITE_COMPOUND_JUDGE_SYSTEM_PROMPT) {
      const asked = parseRewritePrompt(userPrompt);
      const record = incident.rewrites?.find((r) => sameTitle(rewrite.judgedHeadline(r.candidate), asked.candidate)
        && r.earlier.length === asked.earlier.length && r.earlier.every((t, i) => sameTitle(t, asked.earlier[i]!)));
      if (!record) {
        missing.push(`repeat verdict for ${JSON.stringify(userPrompt)}`);
        return null;
      }
      // The check asks twice at once; each call gets the next recorded reply.
      // A call past the recorded votes gets no reply, and unusedRewrites names it.
      const call = rewriteCalls.get(record) ?? 0;
      rewriteCalls.set(record, call + 1);
      return call < record.votes.length ? JSON.stringify({ same: record.votes[call] }) : null;
    }
    const pair = /^Headline A: (.*)\nHeadline B, seen \d+h earlier: (.*)$/.exec(userPrompt);
    const same = pair && systemPrompt === corroboration.JUDGE_SYSTEM_PROMPT ? find(pair[1]!, pair[2]!)?.same : undefined;
    if (typeof same !== 'boolean') {
      missing.push(`verdict for ${JSON.stringify(userPrompt)}`);
      return 'no recorded verdict';
    }
    return JSON.stringify({ same });
  };
  // Each recorded shortlist must be asked once per recorded vote: fewer calls
  // means the check stopped running there or dropped its second opinion, more
  // means it asked again.
  const unusedRewrites = () => (incident.rewrites ?? [])
    .filter((r) => rewriteCalls.get(r) !== r.votes.length)
    .map((r) => `${r.candidate} (asked ${rewriteCalls.get(r) ?? 0} times, ${r.votes.length} votes recorded)`);
  return { embed, judge, missing, unusedRewrites };
}

// Every alert rule belongs to one edition (alertRules.variant), so the replay
// asks about a realtime subscriber of the edition the event was published in.
function reachOf(event: Record<string, any>): { reaches: Reach; dropReason: string | null } {
  const rule = { variant: event.variant, sensitivity: 'critical', digestMode: 'realtime', eventTypes: [] };
  const dropReason = ruleDropReason(rule, event);
  if (dropReason === null) return { reaches: 'realtime', dropReason };
  const country = event.payload?.primaryCountryCode;
  if (country && ruleDropReason({ ...rule, countries: [country] }, event) === null) return { reaches: 'local', dropReason };
  return { reaches: 'none', dropReason };
}

interface ModeledSubscriber {
  id: string;
  rule: { variant: string; sensitivity: string; digestMode: string; eventTypes: string[]; countries?: string[] };
}

/**
 * The notification relay's repeat check (checkAlertRewrite, then
 * finishAlertRewrite) for every modeled subscriber whose rule accepts the
 * event (the edition's global subscriber plus any country-scoped subscribers
 * modeled for the incident). Returns the earlier alert the primary subscriber
 * for `reach` already had, or null when delivered.
 */
async function checkRepeat(
  event: Record<string, any>,
  now: number,
  reach: Reach,
  modeledSubscribers: ModeledSubscriber[],
  { pipeline, embed, judge, deadlineMs }: { pipeline: SortedSets['pipeline']; embed: Embed; judge: Judge; deadlineMs?: number },
): Promise<{ repeatOf: string | null; repeatCheckError: string | null }> {
  if (!rewrite.rewriteCheckApplies(event)) return { repeatOf: null, repeatCheckError: null };
  const matchingIds = modeledSubscribers
    .filter((sub) => ruleDropReason(sub.rule, event) === null)
    .map((sub) => sub.id);
  if (!matchingIds.length) return { repeatOf: null, repeatCheckError: null };
  const decision = await rewrite.findRewriteAnchor(event, { now, pipeline, embed, judge, ...(deadlineMs ? { deadlineMs } : {}) });
  const matched = rewrite.matchedAnchorId(decision, event.variant);
  const matchedCompound = matched ? null : rewrite.matchedCompoundAnchors(decision, event.variant);
  const alertedTimestamps = !decision.anchor || decision.cooldown
    ? new Map<string, number>()
    : await rewrite.usersAlertedTimestamps(decision.anchorIds ?? decision.anchor.id, matchingIds, {
      now, pipeline, mode: decision.compound ? 'all' : 'any',
    });
  const alreadyAlerted = !decision.anchor ? new Set<string>()
    : decision.cooldown ? await rewrite.usersOverClusterCooldown(decision.anchorIds ?? [], matchingIds, { now, pipeline })
    : new Set(alertedTimestamps.keys());
  if (matched) await rewrite.mergeStoryCoverage(event, matched, pipeline);
  const repeatCheckError = decision.error ?? null;
  const reached = matchingIds.filter((id) => !alreadyAlerted.has(id));
  const splitSkipped = !matched && !matchedCompound && !decision.cooldown ? alertedTimestamps : null;
  const exactOnlySkipped = matchedCompound ? alertedTimestamps : null;
  const shouldRecord = reached.length > 0 || Boolean(matchedCompound && exactOnlySkipped && exactOnlySkipped.size > 0);
  await Promise.all([
    shouldRecord
      ? rewrite.recordAlertAnchor(event, reached, {
        now, pipeline, matchedAnchorId: matched, matchedAnchorTitle: decision.anchor?.title ?? null,
        matchedAnchors: matchedCompound,
        dedupedUserTimestamps: splitSkipped,
        exactOnlyUserTimestamps: exactOnlySkipped,
      })
      : Promise.resolve(false),
    matched && (reached.length > 0 || alreadyAlerted.size > 0) ? rewrite.recordSuppressedAlias(event, matched, { now, pipeline }) : Promise.resolve(false),
  ]);
  const country = event.payload?.primaryCountryCode;
  const primarySub = reach === 'realtime'
    ? `replay-subscriber:${event.variant}`
    : `replay-local-subscriber:${event.variant}:${country}`;
  if (alreadyAlerted.has(primarySub)) return { repeatOf: decision.anchor!.title, repeatCheckError };
  return { repeatOf: null, repeatCheckError };
}

/**
 * `deadlineMs` overrides the production check deadline, for a recording run
 * against the real models. `log` receives the corroboration module's lines.
 */
export async function replayIncident(
  incident: Incident,
  { embed, judge, deadlineMs, log = () => {} }: { embed: Embed; judge: Judge; deadlineMs?: number; log?: (line: string) => void },
): Promise<Replayed[]> {
  const store = new SortedSets();
  const bound = {
    recordSightings: (sightings: unknown, opts = {}) => corroboration.recordSightings(sightings, { ...opts, pipeline: store.pipeline, log }),
    crossWordingFamilies: (candidates: unknown, opts = {}) => corroboration.crossWordingFamilies(candidates, {
      ...opts, ...(deadlineMs ? { deadlineMs } : {}), pipeline: store.pipeline, embed, judge, log,
    }),
  };
  const relay = loadRelay(store, bound);
  const rewriteOpts = { pipeline: store.pipeline, embed, judge, ...(deadlineMs ? { deadlineMs } : {}) };
  const ordered = [...incident.wordings].sort((a, b) => Date.parse(a.seenAt) - Date.parse(b.seenAt));
  // Register each edition's global subscriber plus one country-scoped
  // subscriber for every primary country that appears in that edition's
  // wordings, so global alerts record receipts for country-scoped rules too
  // (matching scripts/notification-relay.cjs eventMatchesDeliveryScope).
  const subscribersByVariant = new Map<string, ModeledSubscriber[]>();
  const countriesByVariant = new Map<string, Set<string>>();
  for (const w of ordered) {
    if (!countriesByVariant.has(w.variant)) countriesByVariant.set(w.variant, new Set());
    const cc = relay.primaryCountryCodeFor(w.title);
    if (cc) countriesByVariant.get(w.variant)!.add(cc);
  }
  for (const [variant, countries] of countriesByVariant) {
    const baseRule = { variant, sensitivity: 'critical', digestMode: 'realtime', eventTypes: [] };
    subscribersByVariant.set(variant, [
      { id: `replay-subscriber:${variant}`, rule: baseRule },
      ...[...countries].map((country) => ({
        id: `replay-local-subscriber:${variant}:${country}`,
        rule: { ...baseRule, countries: [country] },
      })),
    ]);
  }
  const built: ReturnType<typeof parsedItem>[] = [];
  const results: Replayed[] = [];
  for (const wording of ordered) {
    const at = Date.parse(wording.seenAt);
    const clock = mock.method(Date, 'now', () => at);
    const fetchMock = mock.method(globalThis, 'fetch', async (url: unknown, init?: { body?: string }) => {
      if (!String(url).startsWith('https://redis.invalid/')) throw new Error(`replay made a network call: ${String(url)}`);
      return Response.json(await store.pipeline(JSON.parse(init?.body ?? '[]')));
    });
    try {
      const item = parsedItem(wording);
      built.push(item);
      // The digest build that served this copy also saw every earlier wording.
      await digest.recordPublisherCoverage(built, [item], at, Infinity);
      fetchMock.mock.restore();
      const firstSeen = wording.firstSeen ? Date.parse(wording.firstSeen) : 0;
      const served = toProtoItem(item as never, firstSeen ? { firstSeen, mentionCount: 1, sourceCount: 1, phase: 'STORY_PHASE_BREAKING' } as never : undefined);
      const allTitles = buildClassifyCandidateMap({ categories: { replay: { items: [served] } } }, [], wording.variant, at, 6 * 3_600_000, undefined, []);
      const loggedInputsScore = relay.relayComputeImportanceScore(wording.label, wording.source, wording.corroboration, Date.parse(wording.publishedAt), {
        title: wording.title, classSource: 'llm', entityCorroborationCount: 0,
      });
      relay.newClassifyCycle();
      const observed = await relay.readObservedPublishers([wording.title]);
      const crossWording = await relay.crossWordingFamilies([wording.title], new Map([[0, wording.label]]), allTitles, observed);
      relay.published.length = 0;
      relay.publishAlert(allTitles, wording.variant, at)(wording.title, wording.label, 'conflict', {
        observed: observed.get(wording.title), crossWording: crossWording.get(wording.title),
      });
      const event = relay.published[0];
      const reach = event ? reachOf(event) : { reaches: 'none' as const, dropReason: 'unpublished' };
      const repeat = reach.reaches === 'realtime' || reach.reaches === 'local'
        ? await checkRepeat(event!, at, reach.reaches, subscribersByVariant.get(event!.variant) ?? [], rewriteOpts)
        : { repeatOf: null, repeatCheckError: null };
      results.push({
        wording,
        loggedInputsScore,
        published: Boolean(event),
        score: event?.payload.importanceScore ?? null,
        observedFamilies: [...(observed.get(wording.title) ?? [])],
        corroboratedBy: [...(event?.payload.corroboratedBy ?? [])],
        ...reach,
        ...repeat,
      });
    } finally {
      fetchMock.mock.restore();
      clock.mock.restore();
    }
  }
  return results;
}

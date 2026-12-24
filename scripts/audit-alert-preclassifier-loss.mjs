#!/usr/bin/env node
/**
 * Critical stories the breaking wires and tier-1 feeds carried that the
 * alert pipeline never saw (#11492). Runs under tsx because it uses the
 * server's classifiers:
 *
 *   npx tsx scripts/audit-alert-preclassifier-loss.mjs --date 2026-11-28
 *   npx tsx scripts/audit-alert-preclassifier-loss.mjs --date 2026-11-28 --store /tmp/reference.json
 *   npx tsx scripts/audit-alert-preclassifier-loss.mjs --date 2026-11-28 --no-llm   # keyword floor only
 *   npx tsx scripts/audit-alert-preclassifier-loss.mjs --date 2026-11-29 --unsettled   # early check before the 36 h settle
 *
 * Reads the day's reference records (scripts/record-alert-reference-feeds.mjs),
 * then everything the pipeline saw: story:track:v1 and story:alias:v1 for each
 * copy, the headline history the digest served, and shadow:score-log:v5.
 * Whether the pipeline saw a wording is decided per wording; the unseen ones
 * are grouped into lost stories. A wording the relay could never alert on
 * (isOtherLanguageCandidate in digest-stale-gate.cjs: a feed tagged with
 * another language, or a headline that reads as one) is counted in its own
 * lane and never as a lost critical story. Records the digest drops on purpose before
 * any cap (attribution-only titles, quote and section pages) are left out.
 * Prints the wording and lost story counts, each lost critical story with the
 * gate that dropped it, capture gaps, and per feed a lower bound on the cap
 * that would have kept the critical stories the per-feed cap lost.
 *
 * A day can be audited 36 hours after it ends: the recorder keeps items
 * published in the last 36 hours and files each under its publication day, so
 * copies dated on the day keep arriving until then.
 *
 * A lost story's severity is the shared LLM label when the relay classified
 * any copy, else a fresh classify-event verdict on one copy per lost story,
 * else the keyword level. Fresh verdicts also cover wordings seen only by a
 * fuzzy match, and up to 150 of the day's relay-critical headlines to show how
 * often classify-event agrees with the relay. The fresh verdict is the only write this command
 * makes: classifyEvent keys it with buildClassifyCacheKey(title, { callerTitle: true }),
 * the `classify:sebuf:v6:caller:` namespace, and an anonymous request adds no
 * routing suffix, so it never reads or writes the shared rows the digest and
 * the relay alert from. Without LLM keys, or when a call fails, that story
 * falls back to the keyword level and the count of fallbacks is printed.
 * See scripts/lib/alert-preclassifier-loss.mjs.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { loadEnvFile } from './_env-file.mjs';
import { auditableFrom, auditLoss, auditCriticalReferences, keywordRecall, withoutDigestDroppedPages } from './lib/alert-preclassifier-loss.mjs';
import { createGoogleNewsTransport } from './lib/google-news-article-link.cjs';
import {
  MAX_CAPTURE_GAP_MS,
  MAX_GOOGLE_GAP_MS,
  auditSummary,
  summaryKey,
  validateSummaryForDay,
} from './lib/alert-preclassifier-summary.mts';
import { REFERENCE_RUNS_KEY, referenceDayKey, titleHash } from './lib/alert-reference-capture.mjs';
import { classifyByKeyword } from '../server/worldmonitor/news/v1/_classifier.ts';
import { buildClassifyCacheKey } from '../server/worldmonitor/intelligence/v1/_shared.ts';
import { classifyEvent } from '../server/worldmonitor/intelligence/v1/classify-event.ts';
import { __testing__ as digest } from '../server/worldmonitor/news/v1/list-feed-digest.ts';

const { isOtherLanguageCandidate, poolClassifiedDayKey } = createRequire(import.meta.url)('./lib/digest-stale-gate.cjs');

const SCORE_LOG_KEY = 'shadow:score-log:v5';
const DAY_MS = 24 * 60 * 60 * 1000;
// The score log and story:track keep 7 days.
const RETENTION_DAYS = 7;
const MAX_PIPELINE_COMMANDS = 500;
const LLM_CONCURRENCY = 4;
const RECALL_SAMPLE = 150;
const USAGE = 'usage: audit-alert-preclassifier-loss.mjs --date YYYY-MM-DD [--store <file.json>] [--summary <file.json>] [--unsettled] [--no-llm]';

function parseArgs(argv) {
  const args = { llm: true };
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split(/=(.*)/s);
    if (flag === '--no-llm' && inline === undefined) args.llm = false;
    else if (flag === '--unsettled' && inline === undefined) args.unsettled = true;
    else if (flag === '--date' || flag === '--store' || flag === '--summary') {
      const value = inline ?? argv[++i];
      if (!value || value.startsWith('--')) throw new Error(`${flag} needs a value\n${USAGE}`);
      args[flag.slice(2)] = value;
    } else throw new Error(USAGE);
  }
  const { date, store = null, summary = null, llm, unsettled = false } = args;
  const from = Date.parse(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '') || !Number.isFinite(from) || new Date(from).toISOString().slice(0, 10) !== date) {
    throw new Error('--date needs a real YYYY-MM-DD day');
  }
  if (from < Date.now() - RETENTION_DAYS * DAY_MS) throw new Error(`--date ${date} is older than the score log's ${RETENTION_DAYS}-day retention`);
  if (!unsettled && auditableFrom(date) > Date.now()) throw new Error(`--date ${date} can be audited from ${new Date(auditableFrom(date)).toISOString()}, 36 hours after it ends, when its late copies have arrived`);
  if (!unsettled && from + DAY_MS > Date.now()) throw new Error(`--date ${date} has not ended yet`);
  return { day: date, from, store, summary, llm, unsettled };
}

function redisClient() {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Missing UPSTASH_REDIS_REST_URL or UPSTASH_REDIS_REST_TOKEN');
  return async (commands) => {
    const results = [];
    for (let i = 0; i < commands.length; i += MAX_PIPELINE_COMMANDS) {
      const res = await fetch(`${url}/pipeline`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'worldmonitor-alert-preclassifier-audit/1.0' },
        body: JSON.stringify(commands.slice(i, i + MAX_PIPELINE_COMMANDS)),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`Redis pipeline: HTTP ${res.status}`);
      for (const row of await res.json()) {
        if (row?.error) throw new Error(row.error);
        results.push(row.result);
      }
    }
    return results;
  };
}

const parseJson = (raw) => {
  if (typeof raw !== 'string') return null;
  try { return JSON.parse(raw); } catch { return null; }
};

async function scanKeys(redis, pattern) {
  const keys = [];
  let cursor = '0';
  do {
    const [[next, batch]] = await redis([['SCAN', cursor, 'MATCH', pattern, 'COUNT', '1000']]);
    cursor = next;
    keys.push(...batch);
  } while (cursor !== '0');
  return keys;
}

async function readReference(redis, day, store) {
  if (store) {
    if (!existsSync(store)) throw new Error(`--store ${store} does not exist`);
    const data = JSON.parse(readFileSync(store, 'utf8'));
    return { records: Object.values(data.records?.[day] ?? {}), runs: data.runs ?? [] };
  }
  const [values, runMembers] = await redis([['HVALS', referenceDayKey(day)], ['ZRANGE', REFERENCE_RUNS_KEY, '0', '-1']]);
  const records = values.map(parseJson).filter(Boolean);
  return { records, runs: runMembers.map(parseJson).filter(Boolean) };
}

async function readPipelineTitles(redis, day, from) {
  // Up to the settle: a copy captured late may have been scored late too.
  const [scoreMembers] = await redis([['ZRANGEBYSCORE', SCORE_LOG_KEY, String(from - DAY_MS), `(${auditableFrom(day)}`]]);
  const scoreRows = scoreMembers.map(parseJson).filter((r) => r?.title);
  // The relay queued only candidates that passed its English gate; the check
  // repeats it for rows from other sources.
  const scored = scoreRows.map((r) => ({ title: r.title, origin: 'scored', english: !isOtherLanguageCandidate(r.source ?? '', r.title) }));
  // History is keyed by the day a headline was served and stores only the
  // last-served time, so a title first served after the settle still counts
  // as seen: it reached the pipeline, which is what the loss count asks.
  // A rerun later on can therefore report fewer losses than one at the settle.
  const laterDays = [1, 2].map((n) => new Date(from + n * DAY_MS).toISOString().slice(0, 10));
  const buckets = [];
  for (const d of [day, ...laterDays]) buckets.push(...await scanKeys(redis, `news:headline-history:v1:*:${d}`));
  const served = [];
  for (let i = 0; i < buckets.length; i += 50) {
    const batch = buckets.slice(i, i + 50);
    (await redis(batch.map((key) => ['HVALS', key]))).forEach((values, j) => {
      // Keys are news:headline-history:v1:<edition>:<lang>:<day> (_headline-history.ts).
      const english = batch[j].split(':')[4] === 'en';
      // buildHeadlineHistoryWrite stores the title as `t`.
      for (const entry of (values ?? []).map(parseJson)) if (typeof entry?.t === 'string' && entry.t) served.push({ title: entry.t, origin: 'served', english });
    });
  }
  if (buckets.length > 0 && served.length === 0) throw new Error(`${buckets.length} headline-history buckets but no readable entry; has buildHeadlineHistoryWrite's value shape changed?`);
  // Alert-pool headlines classified by the relay (#11492): read across
  // [day-1 .. day+2] so a headline classified around UTC midnight or from the
  // 36-hour settle window is still counted as having reached the classifier.
  const poolDays = [-1, 0, 1, 2].map((n) => new Date(from + n * DAY_MS).toISOString().slice(0, 10));
  const poolRows = await redis(poolDays.map((d) => ['HVALS', poolClassifiedDayKey(d)]));
  const pool = [];
  const poolLabels = new Map();
  const levelRank = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };
  for (const values of poolRows) {
    for (const entry of (values ?? []).map(parseJson)) {
      if (typeof entry?.t !== 'string' || !entry.t) continue;
      pool.push({ title: entry.t, origin: 'pool', english: !isOtherLanguageCandidate('', entry.t) });
      if (typeof entry.l === 'string' && Object.prototype.hasOwnProperty.call(levelRank, entry.l)) {
        const prev = poolLabels.get(entry.t);
        if (!prev || levelRank[entry.l] > levelRank[prev]) poolLabels.set(entry.t, entry.l);
      }
    }
  }
  const dayRows = scoreRows.filter((r) => r.ts >= from && r.ts < from + DAY_MS && (r.eventType === undefined || r.eventType === 'rss_alert'));
  return { titles: [...served, ...scored, ...pool], served: served.length, scored: scored.length, pool: pool.length, poolLabels, buckets: buckets.length, dayRows };
}

async function readTrackedHashes(redis, records) {
  const hashes = [...new Set(records.map((r) => titleHash(r.title)))];
  const results = await redis(hashes.flatMap((h) => [['EXISTS', `story:track:v1:${h}`], ['EXISTS', `story:alias:v1:${h}`]]));
  return new Set(hashes.filter((_, i) => results[2 * i] === 1 || results[2 * i + 1] === 1));
}

/** Each headline's shared LLM label (the relay's) and keyword level. */
async function readLabels(redis, records, poolLabels = new Map()) {
  const variantByTitle = new Map();
  for (const r of records) if (!variantByTitle.has(r.title)) variantByTitle.set(r.title, r.editions?.length === 1 && r.editions[0] === 'tech' ? 'tech' : 'full');
  const titles = [...variantByTitle.keys()];
  const keys = await Promise.all(titles.map((title) => buildClassifyCacheKey(title)));
  const cached = await redis(keys.map((key) => ['GET', key]));
  return new Map(titles.map((title, i) => {
    const hit = parseJson(cached[i]);
    return [title, {
      cached: (typeof hit?.level === 'string' && typeof hit?.category === 'string' ? hit.level : null) ?? poolLabels.get(title) ?? null,
      keyword: classifyByKeyword(title, variantByTitle.get(title)).level,
    }];
  }));
}

// llm.ts providers: OpenRouter, Ollama, or a generic OpenAI-compatible endpoint.
const llmConfigured = () => Boolean(process.env.OPENROUTER_API_KEY || process.env.OLLAMA_API_URL || (process.env.LLM_API_URL && process.env.LLM_API_KEY));

/** Fresh classify-event levels for the given titles; a failed call is left out. */
async function classifyFresh(titles) {
  const levels = new Map();
  const queue = [...titles];
  async function worker() {
    for (let title = queue.shift(); title !== undefined; title = queue.shift()) {
      try {
        const ctx = { request: new Request('https://audit.local/'), pathParams: {}, headers: {} };
        const { classification } = await classifyEvent(ctx, { title });
        if (classification?.subcategory) levels.set(title, classification.subcategory);
      } catch {
        // Counted as a fallback by the caller.
      }
    }
  }
  await Promise.all(Array.from({ length: LLM_CONCURRENCY }, worker));
  return levels;
}

const iso = (ms) => (ms ? new Date(ms).toISOString().slice(11, 16) : '--:--');
const minutes = (ms) => `${Math.round(ms / 60_000)} min`;

async function main() {
  const { day, from, store, summary, llm, unsettled } = parseArgs(process.argv.slice(2));
  loadEnvFile(import.meta.url);
  // Taken before the first read: an --unsettled run that crosses the settle time still missed late copies.
  const settled = auditableFrom(day) <= Date.now();
  const redis = redisClient();

  const reference = await readReference(redis, day, store);
  const { records, excluded } = withoutDigestDroppedPages(reference.records, digest);
  const { runs } = reference;
  const pipelineTitles = await readPipelineTitles(redis, day, from);
  const trackedHashes = await readTrackedHashes(redis, records);
  const labels = await readLabels(redis, records, pipelineTitles.poolLabels);
  const input = {
    records, runs, day, pipeline: { trackedHashes, titles: pipelineTitles.titles }, labels: (title) => labels.get(title),
    // The item's source is its feed name, which the record keeps as `feed`.
    alertable: (copy) => !isOtherLanguageCandidate(copy.feed, copy.title),
    observedAt: Date.now(),
  };
  const { classifyTitles } = auditLoss(input);
  const llmReady = llm && llmConfigured();
  const llmLevels = llmReady ? await classifyFresh(classifyTitles) : new Map();
  const [prior] = await redis([['GET', summaryKey(day)]]);
  const audit = await auditCriticalReferences({ ...input, llmLevels }, createGoogleNewsTransport({ fetchImpl: fetch }),
    validateSummaryForDay(parseJson(prior), day));
  const fallbacks = llm ? classifyTitles.filter((title) => !llmLevels.has(title)).length : 0;
  const relayCritical = [...new Set(pipelineTitles.dayRows.filter((r) => r.severity === 'critical').map((r) => r.title))];
  const recallSample = relayCritical.slice(0, RECALL_SAMPLE);
  const recallLevels = llmReady ? await classifyFresh(recallSample) : new Map();

  const { counts, coverage } = audit;
  if (unsettled && auditableFrom(day) > Date.now()) console.log(`WARNING: --unsettled: copies dated ${day} may still arrive until 36 hours after it ends.`);
  if (from + DAY_MS > Date.now()) console.log(`WARNING: --unsettled: ${day} has not ended; counts and coverage stop at ${new Date().toISOString().slice(11, 16)} UTC.`);
  const { referenceStories } = audit;
  console.log(`${day}: ${referenceStories.alertable} reference stories the relay could alert on (${referenceStories.all} counting wordings it could not), ${counts.alertable.lost} lost before the classifier, ${counts.alertable.lostCritical} of them critical`);
  console.log(`  ${records.length} reference copies (${excluded.length} more left out: pages the digest drops before any cap); pipeline saw ${trackedHashes.size} tracked copy hashes, ${pipelineTitles.served} served headlines (${pipelineTitles.buckets} history buckets), ${pipelineTitles.scored} scored rows, ${pipelineTitles.pool} pool-classified headlines`);
  console.log('\n            ------------- wordings -------------  ------- lost stories -------');
  console.log('            total  seen-exact  seen-fuzzy  unseen  stories  critical  high');
  const pad = (n, w) => String(n).padStart(w);
  for (const [label, c] of [['alertable', counts.alertable], ['not alert', counts.notAlertable], ['all', counts.all]]) {
    console.log(`  ${label.padEnd(9)} ${pad(c.wordings, 5)}  ${pad(c.seenExact, 10)}  ${pad(c.seenFuzzy, 10)}  ${pad(c.unseen, 6)}  ${pad(c.lost, 7)}  ${pad(c.lostCritical, 8)}  ${pad(c.lostHigh, 4)}`);
  }
  if (audit.largestLost) console.log(`  Largest lost story: ${audit.largestLost.wordings} wording${audit.largestLost.wordings === 1 ? '' : 's'} ("${audit.largestLost.title}")`);
  const recall = keywordRecall(pipelineTitles.dayRows, (title) => classifyByKeyword(title, 'full').level);
  const bySource = Object.entries(audit.lostCriticalBySource).map(([source, n]) => `${source}=${n}`).join(', ') || 'none';
  console.log(`  Lost critical by verdict source: ${bySource}. Severity is the shared LLM label, else a fresh classify-event verdict, else keyword.`);
  if (!llm) console.log(`  --no-llm: lost stories without a shared label use the keyword level only.`);
  else if (!llmReady) console.log(`  WARNING: no LLM provider key set; all ${classifyTitles.length} alertable unseen or fuzzy-seen wordings fell back to the keyword level.`);
  else console.log(`  Fresh verdicts: ${llmLevels.size} of ${classifyTitles.length} alertable unseen or fuzzy-seen wordings; ${fallbacks} fell back to the keyword level after a failed call.`);
  if (llmReady) {
    const levels = [...recallLevels.values()];
    const sampled = relayCritical.length > recallSample.length ? ` (first ${recallSample.length} of ${relayCritical.length})` : '';
    console.log(`  classify-event called ${levels.filter((l) => l === 'critical').length} of the day's ${recallSample.length} relay-critical headlines${sampled} critical (${levels.filter((l) => l === 'high').length} high, ${recallSample.length - levels.length} failed calls).`);
  }
  console.log(`  The keyword classifier called ${recall.keywordCritical} of the day's ${recall.critical} relay-critical headlines critical; a keyword-only count is a floor.`);
  console.log('  Fuzzy stems do not cross languages: an English wording does not match a German one of the same story.');
  console.log(`\nLost stories by gate: ${Object.entries(audit.gates).map(([gate, n]) => `${gate}=${n}`).join(', ') || 'none'}`);
  console.log(`Lost stories the relay could not alert on: ${Object.entries(audit.notAlertGates).map(([gate, n]) => `${gate}=${n}`).join(', ') || 'none'}`);

  console.log(`\nExcluded retrospective wordings: ${audit.retrospectives.length}`);
  for (const title of audit.retrospectives) console.log(`  ${title}`);
  if (audit.pendingRetrospectives) {
    console.log(`Provisional losses: ${audit.pendingRetrospectives} critical wordings need Google News verification (lookup failed or budget exhausted).`);
    console.log('Hold cap changes for the entire window. Older digests may show this day as missing and still suggest caps from other days.');
  }
  console.log(`\nLost critical stories: ${audit.lostCritical.length}`);
  for (const s of audit.lostCritical) {
    console.log(`  ${iso(s.firstSeenAt)}  ${s.title}`);
    console.log(`    gate=${s.gate} (${s.state})  feeds=${s.feeds.join(', ')}  digest_rank=${s.rank ?? 'unknown'}  class=${s.classSource}${s.classifiedTitle !== s.title ? `  classified="${s.classifiedTitle}"` : ''}`);
  }
  if (audit.lostCritical.some((s) => s.gate === 'parse_gate')) {
    console.log('  parse_gate also covers an item the upstream did not serve the digest; Google News searches return different lists per request.');
  }

  console.log(`\nCritical alertable wordings seen only by a fuzzy match: ${audit.fuzzyCritical.length}`);
  for (const s of audit.fuzzyCritical) console.log(`  ${s.title}\n    ~ [${s.matched.origin}] ${s.matched.title}  class=${s.classSource}`);

  console.log(`\nCoverage: ${coverage.runs} capture runs, largest gap ${minutes(coverage.largestGapMs)}, first run ${iso(coverage.firstRunAt)}`);
  console.log(`  Google News searches captured in ${coverage.googleRuns} runs (every 30-40 min by schedule), largest gap ${minutes(coverage.googleLargestGapMs)}; ${coverage.googlePartialRuns} partial batches (a 429/503 mid-batch or under 90% of searches answered) not counted; held off by a backoff in ${coverage.googleBackoffRuns} runs; budget-limited in ${coverage.googleBudgetExceededRuns} runs; through the proxy in ${coverage.googleProxyRuns} runs`);
  if (coverage.googleLargestGapMs > MAX_GOOGLE_GAP_MS) console.log(`  WARNING: a ${minutes(coverage.googleLargestGapMs)} gap between Google captures; search results that rotated out inside it are not counted.`);
  if (coverage.partial) console.log('  WARNING: capture started late or never ran this day; counts cover only part of it.');
  if (coverage.largestGapMs > MAX_CAPTURE_GAP_MS) console.log(`  WARNING: a ${minutes(coverage.largestGapMs)} gap between captures; stories published and dropped inside it are not counted.`);
  console.log(`  ${coverage.empty.fetches} fetches from ${coverage.empty.feeds} feeds returned no item (a search with no result that day, or a page that changed)`);
  for (const f of coverage.feedFailures.slice(0, 15)) console.log(`  recorder fetch failed: ${f.feed} in ${f.runs} of ${coverage.runs} runs`);

  if (audit.pendingRetrospectives) {
    console.log(`Cap estimates withheld. Rerun alert-preclassifier-audit via workflow_dispatch for ${day} to resume Google News verification.`);
  } else {
    console.log('\nPer-feed cap that would have kept every critical story the feed cap lost (current 5):');
    console.log('  A lower bound: digest ranks come from country rows, which leave out items a parse gate dropped.');
    if (audit.capNeed.length === 0) console.log('  none needed');
    for (const n of audit.capNeed) console.log(`  ${n.feed}: ${n.cap === null ? 'unknown' : `at least ${n.cap}`} (${n.stories} stories${n.unranked ? `, ${n.unranked} with no digest rank` : ''})`);
  }

  if (summary) {
    const classifier = { llm, ready: llmReady, verdicts: llmLevels.size, wanted: classifyTitles.length, fallbacks };
    writeFileSync(summary, `${JSON.stringify(auditSummary(day, audit, classifier, settled))}\n`);
  }
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});

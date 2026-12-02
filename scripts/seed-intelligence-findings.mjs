#!/usr/bin/env node
/**
 * Intelligence findings (#11687): runs the dashboard's source convergence,
 * intel triangulation and news velocity spike detectors
 * (shared/correlation-findings-core.js) over each edition's server news
 * digest, and queues one `intelligence_finding` event per new finding on
 * wm:events:queue. The notification relay delivers it to every rule that
 * opted in, on every channel the rule lists, whether or not a dashboard tab
 * is open.
 *
 * A finding's id is its type, its subject (the story cluster, or the topic)
 * and a 6-hour bucket, so the same story is announced once per bucket however
 * often the seeder runs; the seen claim per id makes a rerun publish nothing.
 */

import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

import { getRedisCredentials, loadEnvFile, redisCommand, runSeed } from './_seed-utils.mjs';
import { unwrapEnvelope } from './_seed-envelope-source.mjs';
import { digestNewsItems } from './seed-market-alert-ledger.mjs';
import {
  detectConvergence,
  detectTriangulation,
  detectVelocitySpikes,
  updateTopicVelocityHistory,
} from './shared/correlation-findings-core.js';
import { extractTopics } from './shared/market-alert-core.js';
import { clusterNewsCore } from './shared/news-clustering-core.js';

loadEnvFile(import.meta.url);

const require = createRequire(import.meta.url);
const SOURCE_TIERS = require('./shared/source-tiers.json');
const SOURCE_TYPES = require('./shared/source-types.json');
const EDITIONS = require('./shared/news-digest-editions.json');

export const INTELLIGENCE_FINDING_EVENT_TYPE = 'intelligence_finding';
export const FINDINGS_KEY = 'correlation:findings:v1';
export const SEEN_KEY_PREFIX = 'correlation:findings:seen:v1';
export const TOPIC_HISTORY_KEY_PREFIX = 'correlation:findings:topic-history:v1';
export const ACTIVATION_KEY = 'seed-activated:correlation:findings';
export const EVENTS_QUEUE_KEY = 'wm:events:queue';
export const FINDING_BUCKET_MS = 6 * 60 * 60 * 1000;
// Outlives the bucket the id was minted in, so a late rerun cannot republish it.
const SEEN_TTL_SECONDS = 2 * 24 * 60 * 60;
const TOPIC_HISTORY_TTL_SECONDS = 8 * 24 * 60 * 60;
const FINDINGS_TTL_SECONDS = 60 * 60;
const DIGEST_MAX_AGE_MS = 60 * 60 * 1000;
const FINDING_SOURCE = 'WorldMonitor correlation engine';

const sourceTierFor = (source) => (Number.isFinite(SOURCE_TIERS[source]) ? SOURCE_TIERS[source] : 4);
const sourceTypeFor = (source) => (Object.prototype.hasOwnProperty.call(SOURCE_TYPES, source) ? SOURCE_TYPES[source] : 'unknown');

const digestKeyFor = (edition) => `news:digest:v1:${edition}:en`;
const topicHistoryKeyFor = (edition) => `${TOPIC_HISTORY_KEY_PREFIX}:${edition}`;
// The seen claim includes severity so a finding that strengthens to critical
// inside its bucket reaches critical-only rules; the relay's per-user
// coalesceKey dedup stops a second send to anyone who already got it.
export const seenKeyFor = (edition, findingId, severity) => `${SEEN_KEY_PREFIX}:${edition}:${findingId}:${severity}`;
// Maps one article of a story to the finding already raised for it, so the
// story keeps its finding when the digest drops its oldest article (which
// renames the cluster).
const memberKeyFor = (edition, type, link, nowMs) =>
  `${SEEN_KEY_PREFIX}:${edition}:member:${type}:${Math.floor(nowMs / FINDING_BUCKET_MS)}:${createHash('sha256').update(link).digest('hex').slice(0, 24)}`;

export function findingIdFor(type, subject, nowMs) {
  const bucket = Math.floor(nowMs / FINDING_BUCKET_MS);
  return createHash('sha256').update(`${type}|${subject}|${bucket}`).digest('hex').slice(0, 24);
}

/** Realtime rules only take critical events, so only the strongest findings reach them. */
export function severityForConfidence(confidence) {
  if (confidence >= 0.9) return 'critical';
  if (confidence >= 0.75) return 'high';
  return 'medium';
}

export function freshDigest(raw, nowMs) {
  if (raw == null) return null;
  const { _seed, data } = unwrapEnvelope(raw);
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const generatedAt = Date.parse(data.generatedAt);
  const at = Number.isFinite(generatedAt) ? generatedAt : _seed?.fetchedAt;
  return Number.isFinite(at) && nowMs - at <= DIGEST_MAX_AGE_MS ? data : null;
}

export function parseTopicHistory(raw) {
  const history = new Map();
  let value = raw;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return history; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return history;
  for (const [topic, points] of Object.entries(value)) {
    if (!Array.isArray(points)) continue;
    history.set(topic, points
      .filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]))
      .map(([timestamp, velocity]) => ({ timestamp, velocity })));
  }
  return history;
}

/** A topic with no coverage in its window has a zero baseline either way, so it is not stored. */
export function serializeTopicHistory(history) {
  const out = {};
  for (const [topic, points] of history) {
    if (points.some((p) => p.velocity > 0)) out[topic] = points.map((p) => [p.timestamp, p.velocity]);
  }
  return out;
}

function finding(signal, subject, edition, nowMs, link, memberLinks = []) {
  const findingId = findingIdFor(signal.type, subject, nowMs);
  return {
    findingId,
    findingType: signal.type,
    edition,
    title: signal.title,
    description: signal.description,
    confidence: Math.round(signal.confidence * 100) / 100,
    severity: severityForConfidence(signal.confidence),
    relatedTopics: signal.data?.relatedTopics ?? [],
    ...(link ? { link } : {}),
    memberLinks,
    detectedAt: nowMs,
  };
}

/**
 * The findings one edition's digest raises this tick, and the topic history
 * to store for the next. Each cluster is checked on its own so a finding
 * keeps the cluster it is about.
 */
export function detectEditionFindings({ edition, digest, previousHistory, nowMs }) {
  const items = digestNewsItems(digest);
  const clusters = clusterNewsCore(items, sourceTierFor);
  const notSeen = () => false;
  const noop = () => {};
  const findings = [];
  for (const cluster of clusters) {
    const signals = [
      ...detectConvergence([cluster], sourceTypeFor, notSeen, noop, nowMs),
      ...detectTriangulation([cluster], sourceTypeFor, notSeen, noop, nowMs),
    ];
    const memberLinks = [...new Set(cluster.allItems.map((item) => item.link).filter(Boolean))];
    for (const signal of signals) findings.push(finding(signal, cluster.id, edition, nowMs, cluster.primaryLink, memberLinks));
  }
  const newsTopics = extractTopics(clusters);
  for (const signal of detectVelocitySpikes(newsTopics, previousHistory, notSeen, noop, nowMs)) {
    findings.push(finding(signal, signal.data.relatedTopics[0], edition, nowMs));
  }
  return { findings, history: updateTopicVelocityHistory(previousHistory, newsTopics, nowMs), clusters: clusters.length };
}

/** The relay event: no userId, so every opted-in rule for the edition is considered. */
export function findingEvent(f) {
  return {
    eventType: INTELLIGENCE_FINDING_EVENT_TYPE,
    severity: f.severity,
    variant: f.edition,
    publishedAt: f.detectedAt,
    payload: {
      title: `${f.title}: ${f.description}`,
      description: f.description,
      source: FINDING_SOURCE,
      findingId: f.findingId,
      findingType: f.findingType,
      confidence: f.confidence,
      coalesceKey: f.findingId,
      ...(f.link ? { link: f.link } : {}),
    },
  };
}

/**
 * Gives each story the finding id an earlier tick gave most of its articles,
 * so regrouped clusters keep their alerts. Each earlier id goes to one story,
 * the one sharing the most articles with it (its own id wins a tie). A story
 * whose own id went to another story is new and gets a fresh id, so a story
 * that split in two keeps one alert per half.
 */
async function assignStoryFindingIds(findings, redis) {
  const stories = findings.filter((f) => f.memberLinks?.length);
  const scope = (f, id) => `${f.edition}|${f.findingType}|${id}`;
  const votes = [];
  for (const f of stories) {
    const counts = new Map();
    for (const link of f.memberLinks) {
      const earlier = await redis(['GET', memberKeyFor(f.edition, f.findingType, link, f.detectedAt)]);
      if (typeof earlier === 'string' && earlier) counts.set(earlier, (counts.get(earlier) ?? 0) + 1);
    }
    for (const [id, count] of counts) votes.push({ f, id, count, own: id === f.findingId });
  }
  votes.sort((a, b) => b.count - a.count || Number(b.own) - Number(a.own));
  const assigned = new Set();
  const settled = new Set();
  for (const { f, id } of votes) {
    if (settled.has(f) || assigned.has(scope(f, id))) continue;
    f.findingId = id;
    assigned.add(scope(f, id));
    settled.add(f);
  }
  for (const f of stories) {
    if (settled.has(f)) continue;
    if (assigned.has(scope(f, f.findingId))) {
      f.findingId = createHash('sha256').update(`${f.findingId}|split|${f.memberLinks[0]}`).digest('hex').slice(0, 24);
    }
    assigned.add(scope(f, f.findingId));
  }
  for (const f of stories) {
    for (const link of f.memberLinks) {
      await redis(['SET', memberKeyFor(f.edition, f.findingType, link, f.detectedAt), f.findingId, 'EX', SEEN_TTL_SECONDS]);
    }
  }
}

/**
 * Claims each finding's seen key and queues the claimed ones. A failed push
 * releases its claim and is added to `failed` so the caller can retry it.
 */
export async function publishNewFindings(findings, redis, failed = []) {
  let published = 0;
  await assignStoryFindingIds(findings, redis);
  for (const f of findings) {
    const seenKey = seenKeyFor(f.edition, f.findingId, f.severity);
    const claimed = await redis(['SET', seenKey, '1', 'NX', 'EX', SEEN_TTL_SECONDS]);
    if (claimed !== 'OK') continue;
    try {
      await redis(['LPUSH', EVENTS_QUEUE_KEY, JSON.stringify(findingEvent(f))]);
      published += 1;
    } catch (err) {
      await redis(['DEL', seenKey]).catch(() => {});
      failed.push(f);
      console.warn(`  [Findings] LPUSH failed for ${f.findingType} ${f.findingId}: ${err?.message || err}`);
    }
  }
  return published;
}

export async function runTick(redis, { nowMs = Date.now(), editions = EDITIONS } = {}) {
  const all = [];
  let published = 0;
  let editionsEvaluated = 0;
  for (const edition of editions) {
    const [rawDigest, rawHistory] = await Promise.all([
      redis(['GET', digestKeyFor(edition)]),
      redis(['GET', topicHistoryKeyFor(edition)]),
    ]);
    let parsedDigest = rawDigest;
    if (typeof rawDigest === 'string') {
      try { parsedDigest = JSON.parse(rawDigest); } catch { parsedDigest = null; }
    }
    const digest = freshDigest(parsedDigest, nowMs);
    if (!digest) {
      console.log(`  [Findings] ${edition}: no fresh digest, skipped`);
      continue;
    }
    editionsEvaluated += 1;
    const { findings, history, clusters } = detectEditionFindings({
      edition, digest, previousHistory: parseTopicHistory(rawHistory), nowMs,
    });
    const failed = [];
    const queued = await publishNewFindings(findings, redis, failed);
    // A spike that failed to queue must still be a spike next tick, so this
    // tick's velocities stay out of the baseline until it is queued.
    if (!failed.some((f) => f.findingType === 'velocity_spike')) {
      await redis(['SET', topicHistoryKeyFor(edition), JSON.stringify(serializeTopicHistory(history)), 'EX', TOPIC_HISTORY_TTL_SECONDS]);
    }
    console.log(`  [Findings] ${edition}: ${clusters} clusters, ${findings.length} findings, ${queued} new`);
    published += queued;
    all.push(...findings);
  }
  return { generatedAt: nowMs, published, editionsEvaluated, findings: all.map(({ memberLinks: _members, ...f }) => f) };
}

function liveRedis() {
  const { url, token } = getRedisCredentials();
  return async (command) => {
    const result = await redisCommand(url, token, command);
    return result?.result ?? result;
  };
}

async function main() {
  const redis = liveRedis();
  await runSeed('correlation', 'findings', FINDINGS_KEY, () => runTick(redis), {
    ttlSeconds: FINDINGS_TTL_SECONDS,
    // No fresh digest in any edition means nothing was checked: fail the run
    // and leave seed-meta stale rather than report a quiet tick.
    validateFn: (data) => data?.editionsEvaluated > 0 && Array.isArray(data?.findings),
    emptyDataIsFailure: true,
    declareRecords: (data) => data.findings.length,
    zeroIsValid: true,
    sourceVersion: 'correlation-findings-v1',
    schemaVersion: 1,
    maxStaleMin: 30,
    afterPublish: async () => {
      await redis(['SET', ACTIVATION_KEY, '1']);
    },
  });
}

if (process.argv[1]?.endsWith('seed-intelligence-findings.mjs')) {
  main().catch((err) => {
    console.error('FATAL:', err.message || err);
    process.exit(1);
  });
}

#!/usr/bin/env node
/**
 * Intelligence findings (#11687): runs the dashboard's source convergence,
 * intel triangulation and news velocity spike detectors
 * (shared/correlation-findings-core.js) over each edition's server news
 * digest, and its military surge and foreign presence detectors
 * (shared/military-surge-core.js) over the seeded military flight snapshot,
 * and queues one `intelligence_finding` event per new finding on
 * wm:events:queue. The notification relay delivers it to every rule that
 * opted in, on every channel the rule lists, whether or not a dashboard tab
 * is open.
 *
 * A new finding's id is its type, its subject (the story cluster, or the
 * topic) and a 6-hour bucket. A story keeps that id for as long as its articles
 * stay in the digest, and a velocity spike keeps it while the topic keeps
 * spiking, so neither is announced again when the bucket rolls over; the seen
 * claim per id makes a rerun publish nothing. A military surge or foreign
 * presence keeps its id the same way while its theater or region stays active.
 */

import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

import { getRedisCredentials, loadEnvFile, redisCommand, runSeed } from './_seed-utils.mjs';
import { unwrapEnvelope } from './_seed-envelope-source.mjs';
import { encodeGzipPayload, GZIP_PAYLOAD_PREFIX, parseStoredSeedJson } from './_seed-payload-codec.mjs';
import { digestNewsItems, sourceTierFor } from './seed-market-alert-ledger.mjs';
import {
  detectConvergence,
  detectTriangulation,
  detectVelocitySpikes,
  updateTopicVelocityHistory,
} from './shared/correlation-findings-core.js';
import { extractTopics } from './shared/market-alert-core.js';
import notificationDedup from './shared/notification-dedup.cjs';
import {
  MilitarySurgeEngine,
  foreignPresenceToSignal,
  operatorCountryCode,
  surgeAlertToSignal,
  THEATERS,
  BASELINE_MIN_SAMPLES,
  BASELINE_WINDOW_HOURS,
} from './shared/military-surge-core.js';
import { clusterNewsCore, effectivePubDateMs } from './shared/news-clustering-core.js';

loadEnvFile(import.meta.url);

const require = createRequire(import.meta.url);
const SOURCE_TYPES = require('./shared/source-types.json');
const EDITIONS = require('./shared/news-digest-editions.json');

export const INTELLIGENCE_FINDING_EVENT_TYPE = 'intelligence_finding';
export const FINDINGS_KEY = 'correlation:findings:v1';
export const SEEN_KEY_PREFIX = 'correlation:findings:seen:v1';
export const TOPIC_HISTORY_KEY_PREFIX = 'correlation:findings:topic-history:v2';
// The same history as plain JSON, about 40x larger and rewritten once a day. A
// build from before v2 reads only this key, so a rollback finds a baseline at
// most a day old. It also replaces a v2 value that cannot be read.
export const PLAIN_TOPIC_HISTORY_KEY_PREFIX = 'correlation:findings:topic-history:v1';
export const ACTIVATION_KEY = 'seed-activated:correlation:findings';
export const EVENTS_QUEUE_KEY = 'wm:events:queue';
export const FINDING_BUCKET_MS = 6 * 60 * 60 * 1000;
// Outlives the digest's 96-hour article window, so a story is never announced
// twice while its articles can still be in the digest.
const SEEN_TTL_SECONDS = 5 * 24 * 60 * 60;
// The seen marker holds when it was last written. A finding still raised a day
// later rewrites it, so a story that keeps qualifying stays seen past the TTL.
const SEEN_REFRESH_MS = 24 * 60 * 60 * 1000;
// A claim is pending until its event is queued. Shorter than the 5-minute
// tick, so a claim left by a run that died before queueing has lapsed by the
// next tick, which queues the finding then.
const CLAIM_PENDING_TTL_SECONDS = 120;
// A spiking topic keeps its finding id until it has stopped spiking this long.
const TOPIC_FINDING_TTL_SECONDS = 12 * 60 * 60;
// Triangulation only counts a story that is still being reported: one of its
// articles is from the last hour, the same window convergence uses.
const TRIANGULATION_RECENCY_MS = 60 * 60 * 1000;
// Do not start an edition with less than this left before the fetch deadline.
const EDITION_MIN_BUDGET_MS = 10_000;
const TOPIC_HISTORY_TTL_SECONDS = 8 * 24 * 60 * 60;
const DAY_MS = 24 * 60 * 60 * 1000;
// This build writes the plain copy within one run (90s at most) of a v2 sample.
// A write later than this came from an older build during a rollback.
const PLAIN_COPY_LAG_MS = 2 * 60 * 1000;
const FINDINGS_TTL_SECONDS = 60 * 60;
const DIGEST_MAX_AGE_MS = 60 * 60 * 1000;
const FINDING_SOURCE = 'WorldMonitor correlation engine';

export const MILITARY_FLIGHTS_KEY = 'military:flights:v1';
export const MILITARY_HISTORY_KEY = 'correlation:findings:military-history:v1';
// Military activity is a geopolitics finding, so it goes to rules for the
// full edition, the one whose map shows the military layer.
export const MILITARY_EDITION = 'full';
// The flights seeder rewrites its snapshot every few minutes (10-minute TTL).
const FLIGHTS_MAX_AGE_MS = 15 * 60 * 1000;
export const MILITARY_CONTINUITY_KEY = 'correlation:findings:military-active:v1';
// A surge or concentration keeps its finding id until checks have seen it gone
// this long: the dashboard engine's two-hour window for both. Only time
// between checks that could see it counts, and at most one snapshot's
// lifetime per check, so a stale or regional feed, or a stopped bundle, does
// not make standing activity look new when it is seen again.
const MILITARY_LAPSE_MS = 2 * 60 * 60 * 1000;
const MILITARY_ABSENCE_STEP_MAX_MS = FLIGHTS_MAX_AGE_MS;
// The stored activity is a baseline once its counted snapshots span a day as
// well as reaching BASELINE_MIN_SAMPLES, so a baseline built in the quiet
// half-hour after a deploy does not read the next routine ramp as a surge.
const MILITARY_BASELINE_MIN_SPAN_MS = 24 * 60 * 60 * 1000;
const MILITARY_HISTORY_TTL_SECONDS = 3 * 24 * 60 * 60;

const sourceTypeFor = (source) => (Object.prototype.hasOwnProperty.call(SOURCE_TYPES, source) ? SOURCE_TYPES[source] : 'unknown');

const digestKeyFor = (edition) => `news:digest:v1:${edition}:en`;
const topicHistoryKeyFor = (edition) => `${TOPIC_HISTORY_KEY_PREFIX}:${edition}`;
const plainTopicHistoryKeyFor = (edition) => `${PLAIN_TOPIC_HISTORY_KEY_PREFIX}:${edition}`;
// The seen claim includes severity so a finding that strengthens to critical
// inside its bucket reaches critical-only rules. A finding is only queued
// again at a severity above every one it was already queued at: a finding
// that weakens, or flips back, stays quiet, since the relay's per-user
// coalesceKey dedup only lasts 30 minutes.
export const seenKeyFor = (edition, findingId, severity) => `${SEEN_KEY_PREFIX}:${edition}:${findingId}:${severity}`;
const SEVERITY_RANK = ['medium', 'high', 'critical'];
const severityAndAbove = (severity) => {
  const i = SEVERITY_RANK.indexOf(severity);
  return i < 0 ? [severity] : SEVERITY_RANK.slice(i);
};
const shortHash = (value) => createHash('sha256').update(value).digest('hex').slice(0, 24);
// Maps one article of a story to the finding already raised for it, so the
// story keeps its finding when the digest drops its oldest article (which
// renames the cluster) and when the 6-hour bucket rolls over.
const memberKeyFor = (edition, type, link) => `${SEEN_KEY_PREFIX}:${edition}:member:${type}:${shortHash(link)}`;
// Maps a spiking topic to the finding already raised for it.
const topicKeyFor = (edition, type, topic) => `${SEEN_KEY_PREFIX}:${edition}:topic:${type}:${shortHash(topic)}`;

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

/** Reads either stored format: undefined when the key is missing, null when any part of the value cannot be read. */
export function parseTopicHistory(raw) {
  if (typeof raw !== 'string') return undefined;
  try {
    const value = parseStoredSeedJson(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const rows = raw.startsWith(GZIP_PAYLOAD_PREFIX) ? expandTopicHistory(value) : Object.entries(value);
    return new Map(rows.map(([topic, points]) => [topic, points.map(([timestamp, velocity]) => {
      if (!Number.isFinite(timestamp) || !Number.isFinite(velocity)) throw new Error(`bad point for ${topic}`);
      return { timestamp, velocity };
    })]));
  } catch {
    return null;
  }
}

function expandTopicHistory({ gaps, topics }) {
  let at = 0;
  const times = gaps.map((gap) => (at += gap));
  return topics.map(([topic, start, values]) => [
    topic,
    start === null ? values : values.map((velocity, i) => [times[start + i], velocity]),
  ]);
}

/** A topic with no coverage in its window has a zero baseline either way, so it is not stored. */
export function serializeTopicHistory(history) {
  const out = {};
  for (const [topic, points] of history) {
    if (points.some((p) => p.velocity > 0)) out[topic] = points.map((p) => [p.timestamp, p.velocity]);
  }
  return out;
}

/**
 * Every topic is sampled on the same ticks, so the timestamps are stored once,
 * each as the gap from the one before, and a topic is the index of its first
 * one plus its velocities. A topic that misses a tick keeps its own
 * [timestamp, velocity] pairs, with a null index.
 */
export function encodeTopicHistory(history) {
  const plain = Object.entries(serializeTopicHistory(history));
  const times = [...new Set(plain.flatMap(([, points]) => points.map(([timestamp]) => timestamp)))].sort((a, b) => a - b);
  const indexOf = new Map(times.map((timestamp, i) => [timestamp, i]));
  const topics = plain.map(([topic, points]) => {
    const start = indexOf.get(points[0][0]);
    return points.every(([timestamp], i) => timestamp === times[start + i])
      ? [topic, start, points.map(([, velocity]) => velocity)]
      : [topic, null, points];
  });
  const gaps = times.map((timestamp, i) => timestamp - (times[i - 1] ?? 0));
  return encodeGzipPayload(JSON.stringify({ gaps, topics }));
}

function lastSampleMs(history) {
  let last = -Infinity;
  for (const points of history.values()) last = Math.max(last, points.at(-1)?.timestamp ?? -Infinity);
  return last;
}

/** Every sample in either history, in time order. */
function mergeTopicHistories(a, b) {
  const merged = new Map(a);
  for (const [topic, points] of b) {
    const byTime = new Map([...points, ...(a.get(topic) ?? [])].map((point) => [point.timestamp, point]));
    merged.set(topic, [...byTime.values()].sort((x, y) => x.timestamp - y.timestamp));
  }
  return merged;
}

/**
 * The edition's stored history, or null when a stored value cannot be read and
 * nothing replaces it. The plain copy's remaining TTL gives the time it was
 * written, so its value is only fetched when v2 is missing or unreadable, or
 * when an older build has written it since v2 was. Each key then holds samples
 * the other lacks, so both are kept.
 */
async function loadTopicHistory(redis, edition, raw, plainTtlSeconds, nowMs) {
  const stored = parseTopicHistory(raw);
  const plainWrittenMs = nowMs - (TOPIC_HISTORY_TTL_SECONDS - Number(plainTtlSeconds)) * 1000;
  if (stored && plainWrittenMs - lastSampleMs(stored) < PLAIN_COPY_LAG_MS) return stored;
  const plain = parseTopicHistory(await redis(['GET', plainTopicHistoryKeyFor(edition)]));
  if (stored && plain) return mergeTopicHistories(stored, plain);
  if (stored === undefined && plain === undefined) return new Map();
  return stored ?? plain ?? null;
}

function finding(signal, subject, edition, nowMs, link, memberLinks = [], topic = null) {
  const findingId = findingIdFor(signal.type, subject, nowMs);
  return {
    findingId,
    findingType: signal.type,
    edition,
    title: signal.title,
    description: signal.description,
    confidence: Math.round(signal.confidence * 100) / 100,
    // Military signals rate their own severity, as the dashboard shows it.
    severity: signal.severity ?? severityForConfidence(signal.confidence),
    relatedTopics: signal.data?.relatedTopics ?? [],
    ...(link ? { link } : {}),
    memberLinks,
    ...(topic ? { topic } : {}),
    detectedAt: nowMs,
  };
}

const isLive = (cluster, nowMs) =>
  cluster.allItems.some((item) => nowMs - effectivePubDateMs(item) < TRIANGULATION_RECENCY_MS);

/**
 * The findings one edition's digest raises this tick, and the topic history
 * to store for the next. Each cluster is checked on its own so a finding
 * keeps the cluster it is about. With no usable history (null) spikes are not
 * checked, since every busy topic would look like one.
 */
export function detectEditionFindings({ edition, items, previousHistory, nowMs }) {
  const clusters = clusterNewsCore(items, sourceTierFor);
  const notSeen = () => false;
  const noop = () => {};
  const findings = [];
  for (const cluster of clusters) {
    const signals = [
      ...detectConvergence([cluster], sourceTypeFor, notSeen, noop, nowMs),
      ...(isLive(cluster, nowMs) ? detectTriangulation([cluster], sourceTypeFor, notSeen, noop, nowMs) : []),
    ];
    const memberLinks = [...new Set(cluster.allItems.map((item) => item.link).filter(Boolean))];
    for (const signal of signals) findings.push(finding(signal, cluster.id, edition, nowMs, cluster.primaryLink, memberLinks));
  }
  if (!previousHistory) return { findings, history: null, clusters: clusters.length };
  const newsTopics = extractTopics(clusters);
  for (const signal of detectVelocitySpikes(newsTopics, previousHistory, notSeen, noop, nowMs)) {
    const topic = signal.data.relatedTopics[0];
    findings.push(finding(signal, topic, edition, nowMs, null, [], topic));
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
      ...(f.countryCode ? { countryCode: f.countryCode } : {}),
      ...(f.link ? { link: f.link } : {}),
    },
  };
}

/**
 * Gives each finding the id an earlier tick raised it under, reading every
 * continuity key in one MGET.
 *
 * Stories: each earlier id goes to one story, the one sharing the most
 * articles with it (its own id wins a tie). A story whose own id went to
 * another story is new and gets a fresh id, so a story that split in two keeps
 * one alert per half. Article keys are written only when they change.
 *
 * Velocity spikes: a topic keeps its id while it keeps spiking; the key is
 * refreshed on every spiking tick and lapses once the topic has calmed down.
 * Military findings carry their ids in MILITARY_CONTINUITY_KEY instead.
 */
async function assignFindingIds(findings, redis) {
  const stories = findings.filter((f) => f.memberLinks?.length);
  const spikes = findings.filter((f) => !f.memberLinks?.length && f.topic);
  const keys = [
    ...stories.flatMap((f) => f.memberLinks.map((link) => memberKeyFor(f.edition, f.findingType, link))),
    ...spikes.map((f) => topicKeyFor(f.edition, f.findingType, f.topic)),
  ];
  if (keys.length === 0) return;
  const values = await redis(['MGET', ...keys]);
  const earlier = new Map(keys.map((key, i) => [key, Array.isArray(values) ? values[i] : null]));

  const scope = (f, id) => `${f.edition}|${f.findingType}|${id}`;
  const votes = [];
  for (const f of stories) {
    const counts = new Map();
    for (const link of f.memberLinks) {
      const id = earlier.get(memberKeyFor(f.edition, f.findingType, link));
      if (typeof id === 'string' && id) counts.set(id, (counts.get(id) ?? 0) + 1);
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
      const key = memberKeyFor(f.edition, f.findingType, link);
      if (earlier.get(key) !== f.findingId) await redis(['SET', key, f.findingId, 'EX', SEEN_TTL_SECONDS]);
    }
  }

  for (const f of spikes) {
    const key = topicKeyFor(f.edition, f.findingType, f.topic);
    const id = earlier.get(key);
    if (typeof id === 'string' && id) f.findingId = id;
    await redis(['SET', key, f.findingId, 'EX', TOPIC_FINDING_TTL_SECONDS]);
  }
}

/**
 * Claims each finding's seen key and queues the claimed ones. The claim is
 * pending (short TTL) until the push succeeds, then made durable, so a run
 * that dies between claim and push leaves nothing that blocks the next tick.
 * A failed push releases its claim and is added to `failed` so the caller can
 * retry it.
 */
export async function publishNewFindings(findings, redis, failed = []) {
  let published = 0;
  await assignFindingIds(findings, redis);
  // Ids are still assigned above: the findings feed shows them without alerts.
  if (findings.length === 0 || !notificationDedup.notificationQueueingEnabled()) return 0;
  // Each finding's claim at its own severity, then its claims above it.
  const keysFor = findings.map((f) => severityAndAbove(f.severity).map((sev) => seenKeyFor(f.edition, f.findingId, sev)));
  const flat = keysFor.flat();
  const seen = await redis(['MGET', ...flat]);
  const seenValue = new Map(flat.map((key, i) => [key, Array.isArray(seen) ? seen[i] : null]));
  for (const [i, f] of findings.entries()) {
    const [seenKey] = keysFor[i];
    // Already queued at this severity or a higher one. The claim that covers
    // it is kept alive, so a finding that stays weaker does not outlive it.
    const covering = keysFor[i].filter((key) => seenValue.get(key) != null);
    if (covering.length) {
      for (const key of covering) {
        if (Number(seenValue.get(key)) <= f.detectedAt - SEEN_REFRESH_MS) await redis(['SET', key, String(f.detectedAt), 'EX', SEEN_TTL_SECONDS]);
      }
      continue;
    }
    const claimed = await redis(['SET', seenKey, 'pending', 'NX', 'EX', CLAIM_PENDING_TTL_SECONDS]);
    if (claimed !== 'OK') continue;
    try {
      await redis(['LPUSH', EVENTS_QUEUE_KEY, JSON.stringify(findingEvent(f))]);
    } catch (err) {
      await redis(['DEL', seenKey]).catch(() => {});
      failed.push(f);
      console.warn(`  [Findings] LPUSH failed for ${f.findingType} ${f.findingId}: ${err?.message || err}`);
      continue;
    }
    published += 1;
    try {
      await redis(['SET', seenKey, String(f.detectedAt), 'EX', SEEN_TTL_SECONDS]);
    } catch (err) {
      // The pending claim lapses and a later tick queues the finding again;
      // the relay's per-user coalesceKey dedup drops the repeat.
      console.warn(`  [Findings] seen claim for ${f.findingType} ${f.findingId} stays pending: ${err?.message || err}`);
    }
  }
  return published;
}

const text = (value) => (typeof value === 'string' ? value.trim() : '');
// A callsign is broadcaster-chosen text that reaches alert titles, so keep only
// what ADS-B can carry: eight letters or digits.
const adsbCallsign = (value) => text(value).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
const isOpenSky = (source) => /^opensky(?:$|[\s\-_:])/i.test(source);

/**
 * The seeded flights in the shape the surge engine reads. A flight must name
 * a provider other than OpenSky, the rule that gates the same snapshot for the
 * MCP surge tool, since an alert carries the flights past WorldMonitor.
 */
export function surgeFlights(payload) {
  const flights = [];
  for (const raw of Array.isArray(payload?.flights) ? payload.flights : []) {
    if (!raw || typeof raw !== 'object') continue;
    const source = text(raw.sourceMeta?.source) || text(raw.source);
    if (!source || isOpenSky(source)) continue;
    const lat = Number(raw.lat);
    const lon = Number(raw.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) continue;
    const model = text(raw.aircraftModel);
    flights.push({
      id: text(raw.id) || text(raw.hexCode) || `flight-${flights.length}`,
      callsign: adsbCallsign(raw.callsign),
      aircraftType: text(raw.aircraftType) || 'unknown',
      operator: text(raw.operator) || 'unknown',
      lat,
      lon,
      ...(model ? { aircraftModel: model } : {}),
    });
  }
  return flights;
}

/** Stored as `{ fetchedAt, recordedAt, theaters: { id: [[timestamp, transport, fighter, recon, total], ...] } }`. */
export function parseMilitaryHistory(raw) {
  const history = new Map();
  let value = raw;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return { fetchedAt: null, recordedAt: null, history }; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { fetchedAt: null, recordedAt: null, history };
  const theaters = value.theaters && typeof value.theaters === 'object' ? value.theaters : {};
  for (const [theaterId, rows] of Object.entries(theaters)) {
    if (!Array.isArray(rows)) continue;
    history.set(theaterId, rows
      .filter((row) => Array.isArray(row) && row.length === 5 && row.every(Number.isFinite))
      .map(([timestamp, transportCount, fighterCount, reconCount, totalMilitary]) => ({
        theaterId, timestamp, transportCount, fighterCount, reconCount, totalMilitary, flightIds: [],
      })));
  }
  const finiteOrNull = (n) => (Number.isFinite(n) ? n : null);
  return { fetchedAt: finiteOrNull(value.fetchedAt), recordedAt: finiteOrNull(value.recordedAt), history };
}

/** Keeps the baseline window; older samples no longer count. */
export function serializeMilitaryHistory(history, fetchedAt, nowMs) {
  const cutoff = nowMs - BASELINE_WINDOW_HOURS * 60 * 60 * 1000;
  const theaters = {};
  for (const [theaterId, samples] of history) {
    const rows = samples
      .filter((s) => s.timestamp >= cutoff)
      .map((s) => [s.timestamp, s.transportCount, s.fighterCount, s.reconCount, s.totalMilitary]);
    if (rows.length) theaters[theaterId] = rows;
  }
  return { fetchedAt, recordedAt: nowMs, theaters };
}

// A surge or concentration that lapsed and came back is a new finding, even
// inside the 6-hour bucket its first one was raised in, so its id also names
// the tick that first saw it; the continuity state carries it from then on.
function militaryFinding(signal, findingType, subject, nowMs, countryCode) {
  const f = finding({ ...signal, type: findingType }, `${subject}|${nowMs}`, MILITARY_EDITION, nowMs, null, []);
  f.continuitySubject = subject;
  if (countryCode) f.countryCode = countryCode;
  return f;
}

/** Stored as `{ military_surge: { evaluatedAt, subjects: { subject: { id, absentMs } } }, foreign_presence: {...} }`. */
export function parseMilitaryContinuity(raw) {
  let value = raw;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { value = null; }
  }
  const state = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return state;
  for (const kind of ['military_surge', 'foreign_presence']) {
    const k = value[kind];
    if (!k || typeof k !== 'object' || !Number.isFinite(k.evaluatedAt)) continue;
    const subjects = {};
    for (const [subject, entry] of Object.entries(k.subjects && typeof k.subjects === 'object' ? k.subjects : {})) {
      if (typeof entry?.id === 'string' && entry.id && Number.isFinite(entry.absentMs)) subjects[subject] = { id: entry.id, absentMs: entry.absentMs };
    }
    state[kind] = { evaluatedAt: k.evaluatedAt, subjects };
  }
  return state;
}

/**
 * Gives each raised finding of `kind` the id its subject already has, and
 * ages the subjects this check did not raise. Called only for a check that
 * could have raised them, so absence accrues only while it is being looked
 * for. A check that saw only part of the world (`ageAbsent: false`) keeps the
 * ids but ages nothing, since it cannot tell a subject that left from one it
 * could not see. Mutates the findings and returns the next state.
 */
export function applyMilitaryContinuity(state, kind, findings, evaluatedAt, { ageAbsent = true } = {}) {
  const prev = state[kind] ?? { evaluatedAt: null, subjects: {} };
  const step = !ageAbsent || prev.evaluatedAt == null ? 0 : Math.min(Math.max(evaluatedAt - prev.evaluatedAt, 0), MILITARY_ABSENCE_STEP_MAX_MS);
  const raised = new Map(findings.filter((f) => f.findingType === kind).map((f) => [f.continuitySubject, f]));
  const subjects = {};
  for (const [subject, entry] of Object.entries(prev.subjects)) {
    if (raised.has(subject)) continue;
    const absentMs = entry.absentMs + step;
    if (absentMs <= MILITARY_LAPSE_MS) subjects[subject] = { id: entry.id, absentMs };
  }
  for (const [subject, f] of raised) {
    const earlier = prev.subjects[subject];
    if (earlier) f.findingId = earlier.id;
    subjects[subject] = { id: f.findingId, absentMs: 0 };
  }
  return { ...state, [kind]: { evaluatedAt: Math.max(evaluatedAt, prev.evaluatedAt ?? evaluatedAt), subjects } };
}

/**
 * Whether the stored activity is a baseline yet: the producer has counted at
 * least BASELINE_MIN_SAMPLES snapshots inside the window, and they span
 * MILITARY_BASELINE_MIN_SPAN_MS between the first and last. Snapshots are
 * counted across all theaters, since a theater only gets a sample when it has
 * flights, and a theater that is usually empty must still be able to surge.
 */
export function militaryBaselineReady(previousHistory, nowMs) {
  const cutoff = nowMs - BASELINE_WINDOW_HOURS * 60 * 60 * 1000;
  const snapshots = new Set();
  for (const samples of previousHistory.values()) {
    for (const s of samples) if (s.timestamp >= cutoff && s.timestamp < nowMs) snapshots.add(s.timestamp);
  }
  if (snapshots.size < BASELINE_MIN_SAMPLES) return false;
  // Span between counted snapshots, not up to now: a coverage gap after a
  // short burst of snapshots is not observed time.
  return Math.max(...snapshots) - Math.min(...snapshots) >= MILITARY_BASELINE_MIN_SPAN_MS;
}

/**
 * The stored activity with a zero sample for each theater in each counted
 * snapshot it had no flights in. The engine only records a theater that has
 * flights, so without these a theater busy in a few snapshots would average
 * only those, or fall back to the engine's fixed default.
 */
export function withEmptyTheaters(previousHistory) {
  const snapshots = new Set();
  for (const samples of previousHistory.values()) for (const s of samples) snapshots.add(s.timestamp);
  const padded = new Map(previousHistory);
  for (const { id: theaterId } of THEATERS) {
    const samples = previousHistory.get(theaterId) ?? [];
    const have = new Set(samples.map((s) => s.timestamp));
    const empty = [...snapshots].filter((t) => !have.has(t)).map((timestamp) => ({
      theaterId, timestamp, transportCount: 0, fighterCount: 0, reconCount: 0, totalMilitary: 0, flightIds: [],
    }));
    if (empty.length) padded.set(theaterId, [...samples, ...empty].sort((a, b) => a.timestamp - b.timestamp));
  }
  return padded;
}

/**
 * The military findings one flight snapshot raises, and the theater activity
 * to store for the next. The engine starts from the stored activity, so a
 * theater's baseline spans runs the way it spans fetches in a dashboard tab.
 * Until the stored activity is a baseline (first deploy, or the history key
 * lost), the engine compares against a fixed default, so no surge is raised;
 * the snapshot still counts toward the warm-up. Foreign presence compares
 * against fixed thresholds, not the baseline, so it is raised throughout.
 * `surges: false` checks foreign presence only.
 */
export function detectMilitaryFindings({ flights, previousHistory, nowMs, surges = true }) {
  const baselineReady = surges && militaryBaselineReady(previousHistory, nowMs);
  // The stored history is pruned to the baseline window on write, so the
  // engine keeps every sample in it rather than its dashboard cap of 200.
  const engine = new MilitarySurgeEngine({ now: () => nowMs, activityHistory: withEmptyTheaters(previousHistory), maxSamples: Infinity });
  const findings = [];
  for (const surge of engine.analyzeFlightsForSurge(flights)) {
    if (baselineReady) findings.push(militaryFinding(surgeAlertToSignal(surge), 'military_surge', surge.id, nowMs));
  }
  for (const alert of engine.detectForeignMilitaryPresence(flights)) {
    findings.push(militaryFinding(foreignPresenceToSignal(alert), 'foreign_presence', alert.id, nowMs, operatorCountryCode(alert.operator)));
  }
  // The engine only records a theater that has flights; every theater gets
  // this snapshot, as zero activity if it had none, so a snapshot with no
  // flights in any theater still counts toward the warm-up and the baselines.
  const history = engine.activityHistory;
  for (const { id: theaterId } of THEATERS) {
    const samples = history.get(theaterId) ?? [];
    if (samples.some((s) => s.timestamp === nowMs)) continue;
    history.set(theaterId, [...samples, { theaterId, timestamp: nowMs, transportCount: 0, fighterCount: 0, reconCount: 0, totalMilitary: 0, flightIds: [] }]);
  }
  return { findings, history, surgesChecked: baselineReady };
}

/**
 * Checks the current flight snapshot. Its activity joins the stored baseline
 * once per snapshot, so a snapshot that outlives one tick is not counted
 * twice, and not at all while one of its findings failed to queue. A snapshot
 * already counted is checked again as of the tick that counted it, against
 * the baseline it had then, so its findings keep the severity they were
 * raised with.
 */
export async function runMilitaryTick(redis, nowMs) {
  const skipped = { evaluated: false, published: 0, findings: [] };
  const [rawFlights, rawHistory, rawContinuity] = await Promise.all([
    redis(['GET', MILITARY_FLIGHTS_KEY]),
    redis(['GET', MILITARY_HISTORY_KEY]),
    redis(['GET', MILITARY_CONTINUITY_KEY]),
  ]);
  const { data } = unwrapEnvelope(rawFlights);
  const fetchedAt = Number(data?.fetchedAt);
  if (!Number.isFinite(fetchedAt) || nowMs - fetchedAt > FLIGHTS_MAX_AGE_MS) {
    console.log('  [Findings] military: no fresh flight snapshot, skipped');
    return skipped;
  }
  const flights = surgeFlights(data);
  if (flights.length === 0) {
    console.log('  [Findings] military: snapshot has no usable flights, skipped');
    return skipped;
  }
  const stored = parseMilitaryHistory(rawHistory);
  const counted = stored.fetchedAt === fetchedAt && stored.recordedAt !== null;
  const evaluatedAt = counted ? stored.recordedAt : nowMs;
  const previousHistory = counted
    ? new Map([...stored.history].map(([id, samples]) => [id, samples.filter((s) => s.timestamp < evaluatedAt)]))
    : stored.history;
  // A regional snapshot (adsb.lol down, regional sources only) misses whole
  // theaters, so it neither joins the baseline nor raises surges; the
  // concentrations it does see are still real.
  // Anything not marked global is treated as regional, so a snapshot that
  // does not say stays out of the baseline.
  const regional = data.coverage !== 'global';
  const { findings, history, surgesChecked } = detectMilitaryFindings({ flights, previousHistory, nowMs: evaluatedAt, surges: !regional });
  let continuity = parseMilitaryContinuity(rawContinuity);
  continuity = applyMilitaryContinuity(continuity, 'foreign_presence', findings, evaluatedAt, { ageAbsent: !regional });
  if (surgesChecked) continuity = applyMilitaryContinuity(continuity, 'military_surge', findings, evaluatedAt);
  await redis(['SET', MILITARY_CONTINUITY_KEY, JSON.stringify(continuity), 'EX', MILITARY_HISTORY_TTL_SECONDS]);
  const failed = [];
  const published = await publishNewFindings(findings, redis, failed);
  if (!counted && !regional && failed.length === 0) {
    await redis(['SET', MILITARY_HISTORY_KEY, JSON.stringify(serializeMilitaryHistory(history, fetchedAt, nowMs)), 'EX', MILITARY_HISTORY_TTL_SECONDS]);
  }
  console.log(`  [Findings] military: ${flights.length} flights, ${findings.length} findings, ${published} new`);
  return { evaluated: true, published, findings };
}

export async function runTick(redis, { nowMs = Date.now(), editions = EDITIONS, deadlineAtMs = Infinity } = {}) {
  const all = [];
  let published = 0;
  let editionsEvaluated = 0;
  for (const edition of editions) {
    if (Date.now() > deadlineAtMs - EDITION_MIN_BUDGET_MS) {
      console.warn(`  [Findings] fetch deadline near, ${edition} and later editions left for the next tick`);
      break;
    }
    const [rawDigest, rawHistory, plainTtlSeconds] = await Promise.all([
      redis(['GET', digestKeyFor(edition)]),
      redis(['GET', topicHistoryKeyFor(edition)]),
      redis(['TTL', plainTopicHistoryKeyFor(edition)]),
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
    const items = digestNewsItems(digest);
    if (items.length === 0) {
      // A degraded digest with no articles would write a zero into every
      // topic's baseline and make normal coverage read as a spike later.
      console.log(`  [Findings] ${edition}: digest has no articles, skipped`);
      continue;
    }
    editionsEvaluated += 1;
    const previousHistory = await loadTopicHistory(redis, edition, rawHistory, plainTtlSeconds, nowMs);
    if (!previousHistory) console.warn(`  [Findings] ${edition}: stored topic history is unreadable, left as is; velocity spikes not checked`);
    const { findings, history, clusters } = detectEditionFindings({ edition, items, previousHistory, nowMs });
    const failed = [];
    const queued = await publishNewFindings(findings, redis, failed);
    // A spike that failed to queue must still be a spike next tick, so this
    // tick's velocities stay out of the baseline until it is queued.
    if (history && !failed.some((f) => f.findingType === 'velocity_spike')) {
      // The plain copy goes first: if it fails, v2 still ends yesterday and the next tick retries it.
      if (Math.floor(lastSampleMs(previousHistory) / DAY_MS) !== Math.floor(nowMs / DAY_MS)) {
        await redis(['SET', plainTopicHistoryKeyFor(edition), JSON.stringify(serializeTopicHistory(history)), 'EX', TOPIC_HISTORY_TTL_SECONDS]);
      }
      await redis(['SET', topicHistoryKeyFor(edition), encodeTopicHistory(history), 'EX', TOPIC_HISTORY_TTL_SECONDS]);
    }
    console.log(`  [Findings] ${edition}: ${clusters} clusters, ${findings.length} findings, ${queued} new`);
    published += queued;
    all.push(...findings);
  }
  let militaryEvaluated = false;
  if (Date.now() > deadlineAtMs - EDITION_MIN_BUDGET_MS) {
    console.warn('  [Findings] fetch deadline near, military findings left for the next tick');
  } else {
    // A failure here must not fail the tick: the news findings above are
    // already queued and their baselines saved, and a retried tick would add
    // a second velocity sample to every topic.
    try {
      const military = await runMilitaryTick(redis, nowMs);
      militaryEvaluated = military.evaluated;
      published += military.published;
      all.push(...military.findings);
    } catch (err) {
      console.warn(`  [Findings] military check failed, left for the next tick: ${err?.message || err}`);
    }
  }
  return {
    generatedAt: nowMs,
    published,
    editionsEvaluated,
    militaryEvaluated,
    findings: all.map(({ memberLinks: _members, topic: _topic, continuitySubject: _subject, ...f }) => f),
  };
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
  await runSeed('correlation', 'findings', FINDINGS_KEY, ({ fetchDeadlineAtMs } = {}) => runTick(redis, { deadlineAtMs: fetchDeadlineAtMs ?? Infinity }), {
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
    // The bundle section (90s) clamps this to 50s; standalone runs get it as is.
    fetchPhaseTimeoutMs: 50_000,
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

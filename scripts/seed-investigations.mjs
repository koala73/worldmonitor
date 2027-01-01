#!/usr/bin/env node

import { createHash } from 'node:crypto';
import {
  allSettledWithConcurrency,
  loadEnvFile,
  resolveConvexSiteUrl,
  runSeed,
} from './_seed-utils.mjs';
import { getOptionalUpstashCreds } from './_upstash-rest.mjs';
import { defaultRedisEval, defaultRedisPipeline } from './lib/_upstash-pipeline.mjs';
import { unwrapEnvelope } from './_seed-envelope-source.mjs';
import { isMainModule } from './lib/main-module.mjs';
import {
  RECALIBRATED_TRIPWIRE_SUSTAIN_PHRASE,
  filterShadowCohortBrierRecords,
  isPublicInvestigationRecord,
  projectSensorSummary,
} from './shared/investigation-domain-core.js';
import {
  advanceSensorLifecycle,
  findBlindSpots,
  proposeAndDryRunSensor,
  selectCuratedSensorSpecs,
} from './lib/zero-day-sensor-discovery.mjs';
import { pollDeclarativeSensor } from './lib/zero-day-sensor-sandbox.mjs';
import { sanitizeForPromptLine } from './lib/investigation-sanitize.mjs';
import {
  buildNoveltyEntry,
  buildNoveltyIndex,
  evaluateFourGateGauntlet,
  INTERNAL_PIPELINE_CORROBORATION_LABELS,
} from './lib/investigation-gauntlet.mjs';
import {
  assessOutcomeSlaHealth,
  clampForecastProbability,
  computeDomainBaseRate,
  evaluateTripwireOutcome,
  verifyTripwireAgainstSensorOutcome,
} from './lib/investigation-brier.mjs';
import { notificationQueueingEnabled } from './shared/notification-dedup.cjs';
import { publisherFamilyFor } from './shared/publisher-families.js';
import { wireAwareFamilyFor } from './shared/wire-reprints.js';

export const canonicalKey = 'investigations:index:v1';
export const CACHE_TTL = 14_400; // 4h (> 90m health maxStaleMin and > 3x 30m cron interval)
export const ACTIVATION_KEY = 'seed-activated:investigations:index';

const SENSORS_LIST_KEY = 'investigations:sensors:v1';
const DETAIL_KEY_PREFIX = 'investigations:detail:v1:';
const SENSOR_KEY_PREFIX = 'investigations:sensor:v1:';
const WORKER_CONCURRENCY = 4;
const WORKER_USER_AGENT = 'WorldMonitor-InvestigationsWorker/1.0 (+https://www.worldmonitor.app)';
const SLA_WINDOW_MS = 72 * 3_600_000;
const BRIER_HISTORY_WINDOW_MS = 180 * 86_400_000;
const POLL_JITTER_SLACK_MS = 120_000;
export const INTERNAL_CORRELATION_SENSOR_ID = 'wm-correlation-cards';
const OPEN_INVESTIGATION_STATUSES = new Set([
  'shadow_only', 'active', 'tripwire_triggered', 'tripwire_expired', 'resolution_deferred',
]);
const CORRELATION_DOMAIN_BUCKETS = ['military', 'escalation', 'economic', 'disaster'];
const CORRELATION_CANDIDATE_MIN_SCORE = 25;
const CORRELATION_MAX_AGE_MS = 30 * 60_000;
const CORRELATION_DOMAIN_INPUT_POLICIES = Object.freeze({
  military: [[['military:flights:v1', 30], ['military:flights:stale:v1', 30]]],
  escalation: [
    [['unrest:events:v1', 120]],
    [['infra:outages:v1', 30]],
    [['news:insights:v1', 30]],
    [['news:insights:v1:pool', 30]],
  ],
  economic: [
    [['market:stocks-bootstrap:v1', 30]],
    [['market:commodities-bootstrap:v1', 30]],
    [['market:crypto:v1', 30]],
    [['news:insights:v1', 30]],
    [['news:insights:v1:pool', 30]],
  ],
  disaster: [
    [['seismology:earthquakes:v1', 30]],
    [['infra:outages:v1', 30]],
    [['unrest:events:v1', 120]],
  ],
});

const TRIPWIRE_STATUS_BY_INVESTIGATION_STATUS = {
  tripwire_triggered: 'triggered',
  tripwire_expired: 'expired',
  resolved_true: 'resolved_true',
  resolved_false: 'resolved_false',
  resolution_deferred: 'resolution_deferred',
  retracted: 'retracted',
};

const cachedTripwiresBySnapshot = new WeakMap();

function isShadowMode(env = process.env) {
  return env.SHADOW_ENABLED !== 'false';
}

function isSeedEnvelopeFresh(rawParsed, maxAgeMs, nowMs) {
  if (!rawParsed || typeof rawParsed !== 'object') return false;
  const { _seed } = unwrapEnvelope(rawParsed);
  if (!_seed) return true;
  if (_seed.state === 'ERROR') return false;
  if (maxAgeMs > 0) {
    if (!Number.isFinite(_seed.fetchedAt)) return false;
    if (nowMs - _seed.fetchedAt > maxAgeMs || _seed.fetchedAt > nowMs + 5 * 60_000) return false;
  }
  return true;
}

async function readUpstashEnvelope(creds, key, maxAgeMs = 0, nowMs = Date.now()) {
  if (!creds) return null;
  try {
    const resp = await defaultRedisPipeline([['GET', key]]);
    const raw = resp?.[0]?.result;
    if (typeof raw !== 'string') return null;
    const parsed = JSON.parse(raw);
    if (!isSeedEnvelopeFresh(parsed, maxAgeMs, nowMs)) return null;
    return unwrapEnvelope(parsed).data ?? parsed;
  } catch {
    return null;
  }
}

function correlationDomain(investigation) {
  return String(investigation?.domain ?? '').trim().toLowerCase();
}

function openCorrelationDomains(investigations) {
  const domains = new Set();
  for (const inv of investigations) {
    if (inv?.sensorId !== INTERNAL_CORRELATION_SENSOR_ID || !OPEN_INVESTIGATION_STATUSES.has(inv.status)) continue;
    const domain = correlationDomain(inv);
    // Keep the full check for unknown domains without assigning them a health verdict.
    if (!CORRELATION_DOMAIN_BUCKETS.includes(domain)) return CORRELATION_DOMAIN_BUCKETS;
    domains.add(domain);
  }
  return CORRELATION_DOMAIN_BUCKETS.filter((domain) => domains.has(domain));
}

async function assessCorrelationDomainInputsHealth(domains, creds, nowMs, deps = {}) {
  if (deps.domainInputsHealthy !== undefined) {
    if (typeof deps.domainInputsHealthy === 'boolean') {
      return Object.fromEntries(CORRELATION_DOMAIN_BUCKETS.map((d) => [d, deps.domainInputsHealthy]));
    }
    if (deps.domainInputsHealthy && typeof deps.domainInputsHealthy === 'object') {
      return Object.fromEntries(CORRELATION_DOMAIN_BUCKETS.map((d) => [d, deps.domainInputsHealthy[d] === true]));
    }
  }
  const failClosed = Object.fromEntries(CORRELATION_DOMAIN_BUCKETS.map((d) => [d, false]));
  if (!creds) return failClosed;

  const groups = domains.flatMap((domain) => CORRELATION_DOMAIN_INPUT_POLICIES[domain]);
  const uniqueKeys = [...new Set(groups.flat().map(([key]) => key))];
  try {
    const pipeline = typeof deps.redisPipeline === 'function' ? deps.redisPipeline : defaultRedisPipeline;
    const resp = await pipeline(uniqueKeys.map((k) => ['GET', k]));
    if (!Array.isArray(resp) || resp.length !== uniqueKeys.length) return failClosed;
    const parsedByKey = new Map();
    for (let idx = 0; idx < uniqueKeys.length; idx += 1) {
      const raw = resp[idx]?.result;
      if (typeof raw !== 'string') continue;
      try {
        parsedByKey.set(uniqueKeys[idx], JSON.parse(raw));
      } catch {
        // Invalid JSON counts as unhealthy.
      }
    }
    const isInputKeyFresh = (key, maxAgeMin) => {
      const parsed = parsedByKey.get(key);
      if (!parsed) return false;
      const { _seed, data } = unwrapEnvelope(parsed);
      if (!data || !isSeedEnvelopeFresh(parsed, maxAgeMin * 60_000, nowMs)) return false;
      if (!_seed && !Array.isArray(data)) {
        const rawTs = data.fetchedAt ?? data.generatedAt ?? data.computedAt ?? data.updatedAt;
        const ts = typeof rawTs === 'number'
          ? rawTs
          : (typeof rawTs === 'string' && rawTs.trim() !== '' ? Date.parse(rawTs) : NaN);
        if (!Number.isFinite(ts) || ts <= 0 || nowMs - ts > maxAgeMin * 60_000 || ts > nowMs + 5 * 60_000) {
          return false;
        }
      }
      return true;
    };
    const result = {};
    for (const domain of domains) {
      result[domain] = CORRELATION_DOMAIN_INPUT_POLICIES[domain].every((alternatives) =>
        alternatives.some(([key, maxAgeMin]) => isInputKeyFresh(key, maxAgeMin)),
      );
    }
    return result;
  } catch {
    return failClosed;
  }
}

async function fetchConvexWorkerState(nowMs, env = process.env) {
  const siteUrl = resolveConvexSiteUrl(env);
  const relaySecret = env.RELAY_SHARED_SECRET ?? '';
  if (!siteUrl || !relaySecret) {
    throw new Error('[investigations] Missing CONVEX_SITE_URL or RELAY_SHARED_SECRET');
  }

  const resp = await globalThis.fetch(new URL('/relay/investigations/worker-state', siteUrl), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${relaySecret}`,
      'User-Agent': WORKER_USER_AGENT,
    },
    body: JSON.stringify({
      limit: 100,
      sinceMs: nowMs - SLA_WINDOW_MS,
      brierSinceMs: nowMs - BRIER_HISTORY_WINDOW_MS,
    }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!resp.ok) {
    throw new Error(`[investigations] worker-state HTTP ${resp.status}`);
  }
  const json = await resp.json();
  return {
    investigations: Array.isArray(json?.investigations) ? json.investigations : [],
    brierInvestigations: Array.isArray(json?.brierInvestigations) ? json.brierInvestigations : [],
    sensors: Array.isArray(json?.sensors) ? json.sensors : [],
    tripwires: Array.isArray(json?.tripwires) ? json.tripwires : [],
    recentBrierRecords: Array.isArray(json?.recentBrierRecords) ? json.recentBrierRecords : [],
  };
}

function hasConvexRelayConfig(env = process.env) {
  return Boolean(resolveConvexSiteUrl(env) && (env.RELAY_SHARED_SECRET ?? ''));
}

async function postConvexRelayResult(path, payload, env = process.env) {
  const siteUrl = resolveConvexSiteUrl(env);
  const secret = env.RELAY_SHARED_SECRET ?? '';
  if (!siteUrl || !secret) return { ok: false, status: 0, data: null };
  try {
    const resp = await globalThis.fetch(new URL(path, siteUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${secret}`,
        'User-Agent': WORKER_USER_AGENT,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5_000),
    });
    if (!resp.ok) {
      console.warn(`[investigations] relay ${path} returned HTTP ${resp.status}`);
    }
    let data = null;
    try {
      data = await resp.json();
    } catch {
      data = null;
    }
    return { ok: resp.ok, status: resp.status, data };
  } catch (err) {
    console.warn(`[investigations] relay ${path} failed: ${err.message}`);
    return { ok: false, status: 0, data: null };
  }
}

const TRIPWIRE_EVENTS_QUEUE_KEY = 'wm:events:queue';
const TRIPWIRE_ENQUEUE_CLAIM_TTL_SECONDS = 30 * 86_400;
const ENQUEUE_TRIPWIRE_SCRIPT = [
  "if redis.call('EXISTS', KEYS[1]) == 1 then return 'EXISTS' end",
  "redis.call('RPUSH', KEYS[2], ARGV[1])",
  "redis.call('SET', KEYS[1], '1', 'EX', ARGV[2])",
  "return 'OK'",
].join('\n');

function tripwireOccurrenceClaimKey(coalesceKey, conditionRevision = 1) {
  return `tripwire:enqueued:${coalesceKey}:rev${conditionRevision}`;
}

function canEnqueueTripwireWithDeps(creds, deps = {}) {
  return Boolean(
    typeof deps.enqueueTripwireEvent === 'function'
    || typeof deps.redisEval === 'function'
    || typeof deps.redisPipeline === 'function'
    || ((creds?.restUrl ?? creds?.url) && creds?.token),
  );
}

export async function enqueueTripwireTriggeredEvent(inv, tripwire, nowMs, creds, deps = {}) {
  if (!notificationQueueingEnabled()) return false;
  const eventPayload = {
    eventType: 'investigation_tripwire_triggered',
    severity: 'high',
    investigationId: inv.investigationId,
    country: inv.countryIso2,
    payload: {
      investigationId: inv.investigationId,
      title: inv.title,
      condition: inv.tripwireCondition,
      conditionRevision: tripwire.conditionRevision ?? 1,
      domain: inv.domain,
      countryCode: inv.countryIso2,
      coalesceKey: tripwire.coalesceKey,
      forecastProbability: inv.forecastProbability,
      updatedAt: nowMs,
    },
  };
  if (typeof deps.enqueueTripwireEvent === 'function') {
    await deps.enqueueTripwireEvent(eventPayload);
    return true;
  }
  const hasRestCreds = Boolean((creds?.restUrl ?? creds?.url) && creds?.token);
  if (!deps.redisEval && !hasRestCreds) return false;
  const evalFn = deps.redisEval ?? defaultRedisEval;
  const occKey = tripwireOccurrenceClaimKey(tripwire.coalesceKey, tripwire.conditionRevision ?? 1);
  try {
    // Atomic check + RPUSH + 30d claim avoids duplicate appends across transition retries
    // as well as lost pushes if the process exits between claim and append.
    const result = await evalFn(
      ENQUEUE_TRIPWIRE_SCRIPT,
      [occKey, TRIPWIRE_EVENTS_QUEUE_KEY],
      [JSON.stringify(eventPayload), String(TRIPWIRE_ENQUEUE_CLAIM_TTL_SECONDS)],
      { timeoutMs: 3_000 },
    );
    if (result !== 'OK' && result !== 'EXISTS') {
      console.warn(`[investigations] tripwire event enqueue failed (${inv.investigationId}): eval returned ${JSON.stringify(result)}`);
      return false;
    }
    return true;
  } catch (err) {
    console.warn(`[investigations] tripwire event enqueue failed (${inv.investigationId}): ${err.message}`);
    return false;
  }
}

async function postConvexRelay(path, payload, env = process.env) {
  const res = await postConvexRelayResult(path, payload, env);
  return res.ok;
}

function projectCandidateMutationArgs(inv) {
  return {
    investigationId: inv.investigationId,
    domain: inv.domain,
    title: inv.title,
    ...(inv.countryIso2 ? { countryIso2: inv.countryIso2 } : {}),
    ...(inv.region ? { region: inv.region } : {}),
    thesisSummary: inv.thesisSummary,
    nullHypothesisSummary: inv.nullHypothesisSummary,
    status: inv.status,
    shadowOnly: inv.shadowOnly ?? inv.status === 'shadow_only',
    gateVerdicts: inv.gateVerdicts,
    evidenceItems: inv.evidenceItems,
    ...(inv.sensorId ? { sensorId: inv.sensorId } : {}),
    forecastProbability: inv.forecastProbability,
    baseRateBaseline: inv.baseRateBaseline,
    tripwireDeadline: inv.tripwireDeadline,
    tripwireCondition: inv.tripwireCondition,
    createdAt: inv.createdAt,
    updatedAt: inv.updatedAt,
  };
}

function projectSensorMutationArgs(sensor) {
  return {
    spec: sensor.spec,
    status: sensor.status,
    cleanShadowCount: sensor.cleanShadowCount ?? 0,
    consecutiveFailures: sensor.consecutiveFailures ?? 0,
    ...(sensor.lastErrorCode ? { lastErrorCode: sensor.lastErrorCode } : {}),
    ...(sensor.status === 'quarantined' && sensor.quarantineReason
      ? { quarantineReason: sensor.quarantineReason }
      : {}),
    ...(sensor.contentHash ? { contentHash: sensor.contentHash } : {}),
    ...(sensor.lastObservedAt !== undefined ? { lastObservedAt: sensor.lastObservedAt } : {}),
    ...(sensor.lastRunAt !== undefined ? { lastRunAt: sensor.lastRunAt } : {}),
    ...(sensor.lastSuccessAt !== undefined ? { lastSuccessAt: sensor.lastSuccessAt } : {}),
    ...(sensor.lastSignalTriggered !== undefined ? { lastSignalTriggered: sensor.lastSignalTriggered } : {}),
    updatedAt: sensor.updatedAt,
  };
}

function projectBrierMutationArgs(record) {
  return {
    investigationId: record.investigationId,
    domain: record.domain,
    forecastProbability: record.forecastProbability,
    baseRateBaseline: record.baseRateBaseline,
    outcome: record.outcome,
    resolvedAt: record.resolvedAt,
    isShadow: Boolean(record.isShadow),
  };
}

function buildPublicIndexInvestigation(inv) {
  return {
    investigationId: inv.investigationId,
    domain: inv.domain,
    title: inv.title,
    countryIso2: inv.countryIso2 ?? '',
    region: inv.region ?? '',
    thesisSummary: inv.thesisSummary,
    nullHypothesisSummary: inv.nullHypothesisSummary,
    status: inv.status,
    gateVerdicts: inv.gateVerdicts,
    evidenceItems: inv.evidenceItems,
    sensorId: inv.sensorId ?? '',
    forecastProbability: inv.forecastProbability,
    baseRateBaseline: inv.baseRateBaseline,
    tripwireDeadline: inv.tripwireDeadline,
    tripwireCondition: inv.tripwireCondition,
    retractionReason: inv.retractionReason ?? '',
    createdAt: inv.createdAt,
    updatedAt: inv.updatedAt,
  };
}

function buildStoredTripwireSummary(inv, storedTripwire, fetchedAt) {
  const mappedStatus = TRIPWIRE_STATUS_BY_INVESTIGATION_STATUS[inv.status] ?? 'armed';
  return {
    investigationId: inv.investigationId,
    deadlineAt: storedTripwire?.deadlineAt ?? inv.tripwireDeadline,
    condition: storedTripwire?.condition ?? inv.tripwireCondition,
    conditionRevision: Number.isFinite(storedTripwire?.conditionRevision) ? storedTripwire.conditionRevision : 1,
    status: storedTripwire?.status ?? mappedStatus,
    coalesceKey: storedTripwire?.coalesceKey ?? `tripwire:${inv.investigationId}:${inv.tripwireDeadline}`,
    deferralCount: Number.isFinite(storedTripwire?.deferralCount) ? storedTripwire.deferralCount : 0,
    lastCheckedAt: Number.isFinite(storedTripwire?.lastCheckedAt) ? storedTripwire.lastCheckedAt : fetchedAt,
    ...(storedTripwire?.triggeredConfirmed === true ? { triggeredConfirmed: true } : {}),
    updatedAt: Number.isFinite(storedTripwire?.updatedAt) ? storedTripwire.updatedAt : inv.updatedAt,
  };
}

export function correlationMetricNameForCard(cardId) {
  const raw = String(cardId ?? '').trim();
  const slug = raw.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'card';
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 8);
  return `corr_${slug.slice(0, 48)}_${digest}`;
}

function flattenCorrelationCards(correlationPayload) {
  if (!correlationPayload || typeof correlationPayload !== 'object') return [];
  if (Array.isArray(correlationPayload.cards)) return correlationPayload.cards;
  if (Array.isArray(correlationPayload.items)) return correlationPayload.items;
  const collected = [];
  for (const domain of CORRELATION_DOMAIN_BUCKETS) {
    const bucket = correlationPayload[domain];
    if (!Array.isArray(bucket)) continue;
    for (const card of bucket) {
      if (card && typeof card === 'object') collected.push({ domain, ...card });
    }
  }
  return collected;
}

function isCorrelationSnapshotFresh(correlationPayload, nowMs) {
  if (!correlationPayload || typeof correlationPayload !== 'object') return false;
  const computedAt = Number(correlationPayload.computedAt);
  if (!Number.isFinite(computedAt)) return false;
  if (nowMs - computedAt > CORRELATION_MAX_AGE_MS || computedAt > nowMs + 5 * 60_000) {
    return false;
  }
  return true;
}

function evaluateCorrelationCardOutcome(investigation, correlationPayload, domainInputsHealthy, nowMs) {
  if (!isCorrelationSnapshotFresh(correlationPayload, nowMs)) {
    return null;
  }
  const hasHealthyContainer = CORRELATION_DOMAIN_BUCKETS.some((d) => Array.isArray(correlationPayload[d]))
    || Array.isArray(correlationPayload.cards)
    || Array.isArray(correlationPayload.items);
  if (!hasHealthyContainer) return null;

  const invDomain = correlationDomain(investigation);
  const domainHealthy = domainInputsHealthy?.[invDomain] === true;
  const conditionLower = String(investigation?.tripwireCondition ?? '').toLowerCase();
  const metricMatch = conditionLower.match(/\b(corr_[a-z0-9_]+)\b/);
  if (!metricMatch) return null;
  const targetMetricName = metricMatch[1];

  const cards = flattenCorrelationCards(correlationPayload);
  for (const card of cards) {
    const metricName = correlationMetricNameForCard(card?.id);
    if (metricName === targetMetricName) {
      const scoreNum = Number(card.score ?? card.severityScore ?? 0);
      const outcome = {
        ok: true,
        observations: [
          {
            observedAt: Number.isFinite(card.timestamp) ? card.timestamp : correlationPayload.computedAt,
            metricName,
            metricValue: Number.isFinite(scoreNum) ? scoreNum : 0,
            unit: 'score',
            countryIso2: investigation?.countryIso2 ?? '',
          },
        ],
      };
      // If a domain's upstream inputs were incomplete in this snapshot or are currently unhealthy
      // and this live score fails to trigger, defer rather than letting partial-input drops resolve_false.
      if (
        (domainInputsHealthy?.[invDomain] === false || correlationPayload.domainInputsComplete?.[invDomain] === false)
        && !verifyTripwireAgainstSensorOutcome(investigation, outcome).triggered
      ) {
        return null;
      }
      return outcome;
    }
  }

  // Only treat an absent cluster as below-floor (< 20) when the correlation snapshot
  // is fresh, was computed from complete upstream domain inputs, AND every required
  // input feed for that domain is currently healthy/fresh.
  const snapshotInputsComplete = correlationPayload.domainInputsComplete?.[invDomain] === true;
  if (!domainHealthy || !snapshotInputsComplete || !Array.isArray(correlationPayload[invDomain])) {
    return null;
  }
  return {
    ok: true,
    observations: [
      {
        observedAt: correlationPayload.computedAt,
        metricName: targetMetricName,
        metricValue: 0,
        unit: 'score',
        countryIso2: investigation?.countryIso2 ?? '',
      },
    ],
  };
}

function parseStoryPubDateMs(rawPubDate, nowMs) {
  let ms;
  if (typeof rawPubDate === 'number') {
    ms = rawPubDate >= 1_000_000_000 && rawPubDate < 10_000_000_000 ? rawPubDate * 1000 : rawPubDate;
  } else if (typeof rawPubDate === 'string' && rawPubDate.trim().length > 0) {
    ms = Date.parse(rawPubDate);
  } else {
    return null;
  }
  if (!Number.isFinite(ms) || ms <= 0 || ms > nowMs + 5 * 60_000) {
    return null;
  }
  return ms;
}

function collectDistinctNewsEvidenceForCluster(
  newsPool,
  newsInsights,
  countryIso2,
  domain,
  nowMs,
  needed = 2,
) {
  if (!countryIso2) return [];
  const rawStories = [
    ...(Array.isArray(newsPool?.stories) ? newsPool.stories : []),
    ...(Array.isArray(newsInsights?.topStories) ? newsInsights.topStories : []),
  ];
  const entries = [];
  for (let idx = 0; idx < rawStories.length; idx += 1) {
    const story = rawStories[idx];
    if (!story || typeof story !== 'object') continue;
    const observedAt = parseStoryPubDateMs(story.pubDate, nowMs);
    if (observedAt === null) continue;
    const codes = Array.isArray(story.countryCodes) && story.countryCodes.length > 0
      ? story.countryCodes.map((c) => String(c).trim().toUpperCase())
      : [String(story.countryCode ?? '').trim().toUpperCase()].filter(Boolean);
    if (!codes.includes(countryIso2)) continue;
    const category = String(story.category ?? '').trim().toLowerCase();
    if (domain && category && category !== domain && domain !== 'escalation') continue;
    const title = sanitizeForPromptLine(story.primaryTitle ?? story.title ?? '').normalize('NFKC');
    if (!title) continue;
    const srcs = (
      Array.isArray(story.sources) && story.sources.length > 0
        ? story.sources
        : [story.primarySource ?? story.source].filter(Boolean)
    )
      .map((s) => sanitizeForPromptLine(String(s ?? '')).trim())
      .filter((s) => s && !INTERNAL_PIPELINE_CORROBORATION_LABELS.has(s.toLowerCase()));
    if (srcs.length === 0) continue;
    const rawLink = story.primaryLink ?? story.link ?? '';
    const link = typeof rawLink === 'string' && /^https?:\/\//i.test(rawLink.trim()) ? rawLink.trim() : undefined;
    for (const src of srcs) {
      entries.push({
        storyIdx: idx,
        source: src,
        title,
        normTitle: title.toLowerCase(),
        link: link ?? '',
        observedAt,
        explicitFamily: publisherFamilyFor(src) || src.toLowerCase(),
      });
    }
  }
  if (entries.length === 0) return [];

  const ff = wireAwareFamilyFor(entries, (e) => e.explicitFamily);
  const chosen = [];
  const seenFamilies = new Set();
  const seenStoryIndices = new Set();
  const seenTitles = [];
  const seenLinks = new Set();

  for (const entry of entries) {
    if (chosen.length >= needed) break;
    if (seenStoryIndices.has(entry.storyIdx)) continue;
    if (entry.link && seenLinks.has(entry.link)) continue;
    if (seenTitles.some((t) => entry.normTitle.includes(t) || t.includes(entry.normTitle))) continue;
    const family = ff(entry);
    if (!family || INTERNAL_PIPELINE_CORROBORATION_LABELS.has(family) || seenFamilies.has(family)) continue;

    seenFamilies.add(family);
    seenStoryIndices.add(entry.storyIdx);
    seenTitles.push(entry.normTitle);
    if (entry.link) seenLinks.add(entry.link);
    chosen.push({
      family,
      sourceName: entry.source,
      title: entry.title,
      link: entry.link || undefined,
      observedAt: entry.observedAt,
    });
  }
  return chosen;
}

const PROSE_DATE_MONTH_PATTERN = 'Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?';
const PROSE_DATE_RE = new RegExp(
  `\\b(?:\\d{4}-\\d{1,2}-\\d{1,2}|\\d{1,2}[/-]\\d{1,2}(?:[/-]\\d{2,4})?|(?:${PROSE_DATE_MONTH_PATTERN})\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:${PROSE_DATE_MONTH_PATTERN})\\.?(?:\\s+\\d{4})?)\\b`,
  'gi',
);
const PROSE_DIGIT_FACT_RE = /(?:[$€£¥]\s*)?\b\d[\d,]*(?:\.\d+)?(?:st|nd|rd|th)?(?:\s*(?:%|percent|thousands?|millions?|billions?|bil|trillions?)\b|[kmb]\b|%)?/gi;
const PROSE_NUMBER_WORDS = 'zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousands?|millions?|billions?|trillions?|dozens?';
const PROSE_NUMBER_WORD_RE = new RegExp(
  `\\b(?:${PROSE_NUMBER_WORDS})(?:[- ](?:${PROSE_NUMBER_WORDS}|and))*\\b(?:\\s+percent\\b)?`,
  'gi',
);

export function stripProseNumerals(text) {
  return String(text ?? '')
    .replace(/\([^)]*\d+[^)]*\)/g, '')
    .replace(PROSE_DATE_RE, '')
    .replace(PROSE_DIGIT_FACT_RE, '')
    .replace(PROSE_NUMBER_WORD_RE, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function estimateCorrelationForecastProbability({
  rawScore,
  signalCount = 2,
  pipelineCount = 2,
  baseRate = 0.2,
}) {
  const anchoredBase = clampForecastProbability(baseRate);
  const scoreFactor = Math.min(1, Math.max(0, (Number(rawScore ?? 0) - CORRELATION_CANDIDATE_MIN_SCORE) / 45));
  const depthFactor = Math.min(1, Math.max(0, (Math.max(1, Number(signalCount) || 1) - 2) / 14));
  const pipelineBonus = Math.min(0.05, Math.max(0, (Math.max(2, Number(pipelineCount) || 2) - 2) * 0.025));
  const strength = 0.55 * depthFactor + 0.45 * scoreFactor;
  const delta = Math.max(-0.08, Math.min(0.28, (strength - 0.25) * 0.34 + pipelineBonus));
  return clampForecastProbability(Math.round((anchoredBase + delta) * 100) / 100);
}

function normalizeSensorSourceUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const parsed = new URL(rawUrl.trim());
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return rawUrl.trim();
  }
}

function synthesizeCorroboratedCorrelationCandidates({
  correlationCards,
  newsPool,
  newsInsights,
  existingInvestigations,
  brierRecords,
  nowMs,
  maxCandidates = 2,
}) {
  if (!isCorrelationSnapshotFresh(correlationCards, nowMs)) return [];
  const cards = flattenCorrelationCards(correlationCards)
    .filter((card) => card && typeof card === 'object' && Array.isArray(card.signals) && card.signals.length >= 2)
    .sort((a, b) => Number(b.score ?? 0) - Number(a.score ?? 0));
  if (cards.length === 0) return [];

  const openKeys = new Set(
    (existingInvestigations ?? [])
      .filter((inv) => inv && !['gauntlet_rejected', 'retracted', 'resolved_true', 'resolved_false'].includes(inv.status))
      .map((inv) => `${String(inv.countryIso2 ?? '').toUpperCase()}:${String(inv.domain ?? '').toLowerCase()}`),
  );
  const existingIds = new Set((existingInvestigations ?? []).map((inv) => inv?.investigationId).filter(Boolean));
  const dateStamp = new Date(nowMs).toISOString().slice(0, 10).replace(/-/g, '');
  const proposals = [];

  for (const card of cards) {
    if (proposals.length >= maxCandidates) break;
    const rawScore = Number(card.score ?? card.severityScore ?? 0);
    if (!Number.isFinite(rawScore) || rawScore < CORRELATION_CANDIDATE_MIN_SCORE) continue;
    const roundedScore = Math.round(rawScore);
    const domain = String(card.domain ?? 'escalation').trim().toLowerCase();
    const rawCountry = Array.isArray(card.countries) && card.countries.length > 0
      ? card.countries[0]
      : (card.countryIso2 ?? card.country ?? '');
    const upperCountry = String(rawCountry ?? '').trim().toUpperCase();
    const countryIso2 = /^[A-Z]{2}$/.test(upperCountry) ? upperCountry : undefined;
    const dedupKey = `${countryIso2 ?? ''}:${domain}`;
    if (openKeys.has(dedupKey)) continue;

    // Track pipeline-level convergence separately and dedupe overlapping signal headlines.
    const pipelineConvergence = [];
    const seenPipelineSources = new Set();
    const seenSignalLabels = [];
    for (const sig of card.signals) {
      if (!sig || typeof sig !== 'object') continue;
      const rawLabel = typeof sig.label === 'string' ? sanitizeForPromptLine(sig.label).normalize('NFKC').toLowerCase() : '';
      if (rawLabel.length >= 8 && seenSignalLabels.some((lbl) => rawLabel.includes(lbl) || lbl.includes(rawLabel))) {
        continue;
      }
      if (rawLabel.length >= 8) seenSignalLabels.push(rawLabel);
      const src = sanitizeForPromptLine(String(sig.source ?? '')).trim().toLowerCase();
      if (!src || seenPipelineSources.has(src)) continue;
      seenPipelineSources.add(src);
      pipelineConvergence.push(src);
    }
    if (pipelineConvergence.length < 2) continue;

    const corroboratingStories = collectDistinctNewsEvidenceForCluster(
      newsPool,
      newsInsights,
      countryIso2,
      domain,
      nowMs,
      2,
    );
    if (corroboratingStories.length < 2) continue;

    const slug = String(card.id ?? `${countryIso2 || 'global'}-${domain}`).replace(/[^a-z0-9_-]/gi, '-').toLowerCase();
    const investigationId = `inv-corr-${slug}-${dateStamp}`.slice(0, 96);
    if (existingIds.has(investigationId)) continue;

    const [story0, story1] = corroboratingStories;
    const titleBase = sanitizeForPromptLine(card.title ?? `${domain} escalation in ${countryIso2 ?? 'global region'}`);
    const safeTitleProse = stripProseNumerals(titleBase) || `${domain} convergence`;
    const safeSourceName0 = stripProseNumerals(story0.sourceName) || story0.family;
    const safeSourceName1 = stripProseNumerals(story1.sourceName) || story1.family;
    const safeStoryTitle0 = stripProseNumerals(story0.title) || safeSourceName0;
    const safeStoryTitle1 = stripProseNumerals(story1.title) || safeSourceName1;
    const scopeLabel = `${countryIso2 ?? domain} ${domain}`.trim();

    const ev0 = {
      evidenceId: `ev-corr-0-${slug}`,
      kind: 'news',
      publisherFamily: story0.family,
      sourceName: story0.sourceName,
      value: String(roundedScore),
      unit: 'score',
      factText: `${safeStoryTitle0} (${safeSourceName0}) coincided with ${scopeLabel} correlation index ${roundedScore} score.`,
      ...(story0.link ? { sourceUrl: story0.link } : {}),
      observedAt: story0.observedAt,
      verdict: 'verified',
    };

    const ev1 = {
      evidenceId: `ev-corr-1-${slug}`,
      kind: 'news',
      publisherFamily: story1.family,
      sourceName: story1.sourceName,
      value: String(roundedScore),
      unit: 'score',
      factText: `${safeStoryTitle1} (${safeSourceName1}) corroborated ${scopeLabel} correlation index ${roundedScore} score.`,
      ...(story1.link ? { sourceUrl: story1.link } : {}),
      observedAt: story1.observedAt,
      verdict: 'verified',
    };

    const metricName = correlationMetricNameForCard(card.id ?? slug);
    const holdThreshold = Math.max(20, Math.round(roundedScore * 0.75));
    const { baseRate } = computeDomainBaseRate(domain, brierRecords, nowMs);
    const forecastProbability = estimateCorrelationForecastProbability({
      rawScore,
      signalCount: card.signals.length,
      pipelineCount: pipelineConvergence.length,
      baseRate,
    });

    openKeys.add(dedupKey);
    existingIds.add(investigationId);
    proposals.push({
      investigationId,
      domain,
      title: `${safeTitleProse} (index ${roundedScore})`,
      ...(countryIso2 ? { countryIso2 } : {}),
      ...(card.region ? { region: String(card.region) } : {}),
      pipelineConvergence,
      thesisSummary: `${safeStoryTitle0} (${safeSourceName0}) coincided with the ${scopeLabel} correlation index reaching ${roundedScore}. Independent reporting from ${safeSourceName1} (${safeStoryTitle1}) corroborated the index elevation.`,
      nullHypothesisSummary: `Observed ${domain} reporting and multi-pipeline activity in ${countryIso2 ?? 'this cluster'} may cool below threshold before the tripwire window ends.`,
      evidenceItems: [ev0, ev1],
      sensorId: INTERNAL_CORRELATION_SENSOR_ID,
      forecastProbability,
      baseRateBaseline: baseRate,
      tripwireDeadline: nowMs + 48 * 3_600_000,
      tripwireCondition: `${metricName} stays above ${holdThreshold} ${RECALIBRATED_TRIPWIRE_SUSTAIN_PHRASE}`,
    });
  }

  return proposals;
}

function synthesizeCandidateFromBlindSpot(spot, discoveryResult, nowMs, baseRateBaseline) {
  const obs = discoveryResult.pollResult?.observations?.[0];
  if (!obs) return null;
  const country = spot.countryIso2 || obs.countryIso2 || 'GLOBAL';
  const safeSpotSummary = stripProseNumerals(sanitizeForPromptLine(spot.summary)) || `${spot.domain} anomaly`;
  const metricText = `${obs.metricName} (${country}) recorded ${obs.metricValue} ${obs.unit} alongside ${safeSpotSummary}`;
  return {
    investigationId: `inv-${spot.blindSpotId}`.replace(/[^a-z0-9_-]/gi, '-').toLowerCase().slice(0, 96),
    domain: spot.domain,
    title: `${safeSpotSummary} (${obs.metricName} ${obs.metricValue} ${obs.unit})`,
    countryIso2: /^[A-Z]{2}$/.test(country) ? country : undefined,
    region: spot.region || undefined,
    thesisSummary: `Detected ${obs.metricValue} ${obs.unit} shift on ${obs.metricName} alongside ${safeSpotSummary}.`,
    nullHypothesisSummary: `Temporary reporting lag in ${spot.domain} could revert within the next observation window.`,
    evidenceItems: [
      {
        evidenceId: `ev-${discoveryResult.spec.sensorId}`,
        kind: 'sensor',
        publisherFamily: discoveryResult.spec.sensorId,
        value: String(obs.metricValue),
        unit: String(obs.unit),
        factText: metricText,
        ...(obs.recordUrl ? { sourceUrl: obs.recordUrl } : {}),
        observedAt: obs.observedAt,
        verdict: 'verified',
      },
    ],
    sensorId: discoveryResult.spec.sensorId,
    forecastProbability: clampForecastProbability(Math.round((clampForecastProbability(baseRateBaseline) + 0.08) * 100) / 100),
    baseRateBaseline,
    tripwireDeadline: nowMs + 72 * 3_600_000,
    tripwireCondition: `${obs.metricName} sustains abnormal deviation ${RECALIBRATED_TRIPWIRE_SUSTAIN_PHRASE}`,
  };
}

/**
 * Compute and publish the living investigations index, sensor summaries,
 * and shadow gauntlet diagnostics for the current cron tick.
 */
export async function fetchInvestigationsSnapshot(_context = {}, deps = {}) {
  const nowMs = Number.isFinite(deps.nowMs) ? deps.nowMs : Date.now();
  const env = deps.env ?? process.env;
  const allowOfflineMutation = !hasConvexRelayConfig(env) && deps.convexState !== undefined;
  const creds = deps.creds === undefined ? getOptionalUpstashCreds() : deps.creds;
  const shadowMode = isShadowMode(env);

  const [correlationCards, newsInsights, newsPool, convexState] = await Promise.all([
    deps.correlationCards !== undefined
      ? deps.correlationCards
      : readUpstashEnvelope(creds, 'correlation:cards-bootstrap:v1', CORRELATION_MAX_AGE_MS, nowMs),
    deps.newsInsights !== undefined
      ? deps.newsInsights
      : readUpstashEnvelope(creds, 'news:insights:v1'),
    deps.newsPool !== undefined
      ? deps.newsPool
      : readUpstashEnvelope(creds, 'news:insights:v1:pool'),
    deps.convexState !== undefined
      ? deps.convexState
      : fetchConvexWorkerState(nowMs, env),
  ]);

  const investigations = [...(convexState.investigations ?? [])];
  const domains = openCorrelationDomains(investigations);
  const correlationDomainInputsHealthy = domains.length
    ? await assessCorrelationDomainInputsHealth(domains, creds, nowMs, deps)
    : undefined;
  const rawSensors = [...(convexState.sensors ?? [])];
  const brierRecords = [...(convexState.recentBrierRecords ?? [])];
  const tripwiresByInvestigationId = new Map(
    (convexState.tripwires ?? [])
      .filter((t) => t?.investigationId)
      .map((t) => [t.investigationId, t]),
  );
  const scoredInvestigationIds = new Set(
    brierRecords.map((rec) => rec?.investigationId).filter(Boolean),
  );

  const sensorOutcomeMap = new Map();
  const sensorPollResults = await allSettledWithConcurrency(
    rawSensors,
    WORKER_CONCURRENCY,
    async (sensor) => {
      if (!sensor || sensor.status === 'quarantined' || sensor.status === 'retired' || !sensor.spec) {
        return { sensor, skipped: true };
      }
      const lastRunAt = Number.isFinite(sensor.lastRunAt)
        ? sensor.lastRunAt
        : (Number.isFinite(sensor.updatedAt) ? sensor.updatedAt : 0);
      const pollIntervalMs = (Number.isFinite(sensor.spec.pollIntervalMin) ? sensor.spec.pollIntervalMin : 30) * 60_000;
      // Allow a 2m cron jitter margin so 30m sensors do not skip ticks fired a few seconds early.
      const effectiveIntervalMs = Math.max(60_000, pollIntervalMs - POLL_JITTER_SLACK_MS);
      if (lastRunAt > 0 && nowMs - lastRunAt < effectiveIntervalMs) {
        return {
          sensor,
          pollResult: {
            ok: (sensor.consecutiveFailures ?? 0) === 0,
            signalTriggered: Boolean(sensor.lastSignalTriggered),
            cached: true,
          },
          skipped: false,
        };
      }
      const pollResult = await pollDeclarativeSensor(sensor.spec, {
        nowMs,
        ...(deps.sensorSandboxOptions ?? {}),
      });
      const lifecycle = advanceSensorLifecycle(sensor, pollResult, nowMs);
      const merged = { ...sensor, ...lifecycle };
      const synced = await postConvexRelay('/relay/investigations/sensor', projectSensorMutationArgs(merged), env);
      return {
        sensor: synced || allowOfflineMutation ? merged : sensor,
        pollResult,
        skipped: false,
      };
    },
  );

  const updatedSensors = [];
  for (const outcome of sensorPollResults) {
    if (outcome.status !== 'fulfilled') continue;
    const { sensor, pollResult, skipped } = outcome.value;
    updatedSensors.push(sensor);
    const id = sensor?.sensorId ?? sensor?.spec?.sensorId;
    if (id && !skipped && pollResult) {
      sensorOutcomeMap.set(id, pollResult);
    }
  }

  const sensorStatusById = new Map(
    updatedSensors.map((s) => [s?.sensorId ?? s?.spec?.sensorId, s?.status]),
  );

  for (let i = 0; i < investigations.length; i += 1) {
    const inv = investigations[i];
    if (!inv) continue;
    if (
      (inv.status === 'resolved_true' || inv.status === 'resolved_false')
      && !scoredInvestigationIds.has(inv.investigationId)
    ) {
      const retryRecord = {
        investigationId: inv.investigationId,
        domain: inv.domain,
        forecastProbability: inv.forecastProbability,
        baseRateBaseline: inv.baseRateBaseline,
        outcome: inv.status === 'resolved_true' ? 1 : 0,
        resolvedAt: Number.isFinite(inv.resolvedAt) ? inv.resolvedAt : (inv.updatedAt ?? nowMs),
        isShadow: Boolean(inv.shadowOnly ?? inv.isShadow),
      };
      const saved = await postConvexRelay('/relay/investigations/brier', projectBrierMutationArgs(retryRecord), env);
      if (saved) {
        brierRecords.push(retryRecord);
        scoredInvestigationIds.add(inv.investigationId);
      }
      continue;
    }

    if (!OPEN_INVESTIGATION_STATUSES.has(inv.status)) {
      continue;
    }
    const sensorId = inv.sensorId;
    const isInternalCorrelation = sensorId === INTERNAL_CORRELATION_SENSOR_ID;
    const sensorStatus = sensorId && !isInternalCorrelation ? sensorStatusById.get(sensorId) : undefined;
    const sensorOutcome = isInternalCorrelation
      ? evaluateCorrelationCardOutcome(inv, correlationCards, correlationDomainInputsHealthy, nowMs)
      : (sensorId ? sensorOutcomeMap.get(sensorId) : undefined);
    // Respect pollIntervalMin cache skips: do not falsely defer an investigation whose
    // healthy sensor simply waited for its next scheduled poll interval.
    if (sensorOutcome?.cached === true && sensorOutcome.ok === true) {
      continue;
    }
    const tripwireCheck = verifyTripwireAgainstSensorOutcome(inv, sensorOutcome);
    const sensorMissingOrBroken = !sensorId || !tripwireCheck.compatible || Boolean(
      (!isInternalCorrelation && (sensorStatus === 'quarantined' || sensorStatus === 'retired')) ||
      !sensorOutcome ||
      !sensorOutcome.ok
    );
    const rawTriggered = !sensorMissingOrBroken && tripwireCheck.triggered;
    const existingTripwire = tripwiresByInvestigationId.get(inv.investigationId);
    const evaluatedConditionRevision = existingTripwire?.conditionRevision ?? 1;
    const resolution = evaluateTripwireOutcome(inv, {
      nowMs,
      upstreamUnavailable: sensorMissingOrBroken,
      triggered: rawTriggered,
      signalTriggeredSince: existingTripwire?.signalTriggeredSince,
      priorTriggered: existingTripwire?.triggeredConfirmed === true || inv.triggeredConfirmed === true,
    });

    // Clear any unconfirmed sustain timer when verification defers so intermittent
    // outages cannot bridge an early trigger into a false sustained match at deadline.
    if (
      sensorMissingOrBroken
      && existingTripwire
      && existingTripwire.signalTriggeredSince !== undefined
      && existingTripwire.triggeredConfirmed !== true
      && inv.triggeredConfirmed !== true
      && inv.status !== 'tripwire_triggered'
    ) {
      const clearRes = await postConvexRelayResult('/relay/investigations/tripwire-observation', {
        investigationId: inv.investigationId,
        triggered: false,
        checkedAt: nowMs,
        conditionRevision: evaluatedConditionRevision,
      }, env);
      if ((clearRes.ok && clearRes.data?.stale !== true) || allowOfflineMutation) {
        tripwiresByInvestigationId.set(inv.investigationId, {
          ...existingTripwire,
          lastCheckedAt: nowMs,
          updatedAt: nowMs,
          signalTriggeredSince: undefined,
        });
      }
    }

    if (resolution.steps.length === 0 && !sensorMissingOrBroken && existingTripwire) {
      // Retry durable idempotent enqueue if a prior committed tripwire_triggered transition
      // failed while enqueueing; atomic Lua EVAL returns 'EXISTS' when already queued.
      const invShadow = Boolean(inv.shadowOnly ?? inv.status === 'shadow_only');
      if (inv.status === 'tripwire_triggered' && !invShadow && existingTripwire.triggeredConfirmed === true && canEnqueueTripwireWithDeps(creds, deps)) {
        await enqueueTripwireTriggeredEvent(inv, existingTripwire, nowMs, creds, deps);
      }
      const nextSince = rawTriggered ? (existingTripwire.signalTriggeredSince ?? nowMs) : undefined;
      if (nextSince !== existingTripwire.signalTriggeredSince) {
        const obsRes = await postConvexRelayResult('/relay/investigations/tripwire-observation', {
          investigationId: inv.investigationId,
          triggered: rawTriggered,
          checkedAt: nowMs,
          conditionRevision: evaluatedConditionRevision,
        }, env);
        if (obsRes.ok && obsRes.data?.stale === true) {
          tripwiresByInvestigationId.set(inv.investigationId, {
            ...existingTripwire,
            lastCheckedAt: Number.isFinite(obsRes.data.lastCheckedAt)
              ? obsRes.data.lastCheckedAt
              : existingTripwire.lastCheckedAt,
            conditionRevision: Number.isFinite(obsRes.data.conditionRevision)
              ? obsRes.data.conditionRevision
              : evaluatedConditionRevision,
            signalTriggeredSince: typeof obsRes.data.signalTriggeredSince === 'number'
              ? obsRes.data.signalTriggeredSince
              : undefined,
          });
        } else if ((obsRes.ok && obsRes.data?.stale !== true) || allowOfflineMutation) {
          tripwiresByInvestigationId.set(inv.investigationId, {
            ...existingTripwire,
            lastCheckedAt: nowMs,
            updatedAt: nowMs,
            signalTriggeredSince: nextSince,
          });
        }
      }
      continue;
    }

    let resolvedAtomicSuccess = false;
    for (const stepStatus of resolution.steps) {
      const isTerminalOutcome = stepStatus === 'resolved_true' || stepStatus === 'resolved_false';
      const currentShadow = Boolean(investigations[i].shadowOnly ?? investigations[i].status === 'shadow_only');
      const prevTripwire = tripwiresByInvestigationId.get(inv.investigationId);
      const pendingTripwire = {
        ...(prevTripwire ?? {}),
        investigationId: inv.investigationId,
        deadlineAt: prevTripwire?.deadlineAt ?? inv.tripwireDeadline,
        condition: prevTripwire?.condition ?? inv.tripwireCondition,
        conditionRevision: prevTripwire?.conditionRevision ?? 1,
        coalesceKey: prevTripwire?.coalesceKey ?? `tripwire:${inv.investigationId}:${inv.tripwireDeadline}`,
      };
      const canEnqueueTripwire = canEnqueueTripwireWithDeps(creds, deps);
      const priorTriggered = Boolean(
        investigations[i].triggeredConfirmed === true
        || prevTripwire?.triggeredConfirmed === true,
      );
      const shouldEnqueueTripwire =
        stepStatus === 'tripwire_triggered'
        || (stepStatus === 'resolved_true' && !priorTriggered);
      const transitioned = await postConvexRelay('/relay/investigations/transition', {
        investigationId: inv.investigationId,
        nextStatus: stepStatus,
        updatedAt: nowMs,
        ...(isTerminalOutcome ? { recordBrier: true } : {}),
        ...(existingTripwire ? { expectedConditionRevision: evaluatedConditionRevision } : {}),
      }, env);
      if (!transitioned) break;
      const preservedShadow = stepStatus === 'active' ? false : currentShadow;
      if (shouldEnqueueTripwire && !preservedShadow && canEnqueueTripwire) {
        await enqueueTripwireTriggeredEvent(investigations[i], pendingTripwire, nowMs, creds, deps);
      }
      const confirmedTrigger = Boolean(
        stepStatus === 'tripwire_triggered'
        || stepStatus === 'resolved_true'
        || investigations[i].triggeredConfirmed === true
        || tripwiresByInvestigationId.get(inv.investigationId)?.triggeredConfirmed === true,
      );
      investigations[i] = {
        ...investigations[i],
        status: stepStatus,
        shadowOnly: preservedShadow,
        ...(confirmedTrigger ? { triggeredConfirmed: true } : {}),
        updatedAt: nowMs,
        ...(isTerminalOutcome ? { resolvedAt: nowMs } : {}),
      };
      const nextTripwireStatus = TRIPWIRE_STATUS_BY_INVESTIGATION_STATUS[stepStatus] ?? prevTripwire?.status ?? 'armed';
      const nextTripwire = {
        ...pendingTripwire,
        status: nextTripwireStatus,
        deferralCount: (prevTripwire?.deferralCount ?? 0) + (nextTripwireStatus === 'resolution_deferred' && prevTripwire?.status !== 'resolution_deferred' ? 1 : 0),
        ...(confirmedTrigger ? { triggeredConfirmed: true } : {}),
        lastCheckedAt: nowMs,
        updatedAt: nowMs,
      };
      tripwiresByInvestigationId.set(inv.investigationId, nextTripwire);
      if (isTerminalOutcome) {
        resolvedAtomicSuccess = true;
      }
    }
    if (resolution.brierRecord && resolvedAtomicSuccess && !scoredInvestigationIds.has(inv.investigationId)) {
      brierRecords.push(resolution.brierRecord);
      scoredInvestigationIds.add(inv.investigationId);
    }
  }

  const blindSpots = findBlindSpots(correlationCards, newsInsights, investigations, 3);
  const verifiedSensorIds = new Set(
    updatedSensors
      .filter((s) => s && s.status === 'active')
      .map((s) => s.sensorId ?? s.spec?.sensorId)
      .filter(Boolean),
  );

  let addedInvestigations = [];
  let noScoredOverride;
  let sensorsDiscovered = 0;
  let gauntletRejectedCount = 0;
  const discoveryDiagnostics = [];
  const gauntletRejections = [];
  if (typeof deps.evaluateCandidates === 'function') {
    const custom = await deps.evaluateCandidates({
      blindSpots,
      investigations,
      sensors: updatedSensors,
      shadowMode,
      nowMs,
    });
    addedInvestigations = custom.addedInvestigations ?? [];
    noScoredOverride = custom.noScoredWithinSla;
  } else {
    const hasExplicitProposals = Array.isArray(deps.candidateProposals) && deps.candidateProposals.length > 0;
    // Base rates come only from the recalibrated #11556 cohort; Brier records
    // from forecasts made before it would anchor new forecasts to the old regime.
    // brierInvestigations carries the cohort anchors of Brier records whose
    // investigations fell outside the worker's recent window.
    const cohortBrierRecords = filterShadowCohortBrierRecords(
      brierRecords,
      [...investigations, ...(convexState.brierInvestigations ?? [])],
    );
    const proposals = hasExplicitProposals ? [...deps.candidateProposals] : [];
    const enableLiveDiscovery = deps.enableLiveDiscovery !== undefined
      ? deps.enableLiveDiscovery === true
      : env.INVESTIGATIONS_LIVE_DISCOVERY !== 'false';
    const enableCuratedFallback = deps.enableCuratedFallback !== undefined
      ? deps.enableCuratedFallback === true
      : (!deps.sensorLlmCall && env.INVESTIGATIONS_CURATED_FALLBACK !== 'false');
    const enableCorroboratedSynthesis = deps.enableCorroboratedSynthesis !== undefined
      ? deps.enableCorroboratedSynthesis === true
      : (!hasExplicitProposals && enableLiveDiscovery);
    const knownSensorsById = new Map();
    const knownSensorsByUrl = new Map();
    for (const sensor of [...rawSensors, ...updatedSensors]) {
      const id = sensor?.sensorId ?? sensor?.spec?.sensorId;
      if (id) knownSensorsById.set(id, sensor);
      const urlKey = normalizeSensorSourceUrl(sensor?.spec?.sourceUrl);
      if (urlKey && !knownSensorsByUrl.has(urlKey)) {
        knownSensorsByUrl.set(urlKey, sensor);
      }
    }
    const claimedDiscoveryIds = new Set();
    const claimedDiscoveryUrls = new Set();
    const resolveDiscoverySensor = (spec) => {
      const id = spec.sensorId;
      const urlKey = normalizeSensorSourceUrl(spec.sourceUrl);
      const existing = knownSensorsById.get(id);
      if (existing) {
        const existingUrlKey = normalizeSensorSourceUrl(existing.spec?.sourceUrl);
        if (existingUrlKey && existingUrlKey === urlKey) {
          return {
            action: 'reuse',
            sensor: existing,
            pollResult: sensorOutcomeMap.get(id),
          };
        }
        console.warn(`[investigations] Skipping colliding discovered sensorId=${id}`);
        return { action: 'skip', reason: 'sensor_id_collision' };
      }
      if (claimedDiscoveryIds.has(id)) {
        return { action: 'skip', reason: 'sensor_id_collision' };
      }
      if (urlKey && (knownSensorsByUrl.has(urlKey) || claimedDiscoveryUrls.has(urlKey))) {
        console.warn(`[investigations] Skipping duplicate sensor sourceUrl for sensorId=${id}`);
        return { action: 'skip', reason: 'duplicate_source_url' };
      }
      claimedDiscoveryIds.add(id);
      if (urlKey) claimedDiscoveryUrls.add(urlKey);
      return { action: 'create' };
    };
    const releaseDiscoveryClaim = (spec) => {
      if (!spec) return;
      if (spec.sensorId) claimedDiscoveryIds.delete(spec.sensorId);
      const urlKey = normalizeSensorSourceUrl(spec.sourceUrl);
      if (urlKey) claimedDiscoveryUrls.delete(urlKey);
    };
    const tryCuratedSensorFallback = async (spot) => {
      for (const spec of selectCuratedSensorSpecs(spot, knownSensorsById, claimedDiscoveryIds)) {
        const res = resolveDiscoverySensor(spec);
        if (res.action === 'skip') continue;
        if (res.action === 'reuse' && res.sensor) {
          const usableObservations = Array.isArray(res.pollResult?.observations) && res.pollResult.observations.length > 0;
          if (!res.pollResult?.ok || !usableObservations) {
            claimedDiscoveryIds.add(spec.sensorId);
            continue;
          }
          return {
            ok: true,
            spec: res.sensor.spec ?? spec,
            pollResult: res.pollResult,
            lifecycle: res.sensor,
            reusedExisting: true,
          };
        }
        const dryRun = await pollDeclarativeSensor(spec, {
          nowMs,
          ...(deps.sensorSandboxOptions ?? {}),
        });
        if (dryRun.ok) {
          return {
            ok: true,
            spec,
            pollResult: dryRun,
            lifecycle: advanceSensorLifecycle(
              { status: 'dry_run_validating', consecutiveFailures: 0, cleanShadowCount: 0 },
              dryRun,
              nowMs,
            ),
            curatedFallback: true,
          };
        }
      }
      return null;
    };

    if (proposals.length === 0 && enableLiveDiscovery && blindSpots.length > 0) {
      const discoveryOutcomes = await allSettledWithConcurrency(
        blindSpots,
        WORKER_CONCURRENCY,
        async (spot) => {
          let disc = await proposeAndDryRunSensor(spot, {
            nowMs,
            llmCall: deps.sensorLlmCall,
            ...(deps.sensorSandboxOptions ?? {}),
            resolveExistingSensor: resolveDiscoverySensor,
          });
          if (!disc.ok && disc.spec && !disc.reusedExisting) {
            releaseDiscoveryClaim(disc.spec);
          }
          if ((!disc.ok || !disc.spec) && enableCuratedFallback) {
            const llmErr = disc.errorCode || 'unknown';
            const rescued = await tryCuratedSensorFallback(spot);
            if (rescued) {
              discoveryDiagnostics.push(`${spot.blindSpotId}:${llmErr}->curated:${rescued.spec.sensorId}`);
              disc = rescued;
            } else {
              discoveryDiagnostics.push(`${spot.blindSpotId}:${llmErr}`);
            }
          } else if (!disc.ok || !disc.spec) {
            discoveryDiagnostics.push(`${spot.blindSpotId}:${disc.errorCode || 'failed'}`);
          }
          if (!disc.ok || !disc.spec) return null;
          if (!disc.reusedExisting) {
            const newSensor = {
              spec: disc.spec,
              ...disc.lifecycle,
              sensorId: disc.spec.sensorId,
            };
            const synced = await postConvexRelay('/relay/investigations/sensor', projectSensorMutationArgs(newSensor), env);
            if (!synced && !allowOfflineMutation) {
              return null;
            }
            sensorsDiscovered += 1;
            updatedSensors.push(newSensor);
            if (newSensor.status === 'active') {
              verifiedSensorIds.add(disc.spec.sensorId);
            }
          } else {
            const existingSensor = disc.lifecycle;
            if (existingSensor?.status === 'active') {
              verifiedSensorIds.add(disc.spec.sensorId);
            }
          }
          if (disc.pollResult?.signalTriggered !== true) {
            return null;
          }
          const { baseRate } = computeDomainBaseRate(spot.domain, cohortBrierRecords, nowMs);
          return synthesizeCandidateFromBlindSpot(spot, disc, nowMs, baseRate);
        },
      );
      for (const out of discoveryOutcomes) {
        if (out.status === 'fulfilled' && out.value) proposals.push(out.value);
      }
    }

    const noveltyIndex = buildNoveltyIndex(investigations);
    const seenCandidateIds = new Set();
    const evaluateProposals = async (batch) => {
      for (const candidate of batch) {
        const candidateId = candidate?.investigationId;
        if (candidateId && seenCandidateIds.has(candidateId)) {
          continue;
        }
        if (candidateId) {
          seenCandidateIds.add(candidateId);
        }
        const normalizedCandidate = candidate && candidate.baseRateBaseline === undefined
          ? {
              ...candidate,
              baseRateBaseline: computeDomainBaseRate(candidate.domain, cohortBrierRecords, nowMs).baseRate,
            }
          : candidate;
        const verdict = await evaluateFourGateGauntlet(normalizedCandidate, {
          shadowMode,
          nowMs,
          noveltyIndex,
          verifiedSensorIds,
          criticLlm: deps.criticLlm,
        });
        if (verdict.accepted && verdict.investigation) {
          addedInvestigations.push(verdict.investigation);
          noveltyIndex.push(buildNoveltyEntry(verdict.investigation));
        } else {
          gauntletRejectedCount += 1;
          gauntletRejections.push(`${candidateId || 'unknown'}:${verdict.gateVerdicts?.rejectionReason || 'rejected'}`);
        }
      }
    };

    await evaluateProposals(proposals);

    if (enableCorroboratedSynthesis && addedInvestigations.length < 3) {
      const corroborated = synthesizeCorroboratedCorrelationCandidates({
        correlationCards,
        newsPool,
        newsInsights,
        existingInvestigations: [...investigations, ...addedInvestigations],
        brierRecords: cohortBrierRecords,
        nowMs,
        maxCandidates: Math.min(2, 3 - addedInvestigations.length),
      });
      await evaluateProposals(corroborated);
    }
  }

  // A rejected upsert drops the candidate from this snapshot. Name each one in
  // the tick summary so "added" is never read as "persisted".
  let persistedCount = 0;
  const persistFailures = [];
  await allSettledWithConcurrency(addedInvestigations, WORKER_CONCURRENCY, async (inv) => {
    const upsertRes = await postConvexRelayResult('/relay/investigations/upsert', projectCandidateMutationArgs(inv), env);
    if (!upsertRes.ok && !allowOfflineMutation) {
      const errorCode = typeof upsertRes.data?.error === 'string' ? upsertRes.data.error : 'unknown';
      persistFailures.push(`${inv.investigationId}:${upsertRes.status}:${errorCode}`);
      return;
    }
    persistedCount += 1;
    const existingIdx = investigations.findIndex((item) => item?.investigationId === inv.investigationId);
    if (existingIdx >= 0) {
      investigations[existingIdx] = inv;
    } else {
      investigations.push(inv);
    }
    const committedTripwire = upsertRes.data?.tripwire && typeof upsertRes.data.tripwire === 'object'
      ? upsertRes.data.tripwire
      : buildStoredTripwireSummary(inv, tripwiresByInvestigationId.get(inv.investigationId), nowMs);
    tripwiresByInvestigationId.set(inv.investigationId, committedTripwire);
  });

  const publicInvestigations = investigations
    .filter((inv) => isPublicInvestigationRecord(inv))
    .map(buildPublicIndexInvestigation);

  const recent72hBrier = brierRecords.filter(
    (rec) => rec && Number.isFinite(rec.resolvedAt) && rec.resolvedAt >= nowMs - SLA_WINDOW_MS,
  );
  const slaHealth = assessOutcomeSlaHealth(investigations, recent72hBrier, nowMs);

  const snapshot = {
    investigations: publicInvestigations,
    sensors: updatedSensors.map((s) => projectSensorSummary(s)).filter(Boolean),
    blindSpotCount: blindSpots.length,
    shadowMode,
    noScoredWithinSla: typeof noScoredOverride === 'boolean' ? noScoredOverride : slaHealth.noScoredWithinSla,
    fetchedAt: nowMs,
    dataAvailable: true,
  };
  cachedTripwiresBySnapshot.set(snapshot, tripwiresByInvestigationId);
  console.log(
    `[investigations] tick summary: shadowMode=${shadowMode} blindSpots=${blindSpots.length}`
    + ` totalInv=${investigations.length} publicInv=${publicInvestigations.length}`
    + ` sensors=${updatedSensors.length} (active=${verifiedSensorIds.size}, new=${sensorsDiscovered})`
    + ` added=${addedInvestigations.length} persisted=${persistedCount} rejected=${gauntletRejectedCount}`
    + ` brier=${brierRecords.length}`
    + (discoveryDiagnostics.length > 0 ? ` discovery=[${discoveryDiagnostics.join(', ')}]` : '')
    + (gauntletRejections.length > 0 ? ` rejections=[${gauntletRejections.join(', ')}]` : '')
    + (persistFailures.length > 0 ? ` persistFailed=[${persistFailures.join(', ')}]` : ''),
  );
  return snapshot;
}

export const seedOptions = {
  validateFn: (data) => Boolean(
    data && Array.isArray(data.investigations) && Number.isFinite(data.fetchedAt) && data.fetchedAt > 0,
  ),
  declareRecords: (data) => data.investigations.length,
  ttlSeconds: CACHE_TTL,
  maxStaleMin: 90,
  schemaVersion: 1,
  zeroIsValid: true,
  sourceVersion: 'living-investigations-v1',
  extraKeys: [
    {
      key: SENSORS_LIST_KEY,
      ttl: CACHE_TTL,
      declareRecords: (d) => d.sensors.length,
      transform: (data) => ({
        sensors: data.sensors ?? [],
        fetchedAt: data.fetchedAt,
      }),
    },
  ],
  afterPublish: async (data, deps = {}) => {
    const creds = deps.creds !== undefined ? deps.creds : getOptionalUpstashCreds();
    const pipeline = deps.redisPipeline ?? defaultRedisPipeline;
    if (creds) {
      const sensorsById = new Map(
        (data.sensors ?? []).map((s) => [s.sensorId, s]),
      );
      const tripwiresById = cachedTripwiresBySnapshot.get(data) ?? new Map();
      const commands = [['SET', ACTIVATION_KEY, '1']];
      for (const sensor of data.sensors ?? []) {
        commands.push(['SET', `${SENSOR_KEY_PREFIX}${sensor.sensorId}`, JSON.stringify(sensor), 'EX', CACHE_TTL]);
      }
      const allInvestigations = Array.isArray(data.investigations) ? data.investigations : [];
      const topActiveAndResolved = allInvestigations
        .filter((inv) => inv && inv.status !== 'retracted')
        .slice(0, 50);
      const retractedInvestigations = allInvestigations.filter((inv) => inv?.status === 'retracted');
      const detailTargets = new Map();
      for (const inv of [...topActiveAndResolved, ...retractedInvestigations]) {
        if (inv?.investigationId) detailTargets.set(inv.investigationId, inv);
      }
      for (const investigation of detailTargets.values()) {
        if (investigation.status === 'retracted') {
          commands.push(['DEL', `${DETAIL_KEY_PREFIX}${investigation.investigationId}`]);
          continue;
        }
        const storedTripwire = tripwiresById.get(investigation.investigationId);
        const detail = {
          investigation,
          tripwire: buildStoredTripwireSummary(investigation, storedTripwire, data.fetchedAt),
          sensor: sensorsById.get(investigation.sensorId),
        };
        commands.push([
          'SET',
          `${DETAIL_KEY_PREFIX}${investigation.investigationId}`,
          JSON.stringify(detail),
          'EX',
          CACHE_TTL,
        ]);
      }

      let pending = commands;
      for (let attempt = 0; attempt < 2 && pending.length > 0; attempt += 1) {
        const results = await pipeline(pending);
        if (!Array.isArray(results) || results.length !== pending.length) {
          if (attempt === 1) {
            throw new Error('[investigations] afterPublish Redis pipeline returned incomplete/null response');
          }
          continue;
        }
        const retryCommands = [];
        for (let idx = 0; idx < pending.length; idx += 1) {
          const entry = results[idx];
          const confirmed = entry && !entry.error && entry.result !== undefined && entry.result !== null;
          if (!confirmed) {
            retryCommands.push(pending[idx]);
          }
        }
        pending = retryCommands;
      }
      if (pending.length > 0) {
        throw new Error(`[investigations] afterPublish failed to confirm ${pending.length} Redis write(s)`);
      }
    }
    return {
      freshnessMetaPatch: {
        noScoredWithinSla: data.noScoredWithinSla === true,
      },
    };
  },
};

if (isMainModule(import.meta.url, process.argv[1])) {
  loadEnvFile(import.meta.url);
  runSeed('investigations', 'index', canonicalKey, fetchInvestigationsSnapshot, seedOptions)
    .catch((error) => {
      console.error('Investigations seed failed:', error.message);
      process.exitCode = 1;
    });
}

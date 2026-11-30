#!/usr/bin/env node

import {
  allSettledWithConcurrency,
  loadEnvFile,
  resolveConvexSiteUrl,
  runSeed,
} from './_seed-utils.mjs';
import { getOptionalUpstashCreds } from './_upstash-rest.mjs';
import { defaultRedisPipeline } from './lib/_upstash-pipeline.mjs';
import { unwrapEnvelope } from './_seed-envelope-source.mjs';
import { isMainModule } from './lib/main-module.mjs';
import {
  isPublicInvestigationStatus,
  projectSensorSummary,
} from './shared/investigation-domain-core.js';
import {
  advanceSensorLifecycle,
  findBlindSpots,
  proposeAndDryRunSensor,
} from './lib/zero-day-sensor-discovery.mjs';
import { pollDeclarativeSensor } from './lib/zero-day-sensor-sandbox.mjs';
import {
  buildNoveltyIndex,
  evaluateFourGateGauntlet,
} from './lib/investigation-gauntlet.mjs';
import {
  assessOutcomeSlaHealth,
  evaluateTripwireOutcome,
} from './lib/investigation-brier.mjs';

export const canonicalKey = 'investigations:index:v1';
export const CACHE_TTL = 14_400; // 4h (> 90m health maxStaleMin and > 3x 30m cron interval)
export const ACTIVATION_KEY = 'seed-activated:investigations:index';

const SENSORS_LIST_KEY = 'investigations:sensors:v1';
const DETAIL_KEY_PREFIX = 'investigations:detail:v1:';
const SENSOR_KEY_PREFIX = 'investigations:sensor:v1:';
const WORKER_CONCURRENCY = 4;

function isShadowMode(env = process.env) {
  return env.SHADOW_ENABLED !== 'false';
}

async function readUpstashEnvelope(creds, key) {
  if (!creds) return null;
  try {
    const resp = await defaultRedisPipeline([['GET', key]]);
    const raw = resp?.[0]?.result;
    if (typeof raw !== 'string') return null;
    const parsed = JSON.parse(raw);
    return unwrapEnvelope(parsed).data ?? parsed;
  } catch {
    return null;
  }
}

async function fetchConvexWorkerState(nowMs, env = process.env) {
  const siteUrl = resolveConvexSiteUrl(env);
  const relaySecret = env.RELAY_SHARED_SECRET ?? '';
  if (!siteUrl || !relaySecret) {
    return { investigations: [], sensors: [], recentBrierRecords: [] };
  }

  try {
    const resp = await globalThis.fetch(new URL('/relay/investigations/worker-state', siteUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${relaySecret}`,
      },
      body: JSON.stringify({ limit: 100, sinceMs: nowMs - 72 * 3_600_000 }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!resp.ok) {
      console.warn(`[investigations] worker-state HTTP ${resp.status}`);
      return { investigations: [], sensors: [], recentBrierRecords: [] };
    }
    const json = await resp.json();
    return {
      investigations: Array.isArray(json?.investigations) ? json.investigations : [],
      sensors: Array.isArray(json?.sensors) ? json.sensors : [],
      recentBrierRecords: Array.isArray(json?.recentBrierRecords) ? json.recentBrierRecords : [],
    };
  } catch (err) {
    console.warn(`[investigations] worker-state fetch failed: ${err.message}`);
    return { investigations: [], sensors: [], recentBrierRecords: [] };
  }
}

async function postConvexRelay(path, payload, env = process.env) {
  const siteUrl = resolveConvexSiteUrl(env);
  const secret = env.RELAY_SHARED_SECRET ?? '';
  if (!siteUrl || !secret) return false;
  try {
    const resp = await globalThis.fetch(new URL(path, siteUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5_000),
    });
    if (!resp.ok) {
      console.warn(`[investigations] relay ${path} returned HTTP ${resp.status}`);
    }
    return resp.ok;
  } catch (err) {
    console.warn(`[investigations] relay ${path} failed: ${err.message}`);
    return false;
  }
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
    ...(sensor.contentHash ? { contentHash: sensor.contentHash } : {}),
    ...(sensor.lastObservedAt !== undefined ? { lastObservedAt: sensor.lastObservedAt } : {}),
    updatedAt: sensor.updatedAt,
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

function synthesizeCandidateFromBlindSpot(spot, discoveryResult, nowMs) {
  const obs = discoveryResult.pollResult?.observations?.[0];
  if (!obs) return null;
  const country = spot.countryIso2 || obs.countryIso2 || 'GLOBAL';
  const metricText = `${obs.metricName} recorded ${obs.metricValue} ${obs.unit}`;
  return {
    investigationId: `inv-${spot.blindSpotId}`.replace(/[^a-z0-9_-]/gi, '-').toLowerCase().slice(0, 96),
    domain: spot.domain,
    title: `${spot.summary} (${obs.metricValue} ${obs.unit})`,
    countryIso2: /^[A-Z]{2}$/.test(country) ? country : undefined,
    region: spot.region || undefined,
    thesisSummary: `Detected ${obs.metricValue} ${obs.unit} shift on ${obs.metricName} alongside ${spot.summary}.`,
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
    forecastProbability: 0.65,
    baseRateBaseline: 0.2,
    tripwireDeadline: nowMs + 72 * 3_600_000,
    tripwireCondition: `${obs.metricName} sustains abnormal deviation through next 72 hours`,
  };
}

/**
 * Compute and publish the living investigations index, sensor summaries,
 * and shadow gauntlet diagnostics for the current cron tick.
 */
export async function fetchInvestigationsSnapshot(_context = {}, deps = {}) {
  const nowMs = Number.isFinite(deps.nowMs) ? deps.nowMs : Date.now();
  const env = deps.env ?? process.env;
  const creds = deps.creds === undefined ? getOptionalUpstashCreds() : deps.creds;
  const shadowMode = isShadowMode(env);

  const [correlationCards, newsInsights, convexState] = await Promise.all([
    deps.correlationCards !== undefined
      ? deps.correlationCards
      : readUpstashEnvelope(creds, 'correlation:cards-bootstrap:v1'),
    deps.newsInsights !== undefined
      ? deps.newsInsights
      : readUpstashEnvelope(creds, 'news:insights:v1'),
    deps.convexState !== undefined
      ? deps.convexState
      : fetchConvexWorkerState(nowMs, env),
  ]);

  const investigations = [...(convexState.investigations ?? [])];
  const rawSensors = [...(convexState.sensors ?? [])];
  const brierRecords = [...(convexState.recentBrierRecords ?? [])];

  const sensorOutcomeMap = new Map();
  const sensorPollResults = await allSettledWithConcurrency(
    rawSensors,
    WORKER_CONCURRENCY,
    async (sensor) => {
      if (!sensor || sensor.status === 'quarantined' || sensor.status === 'retired' || !sensor.spec) {
        return { sensor, skipped: true };
      }
      const pollResult = await pollDeclarativeSensor(sensor.spec, { nowMs });
      const lifecycle = advanceSensorLifecycle(sensor, pollResult, nowMs);
      const merged = { ...sensor, ...lifecycle };
      await postConvexRelay('/relay/investigations/sensor', projectSensorMutationArgs(merged), env);
      return { sensor: merged, pollResult, skipped: false };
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
    if (!inv || !['shadow_only', 'active', 'tripwire_triggered', 'resolution_deferred'].includes(inv.status)) {
      continue;
    }
    const sensorId = inv.sensorId;
    const sensorStatus = sensorId ? sensorStatusById.get(sensorId) : undefined;
    const sensorOutcome = sensorId ? sensorOutcomeMap.get(sensorId) : undefined;
    const sensorMissingOrBroken = Boolean(
      sensorId && (
        sensorStatus === 'quarantined' ||
        sensorStatus === 'retired' ||
        !sensorOutcome ||
        !sensorOutcome.ok
      ),
    );
    const resolution = evaluateTripwireOutcome(inv, {
      nowMs,
      upstreamUnavailable: sensorMissingOrBroken,
      triggered: Boolean(sensorOutcome?.ok && sensorOutcome.signalTriggered),
    });
    for (const stepStatus of resolution.steps) {
      const transitioned = await postConvexRelay('/relay/investigations/transition', {
        investigationId: inv.investigationId,
        nextStatus: stepStatus,
        updatedAt: nowMs,
      }, env);
      if (transitioned) {
        investigations[i] = { ...investigations[i], status: stepStatus, updatedAt: nowMs };
      }
    }
    if (resolution.brierRecord) {
      brierRecords.push(resolution.brierRecord);
      await postConvexRelay('/relay/investigations/brier', resolution.brierRecord, env);
    }
  }

  const blindSpots = findBlindSpots(correlationCards, newsInsights, investigations, 3);
  const verifiedSensorIds = new Set(
    updatedSensors
      .filter((s) => s && (s.status === 'active' || s.status === 'shadow_running'))
      .map((s) => s.sensorId ?? s.spec?.sensorId)
      .filter(Boolean),
  );

  let addedInvestigations = [];
  let noScoredOverride;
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
    const proposals = Array.isArray(deps.candidateProposals) ? [...deps.candidateProposals] : [];
    if (proposals.length === 0 && deps.enableLiveDiscovery === true && blindSpots.length > 0) {
      const discoveryOutcomes = await allSettledWithConcurrency(
        blindSpots,
        WORKER_CONCURRENCY,
        async (spot) => {
          const disc = await proposeAndDryRunSensor(spot, { nowMs, llmCall: deps.sensorLlmCall });
          if (!disc.ok || !disc.spec) return null;
          const newSensor = {
            spec: disc.spec,
            ...disc.lifecycle,
            sensorId: disc.spec.sensorId,
          };
          updatedSensors.push(newSensor);
          verifiedSensorIds.add(disc.spec.sensorId);
          await postConvexRelay('/relay/investigations/sensor', projectSensorMutationArgs(newSensor), env);
          return synthesizeCandidateFromBlindSpot(spot, disc, nowMs);
        },
      );
      for (const out of discoveryOutcomes) {
        if (out.status === 'fulfilled' && out.value) proposals.push(out.value);
      }
    }

    const noveltyIndex = buildNoveltyIndex(investigations);
    for (const candidate of proposals) {
      const verdict = await evaluateFourGateGauntlet(candidate, {
        shadowMode,
        nowMs,
        noveltyIndex,
        verifiedSensorIds,
        criticLlm: deps.criticLlm,
      });
      if (verdict.accepted && verdict.investigation) {
        addedInvestigations.push(verdict.investigation);
      }
    }
  }

  await allSettledWithConcurrency(addedInvestigations, WORKER_CONCURRENCY, async (inv) => {
    investigations.push(inv);
    await postConvexRelay('/relay/investigations/upsert', projectCandidateMutationArgs(inv), env);
  });

  const publicInvestigations = investigations
    .filter((inv) => inv && isPublicInvestigationStatus(inv.status))
    .map(buildPublicIndexInvestigation);

  const slaHealth = assessOutcomeSlaHealth(investigations, brierRecords, nowMs);

  return {
    investigations: publicInvestigations,
    sensors: updatedSensors.map((s) => projectSensorSummary(s)).filter(Boolean),
    blindSpotCount: blindSpots.length,
    shadowMode,
    noScoredWithinSla: typeof noScoredOverride === 'boolean' ? noScoredOverride : slaHealth.noScoredWithinSla,
    fetchedAt: nowMs,
    dataAvailable: true,
  };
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
  afterPublish: async (data) => {
    const creds = getOptionalUpstashCreds();
    if (creds) {
      const sensorsById = new Map(
        (data.sensors ?? []).map((s) => [s.sensorId, s]),
      );
      const commands = [['SET', ACTIVATION_KEY, '1']];
      for (const sensor of data.sensors ?? []) {
        commands.push(['SET', `${SENSOR_KEY_PREFIX}${sensor.sensorId}`, JSON.stringify(sensor), 'EX', CACHE_TTL]);
      }
      for (const investigation of (data.investigations ?? []).slice(0, 50)) {
        const detail = {
          investigation,
          tripwire: {
            investigationId: investigation.investigationId,
            deadlineAt: investigation.tripwireDeadline,
            condition: investigation.tripwireCondition,
            status: investigation.status === 'resolved_true' || investigation.status === 'resolved_false'
              ? investigation.status
              : investigation.status === 'resolution_deferred'
                ? 'resolution_deferred'
                : 'armed',
            coalesceKey: `tripwire:${investigation.investigationId}:${investigation.tripwireDeadline}`,
            deferralCount: 0,
            lastCheckedAt: data.fetchedAt,
            updatedAt: investigation.updatedAt,
          },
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
      await defaultRedisPipeline(commands);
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

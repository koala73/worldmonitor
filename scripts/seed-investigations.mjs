#!/usr/bin/env node

import { loadEnvFile, runSeed } from './_seed-utils.mjs';
import { getOptionalUpstashCreds, upstashCommand } from './_upstash-rest.mjs';
import { unwrapEnvelope } from './_seed-envelope-source.mjs';
import { isMainModule } from './lib/main-module.mjs';
import {
  findBlindSpots,
  advanceSensorLifecycle,
} from './lib/zero-day-sensor-discovery.mjs';
import { pollDeclarativeSensor } from './lib/zero-day-sensor-sandbox.mjs';
import { evaluateFourGateGauntlet } from './lib/investigation-gauntlet.mjs';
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

function isShadowMode(env = process.env) {
  return env.SHADOW_ENABLED !== 'false';
}

async function readUpstashEnvelope(creds, key) {
  if (!creds) return null;
  try {
    const raw = await upstashCommand(creds, ['GET', key]);
    if (typeof raw !== 'string') return null;
    const parsed = JSON.parse(raw);
    return unwrapEnvelope(parsed).data ?? parsed;
  } catch {
    return null;
  }
}

async function fetchConvexDeliveryState(env = process.env) {
  const siteUrl = env.CONVEX_SITE_URL ?? '';
  const relaySecret = env.RELAY_SHARED_SECRET ?? '';
  const deliverySecret = env.CONVEX_NOTIFICATION_RELAY_SECRET ?? '';
  const internalSecret = env.CONVEX_SERVER_SHARED_SECRET ?? '';
  if (!siteUrl) return { investigations: [], sensors: [] };

  const headers = { 'Content-Type': 'application/json' };
  let urlPath = '/api/internal-investigations-query';
  if (internalSecret) {
    headers['x-convex-shared-secret'] = internalSecret;
  } else if (deliverySecret) {
    urlPath = '/relay/investigations/delivery-list';
    headers.Authorization = `Bearer ${deliverySecret}`;
  } else if (!relaySecret) {
    return { investigations: [], sensors: [] };
  }

  try {
    const resp = await globalThis.fetch(new URL(urlPath, siteUrl), {
      method: 'POST',
      headers,
      body: JSON.stringify({ limit: 50 }),
      signal: AbortSignal.timeout(5_000),
    });
    const invJson = resp.ok ? await resp.json() : null;
    let sensors = [];
    if (internalSecret) {
      const sResp = await globalThis.fetch(new URL('/api/internal-investigations-query', siteUrl), {
        method: 'POST',
        headers,
        body: JSON.stringify({ kind: 'sensors', limit: 50 }),
        signal: AbortSignal.timeout(5_000),
      });
      const sJson = sResp.ok ? await sResp.json() : null;
      if (Array.isArray(sJson?.sensors)) sensors = sJson.sensors;
    }
    return {
      investigations: Array.isArray(invJson?.investigations) ? invJson.investigations : [],
      sensors,
    };
  } catch {
    return { investigations: [], sensors: [] };
  }
}

async function postConvexRelay(path, payload, env = process.env) {
  const siteUrl = env.CONVEX_SITE_URL ?? '';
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
    return resp.ok;
  } catch {
    return false;
  }
}

function sanitizeSensorPublicSummary(sensor) {
  let sourceDomain = '';
  try {
    sourceDomain = new URL(sensor.spec?.sourceUrl ?? sensor.sourceUrl).hostname.toLowerCase();
  } catch {
    sourceDomain = '';
  }
  return {
    sensorId: sensor.sensorId ?? sensor.spec?.sensorId ?? '',
    sourceDomain,
    format: sensor.spec?.format ?? sensor.format ?? 'json',
    status: sensor.status ?? 'shadow_running',
    pollIntervalMin: sensor.spec?.pollIntervalMin ?? sensor.pollIntervalMin ?? 30,
    consecutiveFailures: sensor.consecutiveFailures ?? 0,
    quarantineReason: sensor.quarantineReason ?? '',
    lastRunAt: sensor.lastRunAt ?? 0,
    lastSuccessAt: sensor.lastSuccessAt ?? 0,
    lastErrorCode: sensor.lastErrorCode ?? '',
    updatedAt: sensor.updatedAt ?? 0,
  };
}

/**
 * Compute and publish the living investigations index, sensor summaries,
 * and shadow gauntlet diagnostics for the current cron tick.
 */
export async function fetchInvestigationsSnapshot(_context = {}, deps = {}) {
  const nowMs = Number.isFinite(deps.nowMs) ? deps.nowMs : Date.now();
  const creds = deps.creds === undefined ? getOptionalUpstashCreds() : deps.creds;
  const shadowMode = isShadowMode(deps.env ?? process.env);

  const [correlationCards, newsInsights, convexState] = await Promise.all([
    deps.correlationCards !== undefined
      ? deps.correlationCards
      : readUpstashEnvelope(creds, 'correlation:cards-bootstrap:v1'),
    deps.newsInsights !== undefined
      ? deps.newsInsights
      : readUpstashEnvelope(creds, 'news:insights:v1'),
    deps.convexState !== undefined
      ? deps.convexState
      : fetchConvexDeliveryState(deps.env ?? process.env),
  ]);

  const investigations = [...(convexState.investigations ?? [])];
  const sensors = [...(convexState.sensors ?? [])];

  const updatedSensors = [];
  const sensorPollResults = new Map();
  for (const sensor of sensors) {
    if (!sensor || sensor.status === 'quarantined' || sensor.status === 'retired') {
      updatedSensors.push(sensor);
      continue;
    }
    if (!sensor.spec) {
      updatedSensors.push(sensor);
      continue;
    }
    const pollResult = await pollDeclarativeSensor(sensor.spec, { nowMs });
    sensorPollResults.set(sensor.sensorId, pollResult);
    const lifecycle = advanceSensorLifecycle(sensor, pollResult, nowMs);
    const merged = { ...sensor, ...lifecycle };
    updatedSensors.push(merged);
    await postConvexRelay('/relay/investigations/sensor', merged, deps.env ?? process.env);
  }

  const blindSpots = findBlindSpots(correlationCards, newsInsights, investigations, 3);
  const brierRecords = [];

  for (let i = 0; i < investigations.length; i += 1) {
    const inv = investigations[i];
    if (!inv || !['shadow_only', 'active', 'tripwire_triggered', 'resolution_deferred'].includes(inv.status)) {
      continue;
    }
    const sensorOutcome = inv.sensorId ? sensorPollResults.get(inv.sensorId) : undefined;
    const resolution = evaluateTripwireOutcome(inv, {
      nowMs,
      upstreamUnavailable: sensorOutcome ? !sensorOutcome.ok : false,
      triggered: Boolean(sensorOutcome?.ok && sensorOutcome.signalTriggered),
    });
    if (resolution.nextStatus !== inv.status) {
      investigations[i] = { ...inv, status: resolution.nextStatus, updatedAt: nowMs };
      await postConvexRelay('/relay/investigations/upsert', investigations[i], deps.env ?? process.env);
    }
    if (resolution.brierRecord) {
      brierRecords.push(resolution.brierRecord);
      await postConvexRelay('/relay/investigations/brier', resolution.brierRecord, deps.env ?? process.env);
    }
  }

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
  } else if (Array.isArray(deps.candidateProposals)) {
    for (const candidate of deps.candidateProposals) {
      const verdict = await evaluateFourGateGauntlet(candidate, {
        shadowMode,
        nowMs,
        existingInvestigations: investigations,
        criticLlm: deps.criticLlm,
      });
      if (verdict.accepted && verdict.investigation) {
        addedInvestigations.push(verdict.investigation);
      }
    }
  }

  for (const inv of addedInvestigations) {
    investigations.push(inv);
    await postConvexRelay('/relay/investigations/upsert', inv, deps.env ?? process.env);
  }

  const slaHealth = assessOutcomeSlaHealth(investigations, brierRecords, nowMs);

  return {
    investigations,
    sensors: updatedSensors.map(sanitizeSensorPublicSummary),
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
      await upstashCommand(creds, ['SET', ACTIVATION_KEY, '1']);
      for (const sensor of data.sensors ?? []) {
        await upstashCommand(creds, [
          'SET',
          `${SENSOR_KEY_PREFIX}${sensor.sensorId}`,
          JSON.stringify(sensor),
          'EX',
          CACHE_TTL,
        ]);
      }
      for (const investigation of (data.investigations ?? []).slice(0, 50)) {
        const detail = {
          investigation,
          tripwire: {
            investigationId: investigation.investigationId,
            deadlineAt: investigation.tripwireDeadline,
            condition: investigation.tripwireCondition,
            status: 'armed',
            coalesceKey: `tripwire:${investigation.investigationId}:${investigation.tripwireDeadline}`,
            deferralCount: 0,
            lastCheckedAt: data.fetchedAt,
            updatedAt: investigation.updatedAt,
          },
          sensor: (data.sensors ?? []).find((s) => s.sensorId === investigation.sensorId),
        };
        await upstashCommand(creds, [
          'SET',
          `${DETAIL_KEY_PREFIX}${investigation.investigationId}`,
          JSON.stringify(detail),
          'EX',
          CACHE_TTL,
        ]);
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

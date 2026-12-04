/**
 * Parallel physical sensor fan-out for VerifyClaimPhysical (#11763).
 *
 * Queries WorldMonitor's cached physical telemetry feeds and bounded orbital
 * lookups concurrently via `Promise.allSettled`, with per-sensor timeouts and
 * strict three-way Read Outcome mapping (`corroborated` / `quiet` / `blind` /
 * `unavailable`). Missing, stale, obstructed, or uninspected observations never
 * collapse to `quiet`.
 */

import type { AirportDelayAlert } from '../../../../src/generated/server/worldmonitor/aviation/v1/service_server';
import type { ListInternetOutagesResponse } from '../../../../src/generated/server/worldmonitor/infrastructure/v1/service_server';
import type { ListNavigationalWarningsResponse } from '../../../../src/generated/server/worldmonitor/maritime/v1/service_server';
import type { GetPointPassesResponse } from '../../../../src/generated/server/worldmonitor/orbital/v1/service_server';
import type { ListEarthquakesResponse } from '../../../../src/generated/server/worldmonitor/seismology/v1/service_server';
import type {
  ListThermalEscalationsResponse,
  ThermalEscalationCluster,
} from '../../../../src/generated/server/worldmonitor/thermal/v1/service_server';
import type { ListFireDetectionsResponse } from '../../../../src/generated/server/worldmonitor/wildfire/v1/service_server';
import {
  PRIMARY_MODALITIES_BY_CATEGORY,
  type ClaimCategory,
  type ResolvedSpacetime,
  type SensorModality,
  type SensorObservation,
} from '../../../../shared/physical-corroboration';
import { readUkmtoSnapshot } from '../../../../shared/ukmto-incidents';
import { AVIATIONSTACK_AIRPORTS, FAA_AIRPORTS, MONITORED_AIRPORTS } from '../../../../src/config/airports';
import { CHOKEPOINT_REGISTRY } from '../../../../src/config/chokepoint-registry';
import { ORBITAL_CATALOG_KEY } from '../../../_shared/cache-keys';
import { normalizeCountryToIso2 } from '../../../_shared/country-normalize';
import { readCachedJson, setCachedJson } from '../../../_shared/redis';
import { isValidAirportDelayAlert, isValidIntlCoverage, loadNotamClosures } from '../../aviation/v1/_shared';
import { computePointPasses, createArchiveFetch, pointPassesCacheKey, roundToCell } from '../../orbital/v1/get-point-passes';
import { EARTH_RADIUS_KM, haversineKm, type SpacetimeResolution } from './_claim-spacetime';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const FEED_STALE_MS = 6 * HOUR_MS;
const FIRMS_RETENTION_MS = 24 * HOUR_MS;
const OUTAGE_RETENTION_MS = 7 * DAY_MS;
const SEISMIC_RETENTION_MS = 7 * DAY_MS;
const AVIATION_LIVE_LOOKBACK_TOLERANCE_MS = 2 * HOUR_MS;
const LIVE_OBSERVATION_LAG_MS = 1 * HOUR_MS;
const OUTAGE_FEED_LIMIT = 50;
const FUTURE_WINDOW_TOLERANCE_MS = 60_000;
const DEFAULT_SENSOR_TIMEOUT_MS = 4_000;
const ORBITAL_SENSOR_TIMEOUT_MS = 6_000;
const ORBITAL_CACHE_TTL_SECONDS = 600;
const OPTICAL_CLOUD_OBSCURED_PCT = 40;

/** Exact `[west, south, east, north]` regions polled by `scripts/wildfire/firms-area.mjs`. */
export const FIRMS_MONITORED_BBOXES: Readonly<Record<string, readonly [number, number, number, number]>> = {
  Ukraine: [22, 44, 40, 53],
  Russia: [20, 50, 180, 82],
  Iran: [44, 25, 63, 40],
  'Israel/Gaza': [34, 29, 36, 34],
  Syria: [35, 32, 42, 37],
  Taiwan: [119, 21, 123, 26],
  'North Korea': [124, 37, 131, 43],
  'Saudi Arabia': [34, 16, 56, 32],
  Turkey: [26, 36, 45, 42],
};

function dedupeSorted(values: number[]): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  const out: number[] = [];
  for (const v of sorted) {
    if (out.length === 0 || v - out[out.length - 1]! > 1e-9) {
      out.push(v);
    }
  }
  return out;
}

function isPointInFirmsMonitoredRegion(lat: number, lon: number): boolean {
  if (lon < -180 || lon > 180 || lat < -90 || lat > 90) return false;
  for (const [west, south, east, north] of Object.values(FIRMS_MONITORED_BBOXES)) {
    if (lat >= south && lat <= north && lon >= west && lon <= east) {
      return true;
    }
  }
  return false;
}

function classifyFirmsRegionCoverage(lat: number, lon: number, radiusKm: number): 'full' | 'partial' | 'outside' {
  const effectiveRadiusKm = Math.max(0, radiusKm);
  if (effectiveRadiusKm === 0) {
    return isPointInFirmsMonitoredRegion(lat, lon) ? 'full' : 'outside';
  }
  const angularRadius = effectiveRadiusKm / EARTH_RADIUS_KM;
  const dLat = (angularRadius * 180) / Math.PI + 1e-6;
  if (Math.abs(lat) + dLat >= 89.9) {
    return isPointInFirmsMonitoredRegion(lat, lon) ? 'partial' : 'outside';
  }
  const qSouth = Math.max(-90, lat - dLat);
  const qNorth = Math.min(90, lat + dLat);
  const sinDLon = Math.sin(angularRadius) / Math.cos((lat * Math.PI) / 180);
  if (!Number.isFinite(sinDLon) || sinDLon >= 1) {
    return isPointInFirmsMonitoredRegion(lat, lon) ? 'partial' : 'outside';
  }
  const dLon = (Math.asin(sinDLon) * 180) / Math.PI + 1e-6;
  const qWest = lon - dLon;
  const qEast = lon + dLon;

  const xSplits: number[] = [qWest, qEast];
  const ySplits: number[] = [qSouth, qNorth];
  for (const [west, south, east, north] of Object.values(FIRMS_MONITORED_BBOXES)) {
    if (east <= qWest || west >= qEast || north <= qSouth || south >= qNorth) {
      continue;
    }
    xSplits.push(Math.max(qWest, west), Math.min(qEast, east));
    ySplits.push(Math.max(qSouth, south), Math.min(qNorth, north));
  }

  const xs = dedupeSorted(xSplits);
  const ys = dedupeSorted(ySplits);
  let hasCovered = false;
  let hasUncovered = false;

  for (let i = 0; i < xs.length - 1; i++) {
    const x0 = xs[i]!;
    const x1 = xs[i + 1]!;
    const midLon = (x0 + x1) / 2;
    const closestLon = Math.max(x0, Math.min(lon, x1));
    for (let j = 0; j < ys.length - 1; j++) {
      const y0 = ys[j]!;
      const y1 = ys[j + 1]!;
      const closestLat = Math.max(y0, Math.min(lat, y1));
      if (haversineKm(lat, lon, closestLat, closestLon) > effectiveRadiusKm) {
        continue;
      }
      const midLat = (y0 + y1) / 2;
      if (isPointInFirmsMonitoredRegion(midLat, midLon)) {
        hasCovered = true;
      } else {
        hasUncovered = true;
      }
      if (hasCovered && hasUncovered) {
        return 'partial';
      }
    }
  }

  if (!hasCovered) return 'outside';
  return hasUncovered ? 'partial' : 'full';
}

const WILDFIRE_CANONICAL_KEY = 'wildfire:fires:v1';
const WILDFIRE_META_KEY = 'seed-meta:wildfire:fires';
const THERMAL_ESCALATION_KEY = 'thermal:escalation:v1';
const ORBITAL_POINT_SOURCE_KEY = 'orbital:point-passes:v1';
const AVIATION_FAA_KEY = 'aviation:delays:faa:v1';
const AVIATION_INTL_KEY = 'aviation:delays:intl:v3';
const AVIATION_NOTAM_KEY = 'aviation:notam:closures:v2';
const MARITIME_UKMTO_KEY = 'maritime:ukmto-incidents:v1';
const MARITIME_NAVWARN_KEY = 'maritime:navwarnings:v3';
const OUTAGE_SEED_KEY = 'infra:outages:v1';
const OUTAGE_META_KEY = 'seed-meta:infra:outages';
const SEISMIC_SEED_KEY = 'seismology:earthquakes:v1';
const SEISMIC_META_KEY = 'seed-meta:seismology:earthquakes';

export interface SensorAdapterContext {
  readonly spacetime: ResolvedSpacetime;
  readonly resolution: SpacetimeResolution;
  readonly nowMs: number;
  readonly anchorMs: number;
  readonly deadlineMs: number;
}

export interface PhysicalSensorsDeps {
  readonly nowMs?: number;
  readonly anchorMs?: number;
  readonly deadlineMs?: number;
  readonly sensorTimeoutMs?: number;
  readonly orbitalTimeoutMs?: number;
  readonly waitUntil?: (p: Promise<unknown>) => void;
  readonly readCache?: typeof readCachedJson;
  readonly setCache?: typeof setCachedJson;
  readonly loadNotams?: typeof loadNotamClosures;
  readonly computeOrbitalPasses?: typeof computePointPasses;
  readonly fetchFn?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly adapters?: Partial<Record<SensorModality, (ctx: SensorAdapterContext) => Promise<SensorObservation>>>;
}

function overlapTimestampMs(startMs: number, endMs: number, st: ResolvedSpacetime): number {
  return Math.max(st.windowStartMs, Math.min(st.windowEndMs, Math.min(endMs, st.windowEndMs) >= startMs ? startMs : endMs));
}

function defaultSourceKeyForModality(modality: SensorModality): string {
  switch (modality) {
    case 'orbital':
      return ORBITAL_POINT_SOURCE_KEY;
    case 'thermal':
      return WILDFIRE_CANONICAL_KEY;
    case 'aviation':
      return AVIATION_NOTAM_KEY;
    case 'maritime':
      return MARITIME_UKMTO_KEY;
    case 'outage':
      return OUTAGE_SEED_KEY;
    case 'seismic':
      return SEISMIC_SEED_KEY;
  }
}

function roundKm(km: number): number {
  return Math.round(km * 10) / 10;
}

function extractSeedMetaFetchedAt(value: unknown): number {
  if (!value || typeof value !== 'object') return 0;
  const raw = (value as { fetchedAt?: unknown }).fetchedAt;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
}

function isOutsideFutureWindow(st: ResolvedSpacetime, nowMs: number): boolean {
  return st.windowStartMs > nowMs + FUTURE_WINDOW_TOLERANCE_MS;
}

function checkRollingWindowCoverage(
  spacetime: ResolvedSpacetime,
  nowMs: number,
  anchorMs: number,
  fetchedAt: number,
  retentionMs: number,
  modality: SensorModality,
  sourceKey: string,
  effectiveCoverageStartMs?: number,
): { readonly ok: true; readonly observedAtMs: number } | { readonly ok: false; readonly observation: SensorObservation } {
  if (isOutsideFutureWindow(spacetime, nowMs) || anchorMs > nowMs + FUTURE_WINDOW_TOLERANCE_MS) {
    return {
      ok: false,
      observation: {
        modality,
        state: 'blind',
        summary: `Claimed window lies in the future and has not been observed by ${modality} sensors.`,
        sourceKey,
        evidenceIds: [],
        reasonCode: 'future_window_not_yet_observed',
      },
    };
  }

  if (fetchedAt < spacetime.windowStartMs) {
    return {
      ok: false,
      observation: {
        modality,
        state: 'blind',
        summary: `${modality} feed snapshot predates the claimed observation window.`,
        sourceKey,
        evidenceIds: [],
        reasonCode: `${modality}_feed_predates_claim_window`,
      },
    };
  }

  const defaultStart = fetchedAt - retentionMs;
  const coverageStart =
    effectiveCoverageStartMs !== undefined ? Math.max(defaultStart, effectiveCoverageStartMs) : defaultStart;

  if (spacetime.windowEndMs < coverageStart) {
    return {
      ok: false,
      observation: {
        modality,
        state: 'blind',
        summary: `Claimed window predates ${modality} feed retention window.`,
        sourceKey,
        evidenceIds: [],
        reasonCode: `${modality}_outside_retention_window`,
      },
    };
  }

  if (
    spacetime.windowStartMs < coverageStart ||
    (spacetime.windowEndMs <= nowMs && fetchedAt < spacetime.windowEndMs) ||
    (spacetime.windowEndMs > nowMs && (fetchedAt < anchorMs || fetchedAt < nowMs - LIVE_OBSERVATION_LAG_MS))
  ) {
    return {
      ok: false,
      observation: {
        modality,
        state: 'blind',
        summary: `${modality} feed snapshot only partially covers the claimed window.`,
        sourceKey,
        evidenceIds: [],
        reasonCode: `${modality}_partial_window_coverage`,
      },
    };
  }

  return {
    ok: true,
    observedAtMs: Math.min(fetchedAt, spacetime.windowEndMs),
  };
}

async function withSensorTimeout(
  modality: SensorModality,
  task: (signal: AbortSignal) => Promise<SensorObservation>,
  timeoutMs: number,
): Promise<SensorObservation> {
  const sourceKey = defaultSourceKeyForModality(modality);
  const clampedTimeoutMs = Math.floor(timeoutMs);
  if (clampedTimeoutMs <= 0) {
    return {
      modality,
      state: 'unavailable',
      summary: `${modality} sensor lookup skipped: handler deadline exceeded.`,
      sourceKey,
      evidenceIds: [],
      reasonCode: 'sensor_timeout',
    };
  }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const taskPromise = Promise.resolve().then(() => task(controller.signal));
  // Prevent delayed rejections after a timeout race from bubbling as unhandled rejections.
  taskPromise.catch(() => undefined);

  const timeoutPromise = new Promise<SensorObservation>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({
        modality,
        state: 'unavailable',
        summary: `${modality} sensor lookup timed out after ${clampedTimeoutMs}ms`,
        sourceKey,
        evidenceIds: [],
        reasonCode: 'sensor_timeout',
      });
    }, clampedTimeoutMs);
  });

  try {
    return await Promise.race([taskPromise, timeoutPromise]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'unknown error';
    return {
      modality,
      state: 'unavailable',
      summary: `${modality} sensor adapter failed: ${msg}`,
      sourceKey,
      evidenceIds: [],
      reasonCode: 'sensor_read_error',
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Selects primary modalities for the category plus relevant nearby contextual sensors. */
export function selectModalitiesForClaim(
  category: ClaimCategory,
  spacetime: ResolvedSpacetime,
  resolution: SpacetimeResolution,
): SensorModality[] {
  const selected = new Set<SensorModality>(PRIMARY_MODALITIES_BY_CATEGORY[category]);

  if (category === 'kinetic_strike') {
    const nearAirport = MONITORED_AIRPORTS.some(
      (a) => haversineKm(spacetime.lat, spacetime.lon, a.lat, a.lon) <= 100,
    );
    if (nearAirport) selected.add('aviation');

    const nearChokepoint = CHOKEPOINT_REGISTRY.some(
      (cp) => haversineKm(spacetime.lat, spacetime.lon, cp.lat, cp.lon) <= 150,
    );
    if (resolution.surface === 'maritime' || nearChokepoint) {
      selected.add('maritime');
    }
  }

  return [...selected];
}

type FiresSnapshot = Partial<ListFireDetectionsResponse> & {
  readonly _firmsPartial?: boolean;
  readonly _firmsState?: string;
  readonly _firmsFailedCalls?: number | null;
  readonly pagination?: { readonly totalCount?: number };
};

async function queryThermalAdapter(
  ctx: SensorAdapterContext,
  readCache: typeof readCachedJson,
): Promise<SensorObservation> {
  const { spacetime, nowMs, anchorMs } = ctx;
  const [firesRead, metaRead, thermalRead] = await Promise.all([
    readCache(WILDFIRE_CANONICAL_KEY, true),
    readCache(WILDFIRE_META_KEY, true),
    readCache(THERMAL_ESCALATION_KEY, true),
  ]);

  const firesData = firesRead.status === 'hit' ? (firesRead.value as FiresSnapshot | null) : null;
  const thermalData =
    thermalRead.status === 'hit' ? (thermalRead.value as Partial<ListThermalEscalationsResponse> | null) : null;

  if (!firesData && !thermalData) {
    return {
      modality: 'thermal',
      state: 'unavailable',
      summary: 'NASA FIRMS wildfire and thermal escalation caches are unavailable.',
      sourceKey: WILDFIRE_CANONICAL_KEY,
      evidenceIds: [],
      reasonCode: 'thermal_cache_unavailable',
    };
  }

  const detections = Array.isArray(firesData?.fireDetections) ? firesData.fireDetections : [];
  const matchedFires: Array<{ id: string; distanceKm: number; observedAtMs: number; frp: number }> = [];
  for (const det of detections) {
    if (!det || !det.location) continue;
    const { latitude, longitude } = det.location;
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) continue;
    if (typeof det.detectedAt !== 'number' || !Number.isFinite(det.detectedAt)) continue;
    if (det.detectedAt < spacetime.windowStartMs || det.detectedAt > spacetime.windowEndMs) continue;
    const distanceKm = haversineKm(spacetime.lat, spacetime.lon, latitude, longitude);
    if (distanceKm <= spacetime.radiusKm) {
      matchedFires.push({
        id: det.id || `${latitude.toFixed(3)},${longitude.toFixed(3)}`,
        distanceKm,
        observedAtMs: det.detectedAt,
        frp: Number.isFinite(det.frp) ? det.frp : 0,
      });
    }
  }
  matchedFires.sort((a, b) => a.distanceKm - b.distanceKm || b.observedAtMs - a.observedAtMs);

  const clusterRadiusKm = Math.max(spacetime.radiusKm, 50);
  const clusters: readonly ThermalEscalationCluster[] = Array.isArray(thermalData?.clusters) ? thermalData.clusters : [];
  const matchedClusters: Array<{ id: string; distanceKm: number; observedAtMs: number; zScore: number }> = [];
  for (const cl of clusters) {
    if (!cl || !cl.centroid) continue;
    if (!/ELEVATED|SPIKE|PERSISTENT/i.test(String(cl.status ?? ''))) continue;
    const { latitude, longitude } = cl.centroid;
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) continue;
    const startMs = Date.parse(cl.firstDetectedAt || '');
    const endMs = Date.parse(cl.lastDetectedAt || '');
    const clStart = Number.isFinite(startMs) ? startMs : endMs;
    const clEnd = Number.isFinite(endMs) ? endMs : clStart;
    if (!Number.isFinite(clStart) || !Number.isFinite(clEnd)) continue;
    if (clEnd < spacetime.windowStartMs || clStart > spacetime.windowEndMs) continue;
    const distanceKm = haversineKm(spacetime.lat, spacetime.lon, latitude, longitude);
    if (distanceKm <= clusterRadiusKm) {
      matchedClusters.push({
        id: cl.id || 'cluster',
        distanceKm,
        observedAtMs: overlapTimestampMs(clStart, clEnd, spacetime),
        zScore: Number.isFinite(cl.zScore) ? cl.zScore : 0,
      });
    }
  }
  matchedClusters.sort((a, b) => a.distanceKm - b.distanceKm || b.observedAtMs - a.observedAtMs);

  const metaValue = metaRead.status === 'hit' ? (metaRead.value as { fetchedAt?: unknown; sourceState?: unknown } | null) : null;
  const metaSourceState = typeof metaValue?.sourceState === 'string' ? metaValue.sourceState : undefined;
  const partialFirms =
    firesData?._firmsPartial === true ||
    (firesData?._firmsState !== undefined && firesData._firmsState !== 'ok') ||
    (typeof firesData?._firmsFailedCalls === 'number' && firesData._firmsFailedCalls > 0) ||
    (metaSourceState !== undefined && metaSourceState !== 'ok');
  const escalationUsable = Boolean(
    thermalRead.status === 'hit' &&
      thermalData &&
      Array.isArray(thermalData.clusters) &&
      thermalData.dataAvailable !== false,
  );
  const thermalSourceDegraded =
    partialFirms || firesRead.status === 'error' || !escalationUsable;

  if (matchedFires.length > 0 || matchedClusters.length > 0) {
    const evidenceIds = [
      ...matchedFires.slice(0, 3).map((m) => `firms:${m.id}`),
      ...matchedClusters.slice(0, 2).map((c) => `thermal:${c.id}`),
    ];
    const nearest = matchedFires[0] ?? matchedClusters[0]!;
    return {
      modality: 'thermal',
      state: 'corroborated',
      summary: `Thermal anomaly matched (${matchedFires.length} FIRMS detections, ${matchedClusters.length} escalation clusters within ${Math.round(clusterRadiusKm)} km).`,
      observedAtMs: nearest.observedAtMs,
      distanceKm: roundKm(nearest.distanceKm),
      sourceKey: matchedFires.length > 0 ? WILDFIRE_CANONICAL_KEY : THERMAL_ESCALATION_KEY,
      evidenceIds,
      reasonCode: 'thermal_anomaly_matched',
      ...(thermalSourceDegraded ? { sourceDegraded: true } : {}),
    };
  }

  if (isOutsideFutureWindow(spacetime, nowMs) || anchorMs > nowMs + FUTURE_WINDOW_TOLERANCE_MS) {
    return {
      modality: 'thermal',
      state: 'blind',
      summary: 'Claimed window lies in the future and has not been observed by thermal sensors.',
      sourceKey: WILDFIRE_CANONICAL_KEY,
      evidenceIds: [],
      reasonCode: 'future_window_not_yet_observed',
    };
  }

  // Require an actual FIRMS snapshot (never let seed-meta substitute for a missing payload).
  if (!firesData || !Array.isArray(firesData.fireDetections)) {
    return {
      modality: 'thermal',
      state: firesRead.status === 'error' ? 'unavailable' : 'blind',
      summary:
        firesRead.status === 'error'
          ? 'NASA FIRMS wildfire cache read failed.'
          : 'NASA FIRMS wildfire snapshot is missing; thermal escalations alone do not confirm quiet ground conditions.',
      sourceKey: WILDFIRE_CANONICAL_KEY,
      evidenceIds: [],
      reasonCode: firesRead.status === 'error' ? 'thermal_cache_unavailable' : 'thermal_firms_feed_missing',
    };
  }

  const fetchedAt =
    (typeof firesData.fetchedAt === 'number' && Number.isFinite(firesData.fetchedAt) && firesData.fetchedAt > 0
      ? firesData.fetchedAt
      : 0) || extractSeedMetaFetchedAt(metaValue);

  if (fetchedAt <= 0 || nowMs - fetchedAt > FEED_STALE_MS) {
    return {
      modality: 'thermal',
      state: 'unavailable',
      summary: 'NASA FIRMS thermal feed freshness timestamp is missing or stale.',
      sourceKey: WILDFIRE_CANONICAL_KEY,
      evidenceIds: [],
      reasonCode: 'thermal_feed_stale',
    };
  }

  if (partialFirms) {
    return {
      modality: 'thermal',
      state: 'unavailable',
      summary: 'NASA FIRMS snapshot reported partial or degraded region coverage.',
      sourceKey: WILDFIRE_CANONICAL_KEY,
      evidenceIds: [],
      reasonCode: 'thermal_partial_firms_coverage',
    };
  }

  if (!escalationUsable) {
    const cacheFailed = thermalRead.status === 'error';
    return {
      modality: 'thermal',
      state: 'unavailable',
      summary: cacheFailed
        ? 'Thermal escalation cache read failed; cannot confirm quiet thermal conditions.'
        : 'Thermal escalation feed is missing or unavailable; cannot confirm quiet thermal conditions.',
      sourceKey: THERMAL_ESCALATION_KEY,
      evidenceIds: [],
      reasonCode: cacheFailed ? 'thermal_escalation_cache_unavailable' : 'thermal_escalation_feed_missing',
    };
  }

  const regionCoverage = classifyFirmsRegionCoverage(spacetime.lat, spacetime.lon, spacetime.radiusKm);
  if (regionCoverage !== 'full') {
    return {
      modality: 'thermal',
      state: 'blind',
      summary:
        regionCoverage === 'outside'
          ? 'Target search area lies outside the nine regional bounding boxes polled by NASA FIRMS.'
          : 'Target search radius extends outside the nine regional bounding boxes polled by NASA FIRMS.',
      sourceKey: WILDFIRE_CANONICAL_KEY,
      evidenceIds: [],
      reasonCode:
        regionCoverage === 'outside'
          ? 'thermal_outside_monitored_regions'
          : 'thermal_partial_monitored_region_coverage',
    };
  }

  const totalCount = firesData.pagination?.totalCount;
  if (typeof totalCount === 'number' && Number.isFinite(totalCount) && totalCount > firesData.fireDetections.length) {
    return {
      modality: 'thermal',
      state: 'blind',
      summary: `NASA FIRMS snapshot stored ${firesData.fireDetections.length} of ${totalCount} detections and may have omitted lower-FRP hotspots.`,
      sourceKey: WILDFIRE_CANONICAL_KEY,
      evidenceIds: [],
      reasonCode: 'thermal_detections_truncated',
    };
  }

  const cov = checkRollingWindowCoverage(
    spacetime,
    nowMs,
    anchorMs,
    fetchedAt,
    FIRMS_RETENTION_MS,
    'thermal',
    WILDFIRE_CANONICAL_KEY,
  );
  if (!cov.ok) {
    return cov.observation;
  }

  return {
    modality: 'thermal',
    state: 'quiet',
    summary: `No NASA FIRMS hotspot or thermal escalation detected within ${spacetime.radiusKm} km during claimed window.`,
    observedAtMs: cov.observedAtMs,
    sourceKey: WILDFIRE_CANONICAL_KEY,
    evidenceIds: [],
    reasonCode: 'thermal_no_hotspot_in_window',
  };
}

async function queryOrbitalAdapter(
  ctx: SensorAdapterContext,
  deps: {
    readCache: typeof readCachedJson;
    setCache: typeof setCachedJson;
    computeOrbitalPasses: typeof computePointPasses;
    fetchFn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
    signal: AbortSignal;
    waitUntil?: (p: Promise<unknown>) => void;
  },
): Promise<SensorObservation> {
  const { spacetime, resolution, nowMs } = ctx;
  const point = { lat: roundToCell(spacetime.lat), lon: roundToCell(spacetime.lon) };
  const cacheKey = pointPassesCacheKey(point);

  const cachedRead = await deps.readCache(cacheKey, false);
  let passesResp: GetPointPassesResponse | null =
    cachedRead.status === 'hit' && cachedRead.value && typeof cachedRead.value === 'object'
      ? (cachedRead.value as GetPointPassesResponse)
      : null;

  if (!passesResp) {
    if (deps.signal.aborted) {
      return {
        modality: 'orbital',
        state: 'unavailable',
        summary: 'orbital sensor lookup timed out before catalog read.',
        sourceKey: cacheKey,
        evidenceIds: [],
        reasonCode: 'sensor_timeout',
      };
    }

    const catalogRead = await deps.readCache(ORBITAL_CATALOG_KEY, true);
    if (deps.signal.aborted) {
      return {
        modality: 'orbital',
        state: 'unavailable',
        summary: 'orbital sensor lookup timed out before pass computation.',
        sourceKey: ORBITAL_CATALOG_KEY,
        evidenceIds: [],
        reasonCode: 'sensor_timeout',
      };
    }

    if (catalogRead.status !== 'hit') {
      return {
        modality: 'orbital',
        state: 'unavailable',
        summary: 'Orbital satellite TLE catalog cache is unavailable.',
        sourceKey: ORBITAL_CATALOG_KEY,
        evidenceIds: [],
        reasonCode: 'orbital_catalog_unavailable',
      };
    }

    const archiveFetch = createArchiveFetch(deps.fetchFn);

    passesResp = await deps.computeOrbitalPasses(point, catalogRead.value, nowMs, {
      fetch: archiveFetch,
      signal: deps.signal,
    });

    if (!passesResp.stale && passesResp.archiveStatus === 'complete' && !(passesResp.failedSources?.length)) {
      const writePromise = deps.setCache(cacheKey, passesResp, ORBITAL_CACHE_TTL_SECONDS).catch(() => false);
      deps.waitUntil?.(writePromise);
    }
  }

  const overlappingAcqs = (passesResp.acquisitions ?? []).filter(
    (acq) => acq.endMs >= spacetime.windowStartMs && acq.startMs <= spacetime.windowEndMs,
  );
  const clearAcqs = overlappingAcqs.filter(
    (acq) =>
      acq.profileId === 'sentinel-1' ||
      acq.cloudCoverPct === undefined ||
      acq.cloudCoverPct < OPTICAL_CLOUD_OBSCURED_PCT,
  );

  const failedSources = Array.isArray(passesResp.failedSources) ? passesResp.failedSources : [];
  const archiveIncomplete = passesResp.archiveStatus !== 'complete' || failedSources.length > 0;
  if (passesResp.stale || archiveIncomplete) {
    const partialEvidence = [
      ...clearAcqs.flatMap((a) => (a.itemIds ?? []).map((id) => `stac:${id}`)),
      ...(resolution.nearbyWatchedSiteId ? [`site:${resolution.nearbyWatchedSiteId}`] : []),
    ].slice(0, 5);
    const reasonDetail = passesResp.stale
      ? 'catalog was stale'
      : `archive status ${passesResp.archiveStatus}${failedSources.length > 0 ? ` (failed: ${failedSources.join(', ')})` : ''}`;
    return {
      modality: 'orbital',
      state: 'unavailable',
      summary: `Orbital STAC/catalog read incomplete (${reasonDetail}).`,
      sourceKey: cacheKey,
      evidenceIds: partialEvidence,
      reasonCode: passesResp.stale ? 'orbital_catalog_stale' : 'orbital_archive_partial_failure',
    };
  }

  const overlappingPasses = (passesResp.passes ?? []).filter(
    (pass) => pass.timeMs >= spacetime.windowStartMs && pass.timeMs <= spacetime.windowEndMs,
  );

  if (overlappingAcqs.length === 0) {
    const hasPass = overlappingPasses.length > 0;
    return {
      modality: 'orbital',
      state: 'blind',
      summary: hasPass
        ? `${overlappingPasses.length} imaging satellite pass(es) occurred in window, with no published STAC acquisition yet.`
        : 'No Sentinel-1 SAR or Sentinel-2/Landsat optical acquisition overlapped the claimed window.',
      sourceKey: cacheKey,
      evidenceIds: resolution.nearbyWatchedSiteId ? [`site:${resolution.nearbyWatchedSiteId}`] : [],
      reasonCode: hasPass ? 'orbital_no_published_acquisition' : 'orbital_no_pass_in_window',
    };
  }

  if (clearAcqs.length === 0) {
    const cloudValues = overlappingAcqs
      .map((acq) => acq.cloudCoverPct)
      .filter((pct): pct is number => typeof pct === 'number' && Number.isFinite(pct));
    const minCloud = cloudValues.length > 0 ? Math.min(...cloudValues) : 100;
    const firstAcq = overlappingAcqs[0]!;
    const itemEvidence = overlappingAcqs.flatMap((a) => (a.itemIds ?? []).map((id) => `stac:${id}`)).slice(0, 5);
    return {
      modality: 'orbital',
      state: 'blind',
      summary: `Optical acquisitions in window were cloud-obscured (minimum cloud cover ${Math.round(minCloud)}%).`,
      observedAtMs: overlapTimestampMs(firstAcq.startMs, firstAcq.endMs, spacetime),
      cloudCoverPct: minCloud,
      sourceKey: cacheKey,
      evidenceIds: itemEvidence,
      reasonCode: 'orbital_cloud_obscured',
    };
  }

  const firstClear = clearAcqs[0]!;
  const evidenceIds = [
    ...clearAcqs.flatMap((a) => (a.itemIds ?? []).map((id) => `stac:${id}`)),
    ...(resolution.nearbyWatchedSiteId ? [`site:${resolution.nearbyWatchedSiteId}`] : []),
  ].slice(0, 5);

  // Per #10708 (`site-imagery.ts`), automated change scoring is shadowed: clear imagery is
  // surfaced with STAC item evidence as `blind` for human visual inspection, never `quiet`.
  return {
    modality: 'orbital',
    state: 'blind',
    summary: `Clear ${firstClear.profileId} acquisition available (${firstClear.cloudCoverPct !== undefined ? `${Math.round(firstClear.cloudCoverPct)}% cloud` : 'all-weather SAR'}); automated change scoring disabled pending visual inspection.`,
    observedAtMs: overlapTimestampMs(firstClear.startMs, firstClear.endMs, spacetime),
    ...(firstClear.cloudCoverPct !== undefined ? { cloudCoverPct: firstClear.cloudCoverPct } : {}),
    sourceKey: cacheKey,
    evidenceIds,
    reasonCode: 'orbital_imagery_uninspected',
  };
}

const FAA_AIRPORT_SET = new Set(FAA_AIRPORTS);
const INTL_AIRPORT_SET = new Set(AVIATIONSTACK_AIRPORTS);

async function queryAviationAdapter(
  ctx: SensorAdapterContext,
  readCache: typeof readCachedJson,
  loadNotams: typeof loadNotamClosures,
): Promise<SensorObservation> {
  const { spacetime, resolution, nowMs, anchorMs } = ctx;
  if (resolution.targetAirportConflict) {
    return {
      modality: 'aviation',
      state: 'blind',
      summary: 'Claim names multiple airports and cannot be scoped to a single airport.',
      sourceKey: AVIATION_NOTAM_KEY,
      evidenceIds: [],
      reasonCode: 'aviation_named_airport_conflict',
    };
  }

  const searchRadiusKm = Math.max(spacetime.radiusKm, 75);
  const targetIata = resolution.targetAirportIata?.toUpperCase() ?? null;
  const targetIcao = resolution.targetAirportIcao?.toUpperCase() ?? null;
  const scopedToNamedAirport = Boolean(targetIata || targetIcao);

  // When a claim names a specific airport, evaluate only that airport within radius
  // so neighboring hubs (e.g., EWR vs JFK) cannot corroborate or mask it.
  const nearbyAirports = MONITORED_AIRPORTS.filter((airport) =>
    scopedToNamedAirport
      ? (targetIata !== null && airport.iata.toUpperCase() === targetIata) ||
        (targetIcao !== null && airport.icao.toUpperCase() === targetIcao)
      : true,
  )
    .map((airport) => ({
      airport,
      distanceKm: haversineKm(spacetime.lat, spacetime.lon, airport.lat, airport.lon),
    }))
    .filter((entry) => entry.distanceKm <= searchRadiusKm)
    .sort((a, b) => a.distanceKm - b.distanceKm);

  if (nearbyAirports.length === 0) {
    return {
      modality: 'aviation',
      state: 'blind',
      summary: scopedToNamedAirport
        ? 'Named airport conflicts with supplied target coordinates.'
        : `No monitored airport within ${Math.round(searchRadiusKm)} km of target coordinates.`,
      sourceKey: AVIATION_NOTAM_KEY,
      evidenceIds: [],
      reasonCode: scopedToNamedAirport ? 'aviation_named_airport_conflict' : 'aviation_no_monitored_airport_nearby',
    };
  }

  if (
    isOutsideFutureWindow(spacetime, nowMs) ||
    anchorMs > nowMs + FUTURE_WINDOW_TOLERANCE_MS ||
    spacetime.windowEndMs < nowMs ||
    anchorMs < nowMs - AVIATION_LIVE_LOOKBACK_TOLERANCE_MS
  ) {
    return {
      modality: 'aviation',
      state: 'blind',
      summary: 'Aviation NOTAM and delay feeds track live airport status only and do not archive past windows.',
      sourceKey: AVIATION_NOTAM_KEY,
      evidenceIds: [],
      reasonCode: 'aviation_historical_window_not_archived',
    };
  }

  const [notamResult, faaRead, intlRead] = await Promise.all([
    loadNotams(),
    readCache(AVIATION_FAA_KEY, true),
    readCache(AVIATION_INTL_KEY, true),
  ]);

  const faaData = faaRead.status === 'hit' ? (faaRead.value as { alerts?: unknown[] } | null) : null;
  const faaValid = Boolean(faaData && Array.isArray(faaData.alerts) && faaData.alerts.every(isValidAirportDelayAlert));
  const faaAlerts = faaValid ? (faaData!.alerts as AirportDelayAlert[]) : [];

  const intlData = intlRead.status === 'hit' ? (intlRead.value as { alerts?: unknown[]; coverage?: unknown[] } | null) : null;
  const intlValid = Boolean(
    intlData &&
      Array.isArray(intlData.alerts) &&
      intlData.alerts.every(isValidAirportDelayAlert) &&
      (intlData.coverage === undefined ||
        (Array.isArray(intlData.coverage) && intlData.coverage.every(isValidIntlCoverage))),
  );
  const intlAlerts = intlValid ? (intlData!.alerts as AirportDelayAlert[]) : [];
  const intlCoverageRows =
    intlValid && Array.isArray(intlData?.coverage) ? intlData.coverage.filter(isValidIntlCoverage) : [];
  const intlNormalIatas = new Set(
    intlCoverageRows
      .filter((hub) => hub.status === 'normal')
      .map((hub) => hub.iata),
  );
  const intlDisruptedIatas = new Set(
    intlCoverageRows
      .filter((hub) => hub.status === 'disruption')
      .map((hub) => hub.iata),
  );
  const intlFailedIatas = new Set(
    intlCoverageRows
      .filter((hub) => hub.status === 'failed')
      .map((hub) => hub.iata),
  );

  const notamData = notamResult.data;
  const closedIcaos = new Set(notamData?.closedIcaos ?? []);
  const restrictedIcaos = new Set(notamData?.restrictedIcaos ?? []);
  const notamCovered = new Set(notamData?.coveredIcaos ?? []);

  const needsFaa = nearbyAirports.some(({ airport }) => FAA_AIRPORT_SET.has(airport.iata));
  const needsIntl = nearbyAirports.some(({ airport }) => INTL_AIRPORT_SET.has(airport.iata));
  const hasFailedIntlHub = nearbyAirports.some(({ airport }) => intlFailedIatas.has(airport.iata));
  const aviationSourceDegraded =
    notamResult.unavailable ||
    (needsFaa && !faaValid) ||
    (needsIntl && (!intlValid || hasFailedIntlHub));

  const allAlerts = [...faaAlerts, ...intlAlerts];
  const disruptionEvidence: string[] = [];
  const disruptionDetails: string[] = [];
  let closestDisruptionKm = Number.POSITIVE_INFINITY;
  let observedDisruptionAtMs: number | undefined;
  let coveredNormalEntry: { iata: string; distanceKm: number } | null = null;

  for (const { airport, distanceKm } of nearbyAirports) {
    const isClosed = closedIcaos.has(airport.icao);
    const isRestricted = restrictedIcaos.has(airport.icao);
    const matchingAlert = allAlerts.find((a) => {
      if (a.iata !== airport.iata) return false;
      if (a.severity !== 'FLIGHT_DELAY_SEVERITY_SEVERE' && a.severity !== 'FLIGHT_DELAY_SEVERITY_MAJOR') {
        return false;
      }
      if (typeof a.updatedAt === 'number' && Number.isFinite(a.updatedAt) && a.updatedAt > 0) {
        return a.updatedAt >= spacetime.windowStartMs && a.updatedAt <= spacetime.windowEndMs;
      }
      return true;
    });

    if (isClosed || isRestricted || matchingAlert) {
      closestDisruptionKm = Math.min(closestDisruptionKm, distanceKm);
      if (isClosed || isRestricted) {
        disruptionEvidence.push(`notam:${airport.icao}`);
        disruptionDetails.push(`${airport.icao} ${isClosed ? 'NOTAM closure' : 'NOTAM restriction'}`);
        observedDisruptionAtMs ??= nowMs;
      } else if (matchingAlert) {
        disruptionEvidence.push(`airport:${airport.iata}`);
        disruptionDetails.push(`${airport.iata} ${matchingAlert.severity.replace('FLIGHT_DELAY_SEVERITY_', '').toLowerCase()} delay`);
        if (typeof matchingAlert.updatedAt === 'number' && Number.isFinite(matchingAlert.updatedAt) && matchingAlert.updatedAt > 0) {
          observedDisruptionAtMs ??= matchingAlert.updatedAt;
        } else {
          observedDisruptionAtMs ??= nowMs;
        }
      }
      continue;
    }

    const hasDelayCoverage = FAA_AIRPORT_SET.has(airport.iata)
      ? faaValid
      : INTL_AIRPORT_SET.has(airport.iata)
        ? intlValid && intlNormalIatas.has(airport.iata)
        : false;
    const coveredByNotam = !notamResult.unavailable && notamCovered.has(airport.icao);
    if (!coveredNormalEntry && coveredByNotam && hasDelayCoverage) {
      coveredNormalEntry = { iata: airport.iata, distanceKm };
    }
  }

  if (disruptionEvidence.length > 0) {
    return {
      modality: 'aviation',
      state: 'corroborated',
      summary: `Aviation disruption observed near target: ${disruptionDetails.slice(0, 3).join('; ')}.`,
      observedAtMs: observedDisruptionAtMs ?? nowMs,
      distanceKm: roundKm(closestDisruptionKm),
      sourceKey: AVIATION_NOTAM_KEY,
      evidenceIds: disruptionEvidence.slice(0, 5),
      reasonCode: 'aviation_notam_or_disruption_matched',
      ...(aviationSourceDegraded ? { sourceDegraded: true } : {}),
    };
  }

  if (aviationSourceDegraded) {
    return {
      modality: 'aviation',
      state: 'unavailable',
      summary: 'Aviation NOTAM or applicable airport delay caches are unavailable.',
      sourceKey: AVIATION_NOTAM_KEY,
      evidenceIds: [],
      reasonCode: 'aviation_feeds_unavailable',
    };
  }

  const disruptedHub = nearbyAirports.find(({ airport }) => intlDisruptedIatas.has(airport.iata));
  if (disruptedHub) {
    return {
      modality: 'aviation',
      state: 'blind',
      summary: `Monitored airport ${disruptedHub.airport.iata} (${roundKm(disruptedHub.distanceKm)} km) reported non-severe delay/disruption rather than normal ops, below the severe/major closure threshold.`,
      observedAtMs: nowMs,
      distanceKm: roundKm(disruptedHub.distanceKm),
      sourceKey: AVIATION_INTL_KEY,
      evidenceIds: [`airport:${disruptedHub.airport.iata}`],
      reasonCode: 'aviation_nonsevere_disruption_observed',
    };
  }

  if (coveredNormalEntry) {
    return {
      modality: 'aviation',
      state: 'quiet',
      summary: `Monitored airport ${coveredNormalEntry.iata} (${roundKm(coveredNormalEntry.distanceKm)} km) reported normal ops with no NOTAM closure.`,
      observedAtMs: nowMs,
      distanceKm: roundKm(coveredNormalEntry.distanceKm),
      sourceKey: AVIATION_NOTAM_KEY,
      evidenceIds: [`airport:${coveredNormalEntry.iata}`],
      reasonCode: 'aviation_normal_ops_observed',
    };
  }

  return {
    modality: 'aviation',
    state: 'blind',
    summary: `Nearby monitored airport(s) (${nearbyAirports.slice(0, 2).map((n) => n.airport.iata).join(', ')}) lacked active telemetry coverage.`,
    sourceKey: AVIATION_NOTAM_KEY,
    evidenceIds: [],
    reasonCode: 'aviation_airport_not_covered',
  };
}

function isWithinUkmtoAor(lat: number, lon: number): boolean {
  // UKMTO voluntary reporting area spans the Red Sea, Gulf of Aden, Arabian Sea, and Persian Gulf.
  return lat >= -15 && lat <= 32 && lon >= 30 && lon <= 78;
}

async function queryMaritimeAdapter(
  ctx: SensorAdapterContext,
  readCache: typeof readCachedJson,
): Promise<SensorObservation> {
  const { spacetime, nowMs } = ctx;
  const [ukmtoRead, navWarnRead] = await Promise.all([
    readCache(MARITIME_UKMTO_KEY, true),
    readCache(MARITIME_NAVWARN_KEY, false),
  ]);

  const ukmtoPayload = ukmtoRead.status === 'hit' ? ukmtoRead.value : null;
  const ukmto = readUkmtoSnapshot(ukmtoPayload, nowMs);
  const searchRadiusKm = Math.max(spacetime.radiusKm, 100);

  if (ukmto.dataAvailable) {
    const matchedIncidents = ukmto.incidents
      .map((inc) => ({
        inc,
        distanceKm: haversineKm(spacetime.lat, spacetime.lon, inc.location!.latitude, inc.location!.longitude),
      }))
      .filter(
        ({ inc, distanceKm }) =>
          distanceKm <= searchRadiusKm &&
          inc.occurredAt >= spacetime.windowStartMs &&
          inc.occurredAt <= spacetime.windowEndMs,
      )
      .sort((a, b) => a.distanceKm - b.distanceKm || b.inc.occurredAt - a.inc.occurredAt);

    if (matchedIncidents.length > 0) {
      const top = matchedIncidents[0]!;
      return {
        modality: 'maritime',
        state: 'corroborated',
        summary: `UKMTO maritime incident ${top.inc.incidentNumber} (${top.inc.incidentType}) near ${top.inc.place}.`,
        observedAtMs: top.inc.occurredAt,
        distanceKm: roundKm(top.distanceKm),
        sourceKey: MARITIME_UKMTO_KEY,
        evidenceIds: matchedIncidents.slice(0, 5).map(({ inc }) => `ukmto:${inc.id}`),
        reasonCode: 'maritime_ukmto_incident_matched',
      };
    }
  }

  const navWarnData =
    navWarnRead.status === 'hit' ? (navWarnRead.value as Partial<ListNavigationalWarningsResponse> | null) : null;
  if (navWarnData && navWarnData.dataAvailable === true && Array.isArray(navWarnData.warnings)) {
    const nearbyChokepoints = CHOKEPOINT_REGISTRY.filter(
      (cp) => haversineKm(spacetime.lat, spacetime.lon, cp.lat, cp.lon) <= 150,
    );
    if (nearbyChokepoints.length > 0) {
      const matchedWarnings = navWarnData.warnings.filter((warning) => {
        if (!warning || typeof warning.issuedAt !== 'number' || warning.issuedAt <= 0) return false;
        if (warning.issuedAt < spacetime.windowStartMs || warning.issuedAt > spacetime.windowEndMs) return false;
        const text = `${warning.title ?? ''} ${warning.area ?? ''} ${warning.text ?? ''}`.toLowerCase();
        return nearbyChokepoints.some(
          (cp) =>
            text.includes(cp.displayName.toLowerCase()) ||
            text.includes(cp.relayName.toLowerCase()) ||
            (cp.corridorRiskName ? text.includes(cp.corridorRiskName.toLowerCase()) : false),
        );
      });
      if (matchedWarnings.length > 0) {
        const first = matchedWarnings[0]!;
        const cpDist = Math.min(
          ...nearbyChokepoints.map((cp) => haversineKm(spacetime.lat, spacetime.lon, cp.lat, cp.lon)),
        );
        return {
          modality: 'maritime',
          state: 'corroborated',
          summary: `${matchedWarnings.length} active navigational warning(s) matched near ${nearbyChokepoints[0]!.displayName}.`,
          observedAtMs: first.issuedAt,
          distanceKm: roundKm(cpDist),
          sourceKey: MARITIME_NAVWARN_KEY,
          evidenceIds: matchedWarnings.slice(0, 5).map((w) => `navwarn:${w.id}`),
          reasonCode: 'maritime_navwarning_matched',
        };
      }
    }
  }

  if (isOutsideFutureWindow(spacetime, nowMs)) {
    return {
      modality: 'maritime',
      state: 'blind',
      summary: 'Claimed window lies in the future and has not been observed by maritime sensors.',
      sourceKey: MARITIME_UKMTO_KEY,
      evidenceIds: [],
      reasonCode: 'future_window_not_yet_observed',
    };
  }

  if (!ukmto.dataAvailable) {
    return {
      modality: 'maritime',
      state: 'unavailable',
      summary: 'UKMTO maritime incident snapshot is unavailable.',
      sourceKey: MARITIME_UKMTO_KEY,
      evidenceIds: [],
      reasonCode: 'maritime_ukmto_unavailable',
    };
  }

  if (!isWithinUkmtoAor(spacetime.lat, spacetime.lon)) {
    return {
      modality: 'maritime',
      state: 'blind',
      summary: 'Target coordinates lie outside UKMTO voluntary reporting area (Red Sea / Persian Gulf / Indian Ocean).',
      sourceKey: MARITIME_UKMTO_KEY,
      evidenceIds: [],
      reasonCode: 'maritime_outside_ukmto_aor',
    };
  }

  if (ukmto.stale) {
    return {
      modality: 'maritime',
      state: 'blind',
      summary: 'UKMTO snapshot exceeded freshness threshold.',
      sourceKey: MARITIME_UKMTO_KEY,
      evidenceIds: [],
      reasonCode: 'maritime_snapshot_stale',
    };
  }

  const cov = checkRollingWindowCoverage(
    spacetime,
    nowMs,
    ctx.anchorMs,
    ukmto.fetchedAt,
    DAY_MS,
    'maritime',
    MARITIME_UKMTO_KEY,
  );
  if (!cov.ok) {
    return cov.observation;
  }

  return {
    modality: 'maritime',
    state: 'quiet',
    summary: `UKMTO snapshot active inside AOR with no matching incident within ${Math.round(searchRadiusKm)} km.`,
    observedAtMs: cov.observedAtMs,
    sourceKey: MARITIME_UKMTO_KEY,
    evidenceIds: [],
    reasonCode: 'maritime_no_ukmto_incident_in_window',
  };
}

async function queryOutageAdapter(
  ctx: SensorAdapterContext,
  readCache: typeof readCachedJson,
): Promise<SensorObservation> {
  const { spacetime, resolution, nowMs, anchorMs } = ctx;
  const [outageRead, metaRead] = await Promise.all([
    readCache(OUTAGE_SEED_KEY, true),
    readCache(OUTAGE_META_KEY, true),
  ]);

  const outageData =
    outageRead.status === 'hit' ? (outageRead.value as Partial<ListInternetOutagesResponse> | null) : null;
  if (!outageData || !Array.isArray(outageData.outages)) {
    return {
      modality: 'outage',
      state: 'unavailable',
      summary: 'Infrastructure internet outage cache is unavailable.',
      sourceKey: OUTAGE_SEED_KEY,
      evidenceIds: [],
      reasonCode: 'outage_cache_unavailable',
    };
  }

  const targetIso2 = normalizeCountryToIso2(resolution.countryCode) ?? normalizeCountryToIso2(resolution.countryName);
  if (!targetIso2) {
    return {
      modality: 'outage',
      state: 'blind',
      summary: 'Target coordinates or claim text could not be attributed to an unambiguous country for outage checks.',
      sourceKey: OUTAGE_SEED_KEY,
      evidenceIds: [],
      reasonCode: 'outage_country_unresolved',
    };
  }

  // Cloudflare Radar outage records carry country centroids, not event coordinates,
  // so matching uses normalized ISO2 country codes instead of local marker radius.
  const countryMatches: Array<{ id: string; title: string; observedAtMs: number; nationwide: boolean }> = [];
  let oldestFiniteDetectedAt = Number.POSITIVE_INFINITY;
  for (const outage of outageData.outages) {
    if (!outage || typeof outage.detectedAt !== 'number' || !Number.isFinite(outage.detectedAt)) continue;
    oldestFiniteDetectedAt = Math.min(oldestFiniteDetectedAt, outage.detectedAt);
    const outEnd =
      typeof outage.endedAt === 'number' && Number.isFinite(outage.endedAt) && outage.endedAt > 0
        ? outage.endedAt
        : nowMs;
    if (outEnd < spacetime.windowStartMs || outage.detectedAt > spacetime.windowEndMs) continue;

    if (normalizeCountryToIso2(outage.country) !== targetIso2) continue;

    const outageTypeUpper = (outage.outageType ?? '').trim().toUpperCase();
    const nationwide = outageTypeUpper === 'NATIONWIDE' || outage.severity === 'OUTAGE_SEVERITY_TOTAL';
    countryMatches.push({
      id: outage.id || outage.title || 'outage',
      title: outage.title || targetIso2,
      observedAtMs: Math.max(outage.detectedAt, spacetime.windowStartMs),
      nationwide,
    });
  }

  const nationwideMatches = countryMatches.filter((m) => m.nationwide);
  const corroborating = resolution.isCountryScoped ? countryMatches : nationwideMatches;
  if (corroborating.length > 0) {
    const first = corroborating[0]!;
    return {
      modality: 'outage',
      state: 'corroborated',
      summary: `Internet outage matched for ${targetIso2}: ${first.title} (${corroborating.length} outage event(s)).`,
      observedAtMs: first.observedAtMs,
      sourceKey: OUTAGE_SEED_KEY,
      evidenceIds: corroborating.slice(0, 5).map((m) => `outage:${m.id}`),
      reasonCode: 'outage_country_incident_matched',
    };
  }

  if (countryMatches.length > 0 && !resolution.isCountryScoped) {
    return {
      modality: 'outage',
      state: 'blind',
      summary: `Sub-national outage record(s) exist for ${targetIso2}, but country-centroid Cloudflare Radar markers cannot verify a point-scoped claim.`,
      sourceKey: OUTAGE_SEED_KEY,
      evidenceIds: countryMatches.slice(0, 5).map((m) => `outage:${m.id}`),
      reasonCode: 'outage_subnational_scope_unverifiable',
    };
  }

  const fetchedAt =
    (typeof outageData.fetchedAt === 'number' && Number.isFinite(outageData.fetchedAt) && outageData.fetchedAt > 0
      ? outageData.fetchedAt
      : 0) || extractSeedMetaFetchedAt(metaRead.status === 'hit' ? metaRead.value : null);

  if (fetchedAt <= 0 || nowMs - fetchedAt > FEED_STALE_MS) {
    return {
      modality: 'outage',
      state: 'unavailable',
      summary: 'Infrastructure outage feed freshness timestamp is missing or stale.',
      sourceKey: OUTAGE_SEED_KEY,
      evidenceIds: [],
      reasonCode: 'outage_feed_stale',
    };
  }

  const effectiveCoverageStartMs =
    outageData.outages.length >= OUTAGE_FEED_LIMIT && Number.isFinite(oldestFiniteDetectedAt)
      ? oldestFiniteDetectedAt
      : undefined;

  const cov = checkRollingWindowCoverage(
    spacetime,
    nowMs,
    anchorMs,
    fetchedAt,
    OUTAGE_RETENTION_MS,
    'outage',
    OUTAGE_SEED_KEY,
    effectiveCoverageStartMs,
  );
  if (!cov.ok) {
    return cov.observation;
  }

  return {
    modality: 'outage',
    state: 'quiet',
    summary: `Cloudflare Radar / infrastructure outage feed is current with no matching outage in ${targetIso2} during window.`,
    observedAtMs: cov.observedAtMs,
    sourceKey: OUTAGE_SEED_KEY,
    evidenceIds: [],
    reasonCode: 'outage_no_country_incident_in_window',
  };
}

async function querySeismicAdapter(
  ctx: SensorAdapterContext,
  readCache: typeof readCachedJson,
): Promise<SensorObservation> {
  const { spacetime, resolution, nowMs } = ctx;
  const [seismicRead, metaRead] = await Promise.all([
    readCache(SEISMIC_SEED_KEY, true),
    readCache(SEISMIC_META_KEY, true),
  ]);

  const seismicData =
    seismicRead.status === 'hit' ? (seismicRead.value as Partial<ListEarthquakesResponse> | null) : null;
  if (!seismicData || !Array.isArray(seismicData.earthquakes)) {
    return {
      modality: 'seismic',
      state: 'unavailable',
      summary: 'USGS / NRCan seismology cache is unavailable.',
      sourceKey: SEISMIC_SEED_KEY,
      evidenceIds: [],
      reasonCode: 'seismic_cache_unavailable',
    };
  }

  const searchRadiusKm = Math.max(spacetime.radiusKm, 75);
  const matchedQuakes = seismicData.earthquakes
    .filter((q) => q && q.location && typeof q.occurredAt === 'number' && Number.isFinite(q.occurredAt))
    .map((q) => ({
      q,
      distanceKm: haversineKm(spacetime.lat, spacetime.lon, q.location!.latitude, q.location!.longitude),
    }))
    .filter(
      ({ q, distanceKm }) =>
        distanceKm <= searchRadiusKm &&
        q.occurredAt >= spacetime.windowStartMs &&
        q.occurredAt <= spacetime.windowEndMs,
    )
    .sort((a, b) => a.distanceKm - b.distanceKm || b.q.magnitude - a.q.magnitude);

  if (matchedQuakes.length > 0) {
    const top = matchedQuakes[0]!;
    const depthNote = Number.isFinite(top.q.depthKm) ? ` depth ${top.q.depthKm} km` : '';
    const categoryNote = top.q.category ? ` (${top.q.category})` : '';
    return {
      modality: 'seismic',
      state: 'corroborated',
      summary: `Seismic event M${top.q.magnitude}${depthNote}${categoryNote} recorded near ${top.q.place || 'target'}.`,
      observedAtMs: top.q.occurredAt,
      distanceKm: roundKm(top.distanceKm),
      sourceKey: SEISMIC_SEED_KEY,
      evidenceIds: matchedQuakes.slice(0, 5).map(({ q }) => `seismic:${q.id}`),
      reasonCode: 'seismic_event_matched',
    };
  }

  if (isOutsideFutureWindow(spacetime, nowMs)) {
    return {
      modality: 'seismic',
      state: 'blind',
      summary: 'Claimed window lies in the future and has not been observed by seismic sensors.',
      sourceKey: SEISMIC_SEED_KEY,
      evidenceIds: [],
      reasonCode: 'future_window_not_yet_observed',
    };
  }

  // Conventional strikes often yield energy below M2.5+ regional catalog detection thresholds,
  // so absence of a cataloged earthquake cannot confirm a kinetic strike was quiet.
  if (resolution.claimCategory === 'kinetic_strike') {
    return {
      modality: 'seismic',
      state: 'blind',
      summary: 'No cataloged earthquake within range; conventional strikes can fall below regional M2.5+ seismic catalog thresholds.',
      sourceKey: SEISMIC_SEED_KEY,
      evidenceIds: [],
      reasonCode: 'seismic_below_detection_threshold',
    };
  }

  const fetchedAt = extractSeedMetaFetchedAt(metaRead.status === 'hit' ? metaRead.value : null);
  if (fetchedAt <= 0 || nowMs - fetchedAt > FEED_STALE_MS) {
    return {
      modality: 'seismic',
      state: 'unavailable',
      summary: 'Seismic catalog freshness timestamp is missing or stale.',
      sourceKey: SEISMIC_SEED_KEY,
      evidenceIds: [],
      reasonCode: 'seismic_feed_stale',
    };
  }

  const cov = checkRollingWindowCoverage(
    spacetime,
    nowMs,
    ctx.anchorMs,
    fetchedAt,
    SEISMIC_RETENTION_MS,
    'seismic',
    SEISMIC_SEED_KEY,
  );
  if (!cov.ok) {
    return cov.observation;
  }

  return {
    modality: 'seismic',
    state: 'quiet',
    summary: `Seismic catalog current with no M2.5+ event within ${Math.round(searchRadiusKm)} km during window.`,
    observedAtMs: cov.observedAtMs,
    sourceKey: SEISMIC_SEED_KEY,
    evidenceIds: [],
    reasonCode: 'seismic_no_event_in_window',
  };
}

/**
 * Fans out across all selected physical sensor modalities in parallel with strict
 * per-sensor timeouts and fault isolation (`Promise.allSettled`).
 */
export async function queryPhysicalSensors(
  spacetime: ResolvedSpacetime,
  resolution: SpacetimeResolution,
  deps: PhysicalSensorsDeps = {},
): Promise<SensorObservation[]> {
  const nowMs = deps.nowMs ?? Date.now();
  const anchorMs = deps.anchorMs ?? Math.min(nowMs, spacetime.windowEndMs);
  const defaultSensorTimeoutMs = deps.sensorTimeoutMs ?? DEFAULT_SENSOR_TIMEOUT_MS;
  const defaultOrbitalTimeoutMs = deps.orbitalTimeoutMs ?? ORBITAL_SENSOR_TIMEOUT_MS;
  const deadlineMs = deps.deadlineMs ?? Date.now() + Math.max(defaultSensorTimeoutMs, defaultOrbitalTimeoutMs);

  const readCache = deps.readCache ?? readCachedJson;
  const setCache = deps.setCache ?? setCachedJson;
  const loadNotams = deps.loadNotams ?? loadNotamClosures;
  const computeOrbitalPassesFn = deps.computeOrbitalPasses ?? computePointPasses;
  const fetchFn = deps.fetchFn ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));

  const modalities = selectModalitiesForClaim(resolution.claimCategory, spacetime, resolution);
  const ctx: SensorAdapterContext = { spacetime, resolution, nowMs, anchorMs, deadlineMs };

  const runAdapter = (modality: SensorModality): Promise<SensorObservation> => {
    const remainingBudget = deadlineMs - Date.now();
    if (remainingBudget <= 0) {
      return Promise.resolve({
        modality,
        state: 'unavailable',
        summary: `${modality} sensor lookup skipped: handler deadline exceeded.`,
        sourceKey: defaultSourceKeyForModality(modality),
        evidenceIds: [],
        reasonCode: 'sensor_timeout',
      });
    }

    const baseTimeout = modality === 'orbital' ? defaultOrbitalTimeoutMs : defaultSensorTimeoutMs;
    const timeoutMs = Math.min(baseTimeout, remainingBudget);

    const override = deps.adapters?.[modality];
    if (override) {
      return withSensorTimeout(modality, () => override(ctx), timeoutMs);
    }

    switch (modality) {
      case 'thermal':
        return withSensorTimeout(modality, () => queryThermalAdapter(ctx, readCache), timeoutMs);
      case 'orbital':
        return withSensorTimeout(
          modality,
          (signal) =>
            queryOrbitalAdapter(ctx, {
              readCache,
              setCache,
              computeOrbitalPasses: computeOrbitalPassesFn,
              fetchFn,
              signal,
              waitUntil: deps.waitUntil,
            }),
          timeoutMs,
        );
      case 'aviation':
        return withSensorTimeout(modality, () => queryAviationAdapter(ctx, readCache, loadNotams), timeoutMs);
      case 'maritime':
        return withSensorTimeout(modality, () => queryMaritimeAdapter(ctx, readCache), timeoutMs);
      case 'outage':
        return withSensorTimeout(modality, () => queryOutageAdapter(ctx, readCache), timeoutMs);
      case 'seismic':
        return withSensorTimeout(modality, () => querySeismicAdapter(ctx, readCache), timeoutMs);
    }
  };

  const settled = await Promise.allSettled(modalities.map(runAdapter));
  return settled.map((entry, idx) => {
    const modality = modalities[idx]!;
    if (entry.status === 'fulfilled') return entry.value;
    const msg = entry.reason instanceof Error ? entry.reason.message : 'unknown error';
    return {
      modality,
      state: 'unavailable',
      summary: `${modality} sensor adapter rejected: ${msg}`,
      sourceKey: defaultSourceKeyForModality(modality),
      evidenceIds: [],
      reasonCode: 'sensor_read_error',
    };
  });
}

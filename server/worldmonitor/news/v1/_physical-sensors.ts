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
import { readCachedJson, setCachedJson } from '../../../_shared/redis';
import { isValidAirportDelayAlert, isValidIntlCoverage, loadNotamClosures } from '../../aviation/v1/_shared';
import { computePointPasses, createArchiveFetch, pointPassesCacheKey, roundToCell } from '../../orbital/v1/get-point-passes';
import { haversineKm, type SpacetimeResolution } from './_claim-spacetime';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const FEED_STALE_MS = 6 * HOUR_MS;
const FIRMS_RETENTION_MS = 48 * HOUR_MS;
const OUTAGE_RETENTION_MS = 7 * DAY_MS;
const SEISMIC_RETENTION_MS = 7 * DAY_MS;
const AVIATION_CURRENT_WINDOW_MS = 24 * HOUR_MS;
const FUTURE_WINDOW_TOLERANCE_MS = 60_000;
const DEFAULT_SENSOR_TIMEOUT_MS = 4_000;
const ORBITAL_SENSOR_TIMEOUT_MS = 6_000;
const ORBITAL_CACHE_TTL_SECONDS = 600;
const OPTICAL_CLOUD_OBSCURED_PCT = 40;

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

const FAA_AIRPORT_SET = new Set(FAA_AIRPORTS);
const INTL_AIRPORT_SET = new Set(AVIATIONSTACK_AIRPORTS);

export interface SensorAdapterContext {
  readonly spacetime: ResolvedSpacetime;
  readonly resolution: SpacetimeResolution;
  readonly nowMs: number;
  readonly deadlineMs: number;
}

export interface PhysicalSensorsDeps {
  readonly nowMs?: number;
  readonly deadlineMs?: number;
  readonly sensorTimeoutMs?: number;
  readonly orbitalTimeoutMs?: number;
  readonly readCache?: typeof readCachedJson;
  readonly setCache?: typeof setCachedJson;
  readonly loadNotams?: typeof loadNotamClosures;
  readonly computeOrbitalPasses?: typeof computePointPasses;
  readonly fetchFn?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly adapters?: Partial<Record<SensorModality, (ctx: SensorAdapterContext) => Promise<SensorObservation>>>;
}

function clampToWindow(tsMs: number, st: ResolvedSpacetime): number {
  return Math.max(st.windowStartMs, Math.min(st.windowEndMs, tsMs));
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

async function withSensorTimeout(
  modality: SensorModality,
  task: () => Promise<SensorObservation>,
  timeoutMs: number,
): Promise<SensorObservation> {
  const sourceKey = defaultSourceKeyForModality(modality);
  const clampedTimeoutMs = Math.max(100, Math.floor(timeoutMs));
  let timer: ReturnType<typeof setTimeout> | undefined;

  const taskPromise = Promise.resolve().then(task);
  // Prevent delayed rejections after a timeout race from bubbling as unhandled rejections.
  taskPromise.catch(() => undefined);

  const timeoutPromise = new Promise<SensorObservation>((resolve) => {
    timer = setTimeout(() => {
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

async function queryThermalAdapter(
  ctx: SensorAdapterContext,
  readCache: typeof readCachedJson,
): Promise<SensorObservation> {
  const { spacetime, nowMs } = ctx;
  const [firesRead, metaRead, thermalRead] = await Promise.all([
    readCache(WILDFIRE_CANONICAL_KEY, true),
    readCache(WILDFIRE_META_KEY, true),
    readCache(THERMAL_ESCALATION_KEY, true),
  ]);

  const firesData = firesRead.status === 'hit' ? (firesRead.value as Partial<ListFireDetectionsResponse> | null) : null;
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
        observedAtMs: clampToWindow(clEnd, spacetime),
        zScore: Number.isFinite(cl.zScore) ? cl.zScore : 0,
      });
    }
  }
  matchedClusters.sort((a, b) => a.distanceKm - b.distanceKm || b.observedAtMs - a.observedAtMs);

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
    };
  }

  if (isOutsideFutureWindow(spacetime, nowMs)) {
    return {
      modality: 'thermal',
      state: 'blind',
      summary: 'Claimed window lies in the future and has not been observed by thermal sensors.',
      sourceKey: WILDFIRE_CANONICAL_KEY,
      evidenceIds: [],
      reasonCode: 'future_window_not_yet_observed',
    };
  }

  const fetchedAt =
    (typeof firesData?.fetchedAt === 'number' && Number.isFinite(firesData.fetchedAt) && firesData.fetchedAt > 0
      ? firesData.fetchedAt
      : 0) || extractSeedMetaFetchedAt(metaRead.status === 'hit' ? metaRead.value : null);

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

  if (spacetime.windowEndMs < fetchedAt - FIRMS_RETENTION_MS) {
    return {
      modality: 'thermal',
      state: 'blind',
      summary: 'Claimed window predates FIRMS 48-hour retention.',
      sourceKey: WILDFIRE_CANONICAL_KEY,
      evidenceIds: [],
      reasonCode: 'thermal_outside_retention_window',
    };
  }

  return {
    modality: 'thermal',
    state: 'quiet',
    summary: `No NASA FIRMS hotspot or thermal escalation detected within ${spacetime.radiusKm} km during claimed window.`,
    observedAtMs: clampToWindow(fetchedAt, spacetime),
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
    timeoutMs: number;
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
    const catalogRead = await deps.readCache(ORBITAL_CATALOG_KEY, true);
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
      signal: AbortSignal.timeout(Math.max(500, deps.timeoutMs - 200)),
    });

    if (!passesResp.stale && passesResp.archiveStatus === 'complete') {
      await deps.setCache(cacheKey, passesResp, ORBITAL_CACHE_TTL_SECONDS).catch(() => false);
    }
  }

  if (passesResp.stale || passesResp.archiveStatus === 'unavailable') {
    return {
      modality: 'orbital',
      state: 'unavailable',
      summary: `Orbital catalog or STAC imagery archives were ${passesResp.stale ? 'stale' : passesResp.archiveStatus}.`,
      sourceKey: cacheKey,
      evidenceIds: [],
      reasonCode: 'orbital_archive_unavailable',
    };
  }

  const overlappingAcqs = (passesResp.acquisitions ?? []).filter(
    (acq) => acq.endMs >= spacetime.windowStartMs && acq.startMs <= spacetime.windowEndMs,
  );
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

  const clearAcqs = overlappingAcqs.filter(
    (acq) =>
      acq.profileId === 'sentinel-1' ||
      acq.cloudCoverPct === undefined ||
      acq.cloudCoverPct < OPTICAL_CLOUD_OBSCURED_PCT,
  );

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
      observedAtMs: clampToWindow(firstAcq.startMs, spacetime),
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
    observedAtMs: clampToWindow(firstClear.startMs, spacetime),
    ...(firstClear.cloudCoverPct !== undefined ? { cloudCoverPct: firstClear.cloudCoverPct } : {}),
    sourceKey: cacheKey,
    evidenceIds,
    reasonCode: 'orbital_imagery_uninspected',
  };
}

async function queryAviationAdapter(
  ctx: SensorAdapterContext,
  readCache: typeof readCachedJson,
  loadNotams: typeof loadNotamClosures,
): Promise<SensorObservation> {
  const { spacetime, nowMs } = ctx;
  const searchRadiusKm = Math.max(spacetime.radiusKm, 75);
  const nearbyAirports = MONITORED_AIRPORTS.map((airport) => ({
    airport,
    distanceKm: haversineKm(spacetime.lat, spacetime.lon, airport.lat, airport.lon),
  }))
    .filter((entry) => entry.distanceKm <= searchRadiusKm)
    .sort((a, b) => a.distanceKm - b.distanceKm);

  if (nearbyAirports.length === 0) {
    return {
      modality: 'aviation',
      state: 'blind',
      summary: `No monitored airport within ${Math.round(searchRadiusKm)} km of target coordinates.`,
      sourceKey: AVIATION_NOTAM_KEY,
      evidenceIds: [],
      reasonCode: 'aviation_no_monitored_airport_nearby',
    };
  }

  if (isOutsideFutureWindow(spacetime, nowMs) || spacetime.windowEndMs < nowMs - AVIATION_CURRENT_WINDOW_MS) {
    return {
      modality: 'aviation',
      state: 'blind',
      summary: 'Aviation NOTAM and delay feeds track current operations and do not archive outside a 24-hour window.',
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
  const intlCovered = new Set(
    intlValid && Array.isArray(intlData?.coverage)
      ? intlData.coverage
          .filter(isValidIntlCoverage)
          .filter((hub) => hub.status === 'normal' || hub.status === 'disruption')
          .map((hub) => hub.iata)
      : [],
  );

  const notamData = notamResult.data;
  const closedIcaos = new Set(notamData?.closedIcaos ?? []);
  const restrictedIcaos = new Set(notamData?.restrictedIcaos ?? []);
  const notamCovered = new Set(notamData?.coveredIcaos ?? []);

  const allAlerts = [...faaAlerts, ...intlAlerts];
  const disruptionEvidence: string[] = [];
  const disruptionDetails: string[] = [];
  let closestDisruptionKm = Number.POSITIVE_INFINITY;
  let coveredNormalEntry: { iata: string; distanceKm: number } | null = null;

  for (const { airport, distanceKm } of nearbyAirports) {
    const isClosed = closedIcaos.has(airport.icao);
    const isRestricted = restrictedIcaos.has(airport.icao);
    const matchingAlert = allAlerts.find(
      (a) =>
        a.iata === airport.iata &&
        (a.severity === 'FLIGHT_DELAY_SEVERITY_SEVERE' || a.severity === 'FLIGHT_DELAY_SEVERITY_MAJOR'),
    );

    if (isClosed || isRestricted || matchingAlert) {
      closestDisruptionKm = Math.min(closestDisruptionKm, distanceKm);
      if (isClosed || isRestricted) {
        disruptionEvidence.push(`notam:${airport.icao}`);
        disruptionDetails.push(`${airport.icao} ${isClosed ? 'NOTAM closure' : 'NOTAM restriction'}`);
      } else if (matchingAlert) {
        disruptionEvidence.push(`airport:${airport.iata}`);
        disruptionDetails.push(`${airport.iata} ${matchingAlert.severity.replace('FLIGHT_DELAY_SEVERITY_', '').toLowerCase()} delay`);
      }
      continue;
    }

    const coveredByFaa = FAA_AIRPORT_SET.has(airport.iata) && faaValid;
    const coveredByIntl = INTL_AIRPORT_SET.has(airport.iata) && intlCovered.has(airport.iata);
    const coveredByNotam = notamCovered.has(airport.icao);
    if (!coveredNormalEntry && (coveredByFaa || coveredByIntl || coveredByNotam)) {
      coveredNormalEntry = { iata: airport.iata, distanceKm };
    }
  }

  if (disruptionEvidence.length > 0) {
    return {
      modality: 'aviation',
      state: 'corroborated',
      summary: `Aviation disruption observed near target: ${disruptionDetails.slice(0, 3).join('; ')}.`,
      observedAtMs: clampToWindow(nowMs, spacetime),
      distanceKm: roundKm(closestDisruptionKm),
      sourceKey: AVIATION_NOTAM_KEY,
      evidenceIds: disruptionEvidence.slice(0, 5),
      reasonCode: 'aviation_notam_or_disruption_matched',
    };
  }

  if (coveredNormalEntry) {
    return {
      modality: 'aviation',
      state: 'quiet',
      summary: `Monitored airport ${coveredNormalEntry.iata} (${roundKm(coveredNormalEntry.distanceKm)} km) reported normal ops with no NOTAM closure.`,
      observedAtMs: clampToWindow(nowMs, spacetime),
      distanceKm: roundKm(coveredNormalEntry.distanceKm),
      sourceKey: AVIATION_NOTAM_KEY,
      evidenceIds: [`airport:${coveredNormalEntry.iata}`],
      reasonCode: 'aviation_normal_ops_observed',
    };
  }

  if (notamResult.unavailable || (!faaValid && !intlValid)) {
    return {
      modality: 'aviation',
      state: 'unavailable',
      summary: 'Aviation NOTAM or airport delay caches are unavailable.',
      sourceKey: AVIATION_NOTAM_KEY,
      evidenceIds: [],
      reasonCode: 'aviation_feeds_unavailable',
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

  if (!ukmto.stale && spacetime.windowEndMs >= ukmto.fetchedAt - DAY_MS) {
    return {
      modality: 'maritime',
      state: 'quiet',
      summary: `UKMTO snapshot active inside AOR with no matching incident within ${Math.round(searchRadiusKm)} km.`,
      observedAtMs: clampToWindow(ukmto.fetchedAt, spacetime),
      sourceKey: MARITIME_UKMTO_KEY,
      evidenceIds: [],
      reasonCode: 'maritime_no_ukmto_incident_in_window',
    };
  }

  return {
    modality: 'maritime',
    state: 'blind',
    summary: ukmto.stale
      ? 'UKMTO snapshot exceeded freshness threshold.'
      : 'Claimed window predates current UKMTO 24-hour snapshot.',
    sourceKey: MARITIME_UKMTO_KEY,
    evidenceIds: [],
    reasonCode: 'maritime_snapshot_stale_or_outside_window',
  };
}

async function queryOutageAdapter(
  ctx: SensorAdapterContext,
  readCache: typeof readCachedJson,
): Promise<SensorObservation> {
  const { spacetime, resolution, nowMs } = ctx;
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

  const searchRadiusKm = Math.max(spacetime.radiusKm, 200);
  const targetCountryCode = resolution.countryCode?.toUpperCase() ?? null;
  const targetCountryName = resolution.countryName?.toLowerCase() ?? null;

  const matches: Array<{ id: string; title: string; observedAtMs: number; distanceKm: number | null }> = [];
  for (const outage of outageData.outages) {
    if (!outage || typeof outage.detectedAt !== 'number' || !Number.isFinite(outage.detectedAt)) continue;
    const outEnd =
      typeof outage.endedAt === 'number' && Number.isFinite(outage.endedAt) && outage.endedAt > 0
        ? outage.endedAt
        : nowMs;
    if (outEnd < spacetime.windowStartMs || outage.detectedAt > spacetime.windowEndMs) continue;

    let spatialDist: number | null = null;
    if (
      outage.location &&
      Number.isFinite(outage.location.latitude) &&
      Number.isFinite(outage.location.longitude) &&
      (outage.location.latitude !== 0 || outage.location.longitude !== 0)
    ) {
      const d = haversineKm(spacetime.lat, spacetime.lon, outage.location.latitude, outage.location.longitude);
      if (d <= searchRadiusKm) spatialDist = d;
    }

    const outCountry = (outage.country ?? '').trim();
    const countryMatched =
      (targetCountryCode !== null && outCountry.toUpperCase() === targetCountryCode) ||
      (targetCountryName !== null && outCountry.toLowerCase().includes(targetCountryName));

    if (spatialDist !== null || countryMatched) {
      matches.push({
        id: outage.id || outage.title || 'outage',
        title: outage.title || outCountry || 'Internet outage',
        observedAtMs: clampToWindow(outage.detectedAt, spacetime),
        distanceKm: spatialDist,
      });
    }
  }

  if (matches.length > 0) {
    const first = matches[0]!;
    return {
      modality: 'outage',
      state: 'corroborated',
      summary: `Internet outage matched: ${first.title} (${matches.length} outage event(s)).`,
      observedAtMs: first.observedAtMs,
      ...(first.distanceKm !== null ? { distanceKm: roundKm(first.distanceKm) } : {}),
      sourceKey: OUTAGE_SEED_KEY,
      evidenceIds: matches.slice(0, 5).map((m) => `outage:${m.id}`),
      reasonCode: 'outage_anomaly_matched',
    };
  }

  if (isOutsideFutureWindow(spacetime, nowMs)) {
    return {
      modality: 'outage',
      state: 'blind',
      summary: 'Claimed window lies in the future and has not been observed by outage monitors.',
      sourceKey: OUTAGE_SEED_KEY,
      evidenceIds: [],
      reasonCode: 'future_window_not_yet_observed',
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

  if (spacetime.windowEndMs < fetchedAt - OUTAGE_RETENTION_MS) {
    return {
      modality: 'outage',
      state: 'blind',
      summary: 'Claimed window predates outage feed retention.',
      sourceKey: OUTAGE_SEED_KEY,
      evidenceIds: [],
      reasonCode: 'outage_outside_retention_window',
    };
  }

  return {
    modality: 'outage',
    state: 'quiet',
    summary: 'Cloudflare Radar / infrastructure outage feed is current with no matching outage in window.',
    observedAtMs: clampToWindow(fetchedAt, spacetime),
    sourceKey: OUTAGE_SEED_KEY,
    evidenceIds: [],
    reasonCode: 'outage_no_anomaly_in_window',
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
  if (fetchedAt > 0 && nowMs - fetchedAt <= FEED_STALE_MS && spacetime.windowEndMs >= fetchedAt - SEISMIC_RETENTION_MS) {
    return {
      modality: 'seismic',
      state: 'quiet',
      summary: `Seismic catalog current with no M2.5+ event within ${Math.round(searchRadiusKm)} km during window.`,
      observedAtMs: clampToWindow(fetchedAt, spacetime),
      sourceKey: SEISMIC_SEED_KEY,
      evidenceIds: [],
      reasonCode: 'seismic_no_event_in_window',
    };
  }

  return {
    modality: 'seismic',
    state: 'blind',
    summary: 'Seismic catalog freshness or 7-day retention window could not verify claimed window.',
    sourceKey: SEISMIC_SEED_KEY,
    evidenceIds: [],
    reasonCode: 'seismic_outside_retention_window',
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
  const defaultSensorTimeoutMs = deps.sensorTimeoutMs ?? DEFAULT_SENSOR_TIMEOUT_MS;
  const defaultOrbitalTimeoutMs = deps.orbitalTimeoutMs ?? ORBITAL_SENSOR_TIMEOUT_MS;
  const deadlineMs = deps.deadlineMs ?? nowMs + Math.max(defaultSensorTimeoutMs, defaultOrbitalTimeoutMs);

  const readCache = deps.readCache ?? readCachedJson;
  const setCache = deps.setCache ?? setCachedJson;
  const loadNotams = deps.loadNotams ?? loadNotamClosures;
  const computeOrbitalPassesFn = deps.computeOrbitalPasses ?? computePointPasses;
  const fetchFn = deps.fetchFn ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));

  const modalities = selectModalitiesForClaim(resolution.claimCategory, spacetime, resolution);
  const ctx: SensorAdapterContext = { spacetime, resolution, nowMs, deadlineMs };

  const runAdapter = (modality: SensorModality): Promise<SensorObservation> => {
    const remainingBudget = Math.max(250, deadlineMs - Date.now());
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
          () =>
            queryOrbitalAdapter(ctx, {
              readCache,
              setCache,
              computeOrbitalPasses: computeOrbitalPassesFn,
              fetchFn,
              timeoutMs,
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

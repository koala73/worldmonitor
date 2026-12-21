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
import { readCachedEnvelopeJson, readCachedJson, setCachedJson } from '../../../_shared/redis';
import { unwrapEnvelope } from '../../../_shared/seed-envelope';
import { getUsageScope } from '../../../_shared/usage';
import { isValidAirportDelayAlert, isValidIntlCoverage, loadNotamClosures } from '../../aviation/v1/_shared';
import {
  computePointPasses,
  createArchiveFetch,
  POINT_PASS_PAST_DAYS,
  pointPassesCacheKey,
  roundToCell,
} from '../../orbital/v1/get-point-passes';
import { EARTH_RADIUS_KM, haversineKm, type SpacetimeResolution } from './_claim-spacetime';
import { classifyUkmtoWaterSurface, isWithinUkmtoRegionalBox } from './_ukmto-water-mask';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const FEED_STALE_MS = 6 * HOUR_MS;
const OUTAGE_STALE_MS = 60 * 60_000;
const SEISMIC_STALE_MS = 60 * 60_000;
const AVIATION_NOTAM_STALE_MS = 240 * 60_000;
const AVIATION_FAA_STALE_MS = 90 * 60_000;
const AVIATION_INTL_STALE_MS = 120 * 60_000;
const FIRMS_RETENTION_MS = 24 * HOUR_MS;
const OUTAGE_RETENTION_MS = 7 * DAY_MS;
const SEISMIC_RETENTION_MS = 7 * DAY_MS;
const CORE_EVENT_LOOKBACK_MS = 6 * HOUR_MS;
const CORE_EVENT_LOOKAHEAD_MS = 2 * HOUR_MS;
const AVIATION_LIVE_LOOKBACK_TOLERANCE_MS = 2 * HOUR_MS;
const LIVE_OBSERVATION_LAG_MS = 1 * HOUR_MS;
const OUTAGE_FEED_LIMIT = 50;
const FUTURE_WINDOW_TOLERANCE_MS = 60_000;
const SEISMIC_MAGNITUDE_TOLERANCE = 1.0;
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
const WILDFIRE_BOOTSTRAP_KEY = 'wildfire:fires-bootstrap:v1';
const WILDFIRE_META_KEY = 'seed-meta:wildfire:fires';
const WILDFIRE_BOOTSTRAP_META_KEY = 'seed-meta:wildfire:fires-bootstrap';
const THERMAL_ESCALATION_KEY = 'thermal:escalation:v1';
const THERMAL_ESCALATION_META_KEY = 'seed-meta:thermal:escalation';
const ORBITAL_POINT_SOURCE_KEY = 'orbital:point-passes:v1';
const AVIATION_FAA_KEY = 'aviation:delays:faa:v1';
const AVIATION_FAA_META_KEY = 'seed-meta:aviation:faa';
const AVIATION_INTL_KEY = 'aviation:delays:intl:v3';
const AVIATION_INTL_META_KEY = 'seed-meta:aviation:intl';
const AVIATION_NOTAM_KEY = 'aviation:notam:closures:v2';
const AVIATION_NOTAM_META_KEY = 'seed-meta:aviation:notam';
const MARITIME_UKMTO_KEY = 'maritime:ukmto-incidents:v1';
const MARITIME_NAVWARN_KEY = 'maritime:navwarnings:v3';
const OUTAGE_SEED_KEY = 'infra:outages:v1';
const OUTAGE_META_KEY = 'seed-meta:infra:outages';
const SEISMIC_SEED_KEY = 'seismology:earthquakes:v1';
const SEISMIC_META_KEY = 'seed-meta:seismology:earthquakes';

const CANADA_WILDFIRE_ERROR_CODES = new Set([
  'BC_WILDFIRE_SOURCE_FAILED',
  'CWFIS_SOURCE_FAILED',
  'CWFIS_PRESCRIBED_FAILED',
  'CANADA_WILDFIRE_SOURCES_FAILED',
]);
const NAVWARN_ROUTINE_OR_EXERCISE_RE =
  /\b(?:(?:naval|military|live[- ]?fire|gunnery|missile|weapons?|artillery|torpedo|mine[- ]?sweeping|amphibious|air[- ]?defen[cs]e)?\s*(?:exercises?|drills?|training|firing\s+practice|firing\s+area|firing\s+range|firing\s+operations?|weapons?\s+testing)|scheduled\s+(?:naval|military|live[- ]?fire|gunnery|missile|weapons?)|hydrographic(?:\s+survey)?|survey\s+operations?|dredging(?:\s+operations?)?|cable[- ]?(?:laying|repair|survey)|pipeline\s+operations?|buoy\s+light|light\s+unlit|maintenance\s+notice)\b/i;

const NAVWARN_INCIDENT_RE =
  /\b(?:attack|attacked|attacking|attacks|struck|hit\s+by\s+(?:a\s+)?(?:missile|drone|uav|usv|projectile|torpedo|mine)|(?:missile|drone|uav|usv|torpedo|rocket|small[- ]?arms|rpg)\s+(?:attack|strike|impact|hit|incident|splash)|(?:naval|sea|drifting|floating)\s+mines?\s+(?:sighted|reported|detected|hazard|danger)|mine\s+danger|mined\s+waters?|hostile\s+(?:act|fire|action|vessels?|activity)|piracy|pirate\s+attack|hijack(?:ed|ing)?|(?:vessel|ship|tanker)\s+(?:seized|boarded|attacked|struck|hit|targeted|fired\s+upon)|(?:unauthorized|illegal)\s+boarding|seizure|explosion\s+(?:reported|near|on|aboard)|suspicious\s+approach|armed\s+robbery|fired\s+upon)\b/i;

const NGA_COORD_RE = /\b(\d{1,2})-(\d{2}(?:\.\d+)?)\s*([NS])\s+(\d{1,3})-(\d{2}(?:\.\d+)?)\s*([EW])\b/i;

const CLOSURE_OR_STOP_ALERT_RE =
  /\b(closure|closed|ground\s+stop|runway\s+closed|airspace\s+closed|suspended|halted|shutdown)\b/i;

function isClosureOrGroundStopAlert(alert: AirportDelayAlert): boolean {
  const dt = String(alert.delayType ?? '');
  if (
    dt === 'FLIGHT_DELAY_TYPE_CLOSURE' ||
    dt === 'FLIGHT_DELAY_TYPE_GROUND_STOP' ||
    dt === 'DELAY_TYPE_CLOSURE' ||
    dt === 'DELAY_TYPE_GROUND_STOP'
  ) {
    return true;
  }
  const isMajorOrSevere =
    alert.severity === 'FLIGHT_DELAY_SEVERITY_SEVERE' ||
    alert.severity === 'FLIGHT_DELAY_SEVERITY_MAJOR';
  return isMajorOrSevere && CLOSURE_OR_STOP_ALERT_RE.test(alert.reason ?? '');
}

export interface SensorAdapterContext {
  readonly spacetime: ResolvedSpacetime;
  readonly resolution: SpacetimeResolution;
  readonly nowMs: number;
  readonly anchorMs: number;
  readonly hasExplicitClaimedAt: boolean;
  readonly deadlineMs: number;
}

export interface PhysicalSensorsDeps {
  readonly nowMs?: number;
  readonly anchorMs?: number;
  readonly hasExplicitClaimedAt?: boolean;
  readonly deadlineMs?: number;
  readonly sensorTimeoutMs?: number;
  readonly orbitalTimeoutMs?: number;
  readonly waitUntil?: (p: Promise<unknown>) => void;
  readonly readCache?: typeof readCachedJson;
  readonly readSeismicCache?: typeof readCachedEnvelopeJson;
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

function extractTimestampMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  return 0;
}

function extractSeedMetaFetchedAt(value: unknown): number {
  if (!value || typeof value !== 'object') return 0;
  return extractTimestampMs((value as { fetchedAt?: unknown }).fetchedAt);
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
  hasExplicitClaimedAt = true,
  maxLiveLagMs = LIVE_OBSERVATION_LAG_MS,
):
  | { readonly ok: true; readonly observedAtMs: number; readonly windowDescription: string }
  | { readonly ok: false; readonly observation: SensorObservation } {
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

  const coreStart = Math.max(spacetime.windowStartMs, anchorMs - CORE_EVENT_LOOKBACK_MS);
  const coreEnd = Math.min(spacetime.windowEndMs, anchorMs + CORE_EVENT_LOOKAHEAD_MS);

  if (
    coreStart < coverageStart ||
    (hasExplicitClaimedAt && spacetime.windowStartMs < coverageStart) ||
    (hasExplicitClaimedAt && fetchedAt < anchorMs) ||
    (coreEnd <= nowMs && fetchedAt < coreEnd) ||
    (coreEnd > nowMs && fetchedAt < nowMs - maxLiveLagMs)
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

  const fullPastWindowCovered =
    spacetime.windowStartMs >= coverageStart &&
    spacetime.windowEndMs <= nowMs &&
    fetchedAt >= spacetime.windowEndMs;
  const liveWindowCovered =
    spacetime.windowStartMs >= coverageStart &&
    spacetime.windowEndMs > nowMs &&
    fetchedAt >= nowMs - maxLiveLagMs;

  return {
    ok: true,
    observedAtMs:
      fullPastWindowCovered || liveWindowCovered
        ? Math.min(fetchedAt, spacetime.windowEndMs)
        : Math.min(fetchedAt, coreEnd),
    windowDescription: fullPastWindowCovered
      ? 'during claimed window'
      : liveWindowCovered
        ? 'through the latest feed snapshot in the live window'
        : coreEnd > fetchedAt
          ? 'through the latest feed snapshot in the checked live core window (-6h through latest snapshot)'
          : 'during checked core event window (-6h/+2h around claim time)',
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

type ExtendedFireDetection = NonNullable<ListFireDetectionsResponse['fireDetections']>[number] & {
  readonly fireWasPrescribed?: unknown;
};

interface MatchedFire {
  readonly id: string;
  readonly distanceKm: number;
  readonly observedAtMs: number;
  readonly frp: number;
}

function isReliableThermalDetection(det: ExtendedFireDetection | null | undefined): boolean {
  if (!det || !det.location) return false;
  if (det.kind === 'prescribed' || det.emergency === false) return false;
  if (det.fireWasPrescribed === 1 || det.fireWasPrescribed === true) return false;
  if (det.confidence === 'FIRE_CONFIDENCE_LOW') return false;
  if (det.possibleExplosion === true) return true;
  const frp = typeof det.frp === 'number' && Number.isFinite(det.frp) ? det.frp : 0;
  if ((det.source ?? '').toLowerCase() === 'cwfis') return true;
  if (det.confidence === 'FIRE_CONFIDENCE_HIGH') return frp >= 10;
  return frp >= 30;
}

function isReliableThermalCluster(cl: ThermalEscalationCluster | null | undefined): boolean {
  if (!cl || !cl.centroid) return false;
  if (!/ELEVATED|SPIKE|PERSISTENT/i.test(String(cl.status ?? ''))) return false;
  const confidence = String(cl.confidence ?? '').toUpperCase();
  if (confidence !== 'THERMAL_CONFIDENCE_MEDIUM' && confidence !== 'THERMAL_CONFIDENCE_HIGH') {
    return false;
  }
  const maxFrp = typeof cl.maxFrp === 'number' && Number.isFinite(cl.maxFrp) ? cl.maxFrp : 0;
  return maxFrp >= 30;
}

function hasValidGeoCoord(lat: unknown, lon: unknown): boolean {
  return (
    typeof lat === 'number' &&
    typeof lon === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= -90 &&
    lat <= 90 &&
    lon >= -180 &&
    lon <= 180
  );
}

function extractNavwarnCoords(text: string): { readonly lat: number; readonly lon: number } | null {
  const m = NGA_COORD_RE.exec(text);
  if (!m) return null;
  const latDeg = Number.parseInt(m[1]!, 10);
  const latMin = Number.parseFloat(m[2]!);
  const lonDeg = Number.parseInt(m[4]!, 10);
  const lonMin = Number.parseFloat(m[5]!);
  if (!Number.isFinite(latDeg) || !Number.isFinite(latMin) || latMin >= 60) return null;
  if (!Number.isFinite(lonDeg) || !Number.isFinite(lonMin) || lonMin >= 60) return null;
  const lat = (latDeg + latMin / 60) * (m[3]!.toUpperCase() === 'S' ? -1 : 1);
  const lon = (lonDeg + lonMin / 60) * (m[6]!.toUpperCase() === 'W' ? -1 : 1);
  return hasValidGeoCoord(lat, lon) ? { lat, lon } : null;
}

function matchThermalDetections(
  detections: readonly ExtendedFireDetection[],
  spacetime: ResolvedSpacetime,
): MatchedFire[] {
  const matched: MatchedFire[] = [];
  for (const det of detections) {
    if (!isReliableThermalDetection(det)) continue;
    const loc = det.location;
    if (!loc) continue;
    const { latitude, longitude } = loc;
    if (!hasValidGeoCoord(latitude, longitude)) continue;
    if (typeof det.detectedAt !== 'number' || !Number.isFinite(det.detectedAt)) continue;
    if (det.detectedAt < spacetime.windowStartMs || det.detectedAt > spacetime.windowEndMs) continue;
    const distanceKm = haversineKm(spacetime.lat, spacetime.lon, latitude, longitude);
    if (distanceKm <= spacetime.radiusKm) {
      matched.push({
        id: det.id || `${latitude.toFixed(3)},${longitude.toFixed(3)}`,
        distanceKm,
        observedAtMs: det.detectedAt,
        frp: Number.isFinite(det.frp) ? det.frp : 0,
      });
    }
  }
  matched.sort((a, b) => a.distanceKm - b.distanceKm || b.observedAtMs - a.observedAtMs);
  return matched;
}

function isThermalTruncationSafe(firesData: FiresSnapshot): boolean {
  const detections = Array.isArray(firesData.fireDetections) ? firesData.fireDetections : [];
  const totalCount = firesData.pagination?.totalCount;
  return typeof totalCount !== 'number' || !Number.isFinite(totalCount) || totalCount <= detections.length;
}

async function queryThermalAdapter(
  ctx: SensorAdapterContext,
  readCache: typeof readCachedJson,
): Promise<SensorObservation> {
  const { spacetime, resolution, nowMs, anchorMs, hasExplicitClaimedAt } = ctx;
  const [bootstrapRead, bootstrapMetaRead, canonicalMetaRead, thermalRead, thermalMetaRead] = await Promise.all([
    readCache(WILDFIRE_BOOTSTRAP_KEY, true),
    readCache(WILDFIRE_BOOTSTRAP_META_KEY, true),
    readCache(WILDFIRE_META_KEY, true),
    readCache(THERMAL_ESCALATION_KEY, true),
    readCache(THERMAL_ESCALATION_META_KEY, true),
  ]);

  let firesRead = bootstrapRead;
  let metaRead = bootstrapMetaRead;
  let activeWildfireKey = WILDFIRE_BOOTSTRAP_KEY;
  let firesData = firesRead.status === 'hit' ? (firesRead.value as FiresSnapshot | null) : null;
  let detections = Array.isArray(firesData?.fireDetections) ? (firesData.fireDetections as ExtendedFireDetection[]) : [];
  let matchedFires = matchThermalDetections(detections, spacetime);

  const bootstrapFetchedAt =
    extractTimestampMs(firesData?.fetchedAt) ||
    extractSeedMetaFetchedAt(bootstrapMetaRead.status === 'hit' ? bootstrapMetaRead.value : null);
  const bootstrapStale = bootstrapFetchedAt <= 0 || nowMs - bootstrapFetchedAt > FEED_STALE_MS;
  const bootstrapTotalCount = firesData?.pagination?.totalCount;
  const bootstrapTruncated =
    typeof bootstrapTotalCount === 'number' &&
    Number.isFinite(bootstrapTotalCount) &&
    bootstrapTotalCount > detections.length;
  const needsCanonicalFallback =
    !firesData ||
    !Array.isArray(firesData.fireDetections) ||
    bootstrapStale ||
    (matchedFires.length === 0 && bootstrapTruncated);

  if (needsCanonicalFallback) {
    const canonicalRead = await readCache(WILDFIRE_CANONICAL_KEY, true);
    if (canonicalRead.status === 'hit' || canonicalRead.status === 'error' || !firesData) {
      firesRead = canonicalRead;
      metaRead = canonicalMetaRead;
      activeWildfireKey = WILDFIRE_CANONICAL_KEY;
      firesData = firesRead.status === 'hit' ? (firesRead.value as FiresSnapshot | null) : null;
      detections = Array.isArray(firesData?.fireDetections)
        ? (firesData.fireDetections as ExtendedFireDetection[])
        : [];
      matchedFires = matchThermalDetections(detections, spacetime);
    }
  }

  const thermalData =
    thermalRead.status === 'hit'
      ? (thermalRead.value as (Partial<ListThermalEscalationsResponse> & { fetchedAt?: unknown }) | null)
      : null;

  if (!firesData && !thermalData) {
    return {
      modality: 'thermal',
      state: 'unavailable',
      summary: 'NASA FIRMS wildfire and thermal escalation caches are unavailable.',
      sourceKey: activeWildfireKey,
      evidenceIds: [],
      reasonCode: 'thermal_cache_unavailable',
    };
  }

  const thermalFetchedAt =
    extractTimestampMs(thermalData?.fetchedAt) ||
    extractSeedMetaFetchedAt(thermalMetaRead.status === 'hit' ? thermalMetaRead.value : null);
  const thermalFresh = thermalFetchedAt > 0 && nowMs - thermalFetchedAt <= FEED_STALE_MS;
  const escalationUsable = Boolean(
    thermalRead.status === 'hit' &&
      thermalData &&
      Array.isArray(thermalData.clusters) &&
      thermalData.dataAvailable !== false &&
      thermalFresh,
  );

  const clusterRadiusKm = Math.max(spacetime.radiusKm, 50);
  const clusters: readonly ThermalEscalationCluster[] = escalationUsable
    ? (thermalData!.clusters as readonly ThermalEscalationCluster[])
    : [];
  const matchedClusters: Array<{ id: string; distanceKm: number; observedAtMs: number; zScore: number }> = [];
  for (const cl of clusters) {
    if (!isReliableThermalCluster(cl)) continue;
    const { latitude, longitude } = cl.centroid!;
    if (!hasValidGeoCoord(latitude, longitude)) continue;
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

  const metaValue =
    metaRead.status === 'hit'
      ? (metaRead.value as { fetchedAt?: unknown; sourceState?: unknown; errorCode?: unknown } | null)
      : null;
  const canonicalMetaValue =
    canonicalMetaRead.status === 'hit'
      ? (canonicalMetaRead.value as { fetchedAt?: unknown; sourceState?: unknown; errorCode?: unknown } | null)
      : null;
  const isCanadaTarget = resolution.countryCode === 'CA';
  const healthMetaCandidates =
    activeWildfireKey === WILDFIRE_CANONICAL_KEY ? [canonicalMetaValue] : [metaValue, canonicalMetaValue];
  const nonCanadaDegraded = healthMetaCandidates.some((candidate) => {
    const sourceState = typeof candidate?.sourceState === 'string' ? candidate.sourceState : undefined;
    if (sourceState === undefined || sourceState === 'ok') return false;
    const errorCode = typeof candidate?.errorCode === 'string' ? candidate.errorCode : undefined;
    const canadaOnly = errorCode !== undefined && CANADA_WILDFIRE_ERROR_CODES.has(errorCode);
    return !canadaOnly || isCanadaTarget;
  });

  const partialFirms =
    firesData?._firmsPartial === true ||
    (firesData?._firmsState !== undefined && firesData._firmsState !== 'ok') ||
    (typeof firesData?._firmsFailedCalls === 'number' && firesData._firmsFailedCalls > 0) ||
    nonCanadaDegraded;
  const firesFetchedAt =
    extractTimestampMs(firesData?.fetchedAt) || extractSeedMetaFetchedAt(metaValue);
  const firesFresh = Boolean(
    firesData &&
      Array.isArray(firesData.fireDetections) &&
      firesFetchedAt > 0 &&
      nowMs - firesFetchedAt <= FEED_STALE_MS,
  );
  const freshMatchedFires = firesFresh ? matchedFires : [];
  const firmsCompleteAndFresh = Boolean(
    firesData && firesFresh && !partialFirms && isThermalTruncationSafe(firesData),
  );
  const effectiveClusters = firmsCompleteAndFresh ? [] : matchedClusters;
  const thermalSourceDegraded =
    partialFirms || firesRead.status === 'error' || !firesFresh || !escalationUsable;

  if (isOutsideFutureWindow(spacetime, nowMs) || anchorMs > nowMs + FUTURE_WINDOW_TOLERANCE_MS) {
    return {
      modality: 'thermal',
      state: 'blind',
      summary: 'Claimed window lies in the future and has not been observed by thermal sensors.',
      sourceKey: activeWildfireKey,
      evidenceIds: [],
      reasonCode: 'future_window_not_yet_observed',
    };
  }

  if (freshMatchedFires.length > 0 || effectiveClusters.length > 0) {
    const evidenceIds = [
      ...freshMatchedFires.slice(0, 3).map((m) => `firms:${m.id}`),
      ...effectiveClusters.slice(0, 2).map((c) => `thermal:${c.id}`),
    ];
    const nearest = freshMatchedFires[0] ?? effectiveClusters[0]!;
    return {
      modality: 'thermal',
      state: 'corroborated',
      summary: `Thermal anomaly matched (${freshMatchedFires.length} FIRMS detections, ${effectiveClusters.length} escalation clusters within ${Math.round(clusterRadiusKm)} km).`,
      observedAtMs: nearest.observedAtMs,
      distanceKm: roundKm(nearest.distanceKm),
      sourceKey: freshMatchedFires.length > 0 ? activeWildfireKey : THERMAL_ESCALATION_KEY,
      evidenceIds,
      reasonCode: 'thermal_anomaly_matched',
      ...(thermalSourceDegraded ? { sourceDegraded: true } : {}),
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
      sourceKey: activeWildfireKey,
      evidenceIds: [],
      reasonCode: firesRead.status === 'error' ? 'thermal_cache_unavailable' : 'thermal_firms_feed_missing',
    };
  }

  const fetchedAt = firesFetchedAt;

  if (fetchedAt <= 0 || nowMs - fetchedAt > FEED_STALE_MS) {
    return {
      modality: 'thermal',
      state: 'unavailable',
      summary: 'NASA FIRMS thermal feed freshness timestamp is missing or stale.',
      sourceKey: activeWildfireKey,
      evidenceIds: [],
      reasonCode: 'thermal_feed_stale',
    };
  }

  if (partialFirms) {
    return {
      modality: 'thermal',
      state: 'unavailable',
      summary: 'NASA FIRMS snapshot reported partial or degraded region coverage.',
      sourceKey: activeWildfireKey,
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
        : 'Thermal escalation feed is missing, stale, or unavailable; cannot confirm quiet thermal conditions.',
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
      sourceKey: activeWildfireKey,
      evidenceIds: [],
      reasonCode:
        regionCoverage === 'outside'
          ? 'thermal_outside_monitored_regions'
          : 'thermal_partial_monitored_region_coverage',
    };
  }

  const totalCount = firesData.pagination?.totalCount;
  if (!isThermalTruncationSafe(firesData)) {
    return {
      modality: 'thermal',
      state: 'blind',
      summary: `NASA FIRMS snapshot stored ${firesData.fireDetections.length} of ${totalCount} detections and may have omitted hotspots.`,
      sourceKey: activeWildfireKey,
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
    activeWildfireKey,
    undefined,
    hasExplicitClaimedAt,
  );
  if (!cov.ok) {
    return cov.observation;
  }

  const escCov = checkRollingWindowCoverage(
    spacetime,
    nowMs,
    anchorMs,
    thermalFetchedAt,
    FIRMS_RETENTION_MS,
    'thermal',
    THERMAL_ESCALATION_KEY,
    undefined,
    hasExplicitClaimedAt,
  );
  if (!escCov.ok) {
    return escCov.observation;
  }

  const observedAtMs = Math.min(cov.observedAtMs, escCov.observedAtMs);
  const coreEnd = Math.min(spacetime.windowEndMs, anchorMs + CORE_EVENT_LOOKAHEAD_MS);
  const windowDescription =
    cov.windowDescription === escCov.windowDescription
      ? cov.windowDescription
      : coreEnd > observedAtMs
        ? 'through the latest feed snapshot in the checked live core window (-6h through latest snapshot)'
        : 'during checked core event window (-6h/+2h around claim time)';

  return {
    modality: 'thermal',
    state: 'quiet',
    summary: `No NASA FIRMS hotspot or thermal escalation detected within ${spacetime.radiusKm} km ${windowDescription}.`,
    observedAtMs,
    sourceKey: activeWildfireKey,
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

  if (spacetime.windowEndMs < nowMs - POINT_PASS_PAST_DAYS * DAY_MS) {
    return {
      modality: 'orbital',
      state: 'blind',
      summary: `Claimed window predates orbital ${POINT_PASS_PAST_DAYS}-day STAC archive lookback.`,
      sourceKey: cacheKey,
      evidenceIds: [],
      reasonCode: 'orbital_outside_retention_window',
    };
  }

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
      const usageCtx = getUsageScope()?.ctx;
      if (deps.waitUntil) {
        deps.waitUntil(writePromise);
      } else if (usageCtx?.waitUntil) {
        usageCtx.waitUntil(writePromise);
      } else {
        const writeBudgetMs = Math.min(250, Math.max(0, Math.floor((ctx.deadlineMs - Date.now()) * 0.4)));
        if (writeBudgetMs >= 10 && !deps.signal.aborted) {
          let writeTimer: ReturnType<typeof setTimeout> | undefined;
          let onAbort: (() => void) | undefined;
          try {
            await Promise.race([
              writePromise,
              new Promise<void>((resolve) => {
                onAbort = () => resolve();
                deps.signal.addEventListener('abort', onAbort, { once: true });
                writeTimer = setTimeout(resolve, writeBudgetMs);
              }),
            ]);
          } finally {
            if (writeTimer !== undefined) clearTimeout(writeTimer);
            if (onAbort) deps.signal.removeEventListener('abort', onAbort);
          }
        }
      }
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

  const [notamResult, faaRead, intlRead, notamMetaRead, faaMetaRead, intlMetaRead] = await Promise.all([
    loadNotams(),
    readCache(AVIATION_FAA_KEY, true),
    readCache(AVIATION_INTL_KEY, true),
    readCache(AVIATION_NOTAM_META_KEY, true),
    readCache(AVIATION_FAA_META_KEY, true),
    readCache(AVIATION_INTL_META_KEY, true),
  ]);

  const notamData = notamResult.data;
  const notamFetchedAt =
    extractTimestampMs((notamData as { fetchedAt?: unknown } | null)?.fetchedAt) ||
    extractSeedMetaFetchedAt(notamMetaRead.status === 'hit' ? notamMetaRead.value : null);
  const notamValid = Boolean(
    !notamResult.unavailable &&
      notamData !== null &&
      notamFetchedAt > 0 &&
      nowMs - notamFetchedAt <= AVIATION_NOTAM_STALE_MS,
  );

  const faaData =
    faaRead.status === 'hit' ? (faaRead.value as { alerts?: unknown[]; fetchedAt?: unknown } | null) : null;
  const faaFetchedAt =
    extractTimestampMs(faaData?.fetchedAt) ||
    extractSeedMetaFetchedAt(faaMetaRead.status === 'hit' ? faaMetaRead.value : null);
  const faaValid = Boolean(
    faaData &&
      Array.isArray(faaData.alerts) &&
      faaData.alerts.every(isValidAirportDelayAlert) &&
      faaFetchedAt > 0 &&
      nowMs - faaFetchedAt <= AVIATION_FAA_STALE_MS,
  );
  const faaAlerts = faaValid ? (faaData!.alerts as AirportDelayAlert[]) : [];

  const intlData =
    intlRead.status === 'hit'
      ? (intlRead.value as { alerts?: unknown[]; coverage?: unknown[]; fetchedAt?: unknown } | null)
      : null;
  const intlFetchedAt =
    extractTimestampMs(intlData?.fetchedAt) ||
    extractSeedMetaFetchedAt(intlMetaRead.status === 'hit' ? intlMetaRead.value : null);
  const intlValid = Boolean(
    intlData &&
      Array.isArray(intlData.alerts) &&
      intlData.alerts.every(isValidAirportDelayAlert) &&
      (intlData.coverage === undefined ||
        (Array.isArray(intlData.coverage) && intlData.coverage.every(isValidIntlCoverage))) &&
      intlFetchedAt > 0 &&
      nowMs - intlFetchedAt <= AVIATION_INTL_STALE_MS,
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

  const closedIcaos = new Set(notamValid ? notamData!.closedIcaos : []);
  const restrictedIcaos = new Set(notamValid ? notamData!.restrictedIcaos : []);
  const notamCovered = new Set(notamValid ? notamData!.coveredIcaos : []);

  const needsFaa = nearbyAirports.some(({ airport }) => FAA_AIRPORT_SET.has(airport.iata));
  const needsIntl = nearbyAirports.some(({ airport }) => INTL_AIRPORT_SET.has(airport.iata));
  const hasFailedIntlHub = nearbyAirports.some(({ airport }) => intlFailedIatas.has(airport.iata));
  const aviationSourceDegraded =
    !notamValid ||
    (needsFaa && !faaValid) ||
    (needsIntl && (!intlValid || hasFailedIntlHub));

  const isAirspaceClaim = resolution.claimCategory === 'airspace_closure';
  const requiresClosureEvidence = isAirspaceClaim && resolution.isExplicitClosureClaim === true;
  const isInClaimWindow = (ts: number): boolean =>
    ts > 0 && ts >= spacetime.windowStartMs && ts <= spacetime.windowEndMs;
  const notamTimestampInWindow = notamValid && isInClaimWindow(notamFetchedAt);
  const effectiveAlertTimestampMs = (alert: AirportDelayAlert): number => {
    if (typeof alert.updatedAt === 'number' && Number.isFinite(alert.updatedAt) && alert.updatedAt > 0) {
      return alert.updatedAt;
    }
    return FAA_AIRPORT_SET.has(alert.iata) ? faaFetchedAt : intlFetchedAt;
  };
  const allAlerts = [...faaAlerts, ...intlAlerts];
  const disruptionEvidence: string[] = [];
  const disruptionDetails: string[] = [];
  let closestDisruptionKm = Number.POSITIVE_INFINITY;
  let observedDisruptionAtMs: number | undefined;
  let nonSevereDisruptedHub: {
    readonly iata: string;
    readonly distanceKm: number;
    readonly sourceKey: string;
    readonly observedAtMs?: number;
  } | null = null;
  let coveredNormalEntry: { iata: string; distanceKm: number; observedAtMs: number } | null = null;

  for (const { airport, distanceKm } of nearbyAirports) {
    const isClosed = notamTimestampInWindow && closedIcaos.has(airport.icao);
    const isRestricted = notamTimestampInWindow && restrictedIcaos.has(airport.icao);
    const matchingAlerts = allAlerts.filter((a) => {
      if (a.iata !== airport.iata) return false;
      return isInClaimWindow(effectiveAlertTimestampMs(a));
    });
    const severeAlert = isAirspaceClaim
      ? matchingAlerts.find((a) =>
          requiresClosureEvidence
            ? isClosureOrGroundStopAlert(a)
            : a.severity === 'FLIGHT_DELAY_SEVERITY_SEVERE' ||
              a.severity === 'FLIGHT_DELAY_SEVERITY_MAJOR',
        )
      : undefined;

    if (isClosed || severeAlert) {
      closestDisruptionKm = Math.min(closestDisruptionKm, distanceKm);
      if (isClosed) {
        disruptionEvidence.push(`notam:${airport.icao}`);
        disruptionDetails.push(`${airport.icao} NOTAM closure`);
        if (notamFetchedAt > 0) observedDisruptionAtMs ??= notamFetchedAt;
      } else if (severeAlert) {
        disruptionEvidence.push(`airport:${airport.iata}`);
        disruptionDetails.push(`${airport.iata} ${severeAlert.severity.replace('FLIGHT_DELAY_SEVERITY_', '').toLowerCase()} delay`);
        const alertTs = effectiveAlertTimestampMs(severeAlert);
        if (alertTs > 0) {
          observedDisruptionAtMs ??= alertTs;
        }
      }
      continue;
    }

    if (isRestricted) {
      if (!nonSevereDisruptedHub) {
        nonSevereDisruptedHub = {
          iata: airport.iata,
          distanceKm,
          sourceKey: AVIATION_NOTAM_KEY,
          ...(notamFetchedAt > 0 ? { observedAtMs: notamFetchedAt } : {}),
        };
      }
      continue;
    }

    const nonSevereAlert = matchingAlerts.find(
      (a) =>
        a.severity === 'FLIGHT_DELAY_SEVERITY_MINOR' ||
        a.severity === 'FLIGHT_DELAY_SEVERITY_MODERATE' ||
        ((!isAirspaceClaim || (requiresClosureEvidence && !isClosureOrGroundStopAlert(a))) &&
          (a.severity === 'FLIGHT_DELAY_SEVERITY_SEVERE' ||
            a.severity === 'FLIGHT_DELAY_SEVERITY_MAJOR')),
    );
    const isIntlDisrupted = intlDisruptedIatas.has(airport.iata);
    if (nonSevereAlert || (isIntlDisrupted && isInClaimWindow(intlFetchedAt))) {
      if (!nonSevereDisruptedHub) {
        const isFaaAirport = FAA_AIRPORT_SET.has(airport.iata);
        const alertFeedAt = isFaaAirport ? faaFetchedAt : intlFetchedAt;
        const alertUpdatedAt =
          nonSevereAlert &&
          typeof nonSevereAlert.updatedAt === 'number' &&
          Number.isFinite(nonSevereAlert.updatedAt) &&
          nonSevereAlert.updatedAt > 0
            ? nonSevereAlert.updatedAt
            : alertFeedAt;
        nonSevereDisruptedHub = {
          iata: airport.iata,
          distanceKm,
          sourceKey: isFaaAirport ? AVIATION_FAA_KEY : AVIATION_INTL_KEY,
          ...(alertUpdatedAt > 0 ? { observedAtMs: alertUpdatedAt } : {}),
        };
      }
      continue;
    }

    const isFaaAirport = FAA_AIRPORT_SET.has(airport.iata);
    const isIntlAirport = INTL_AIRPORT_SET.has(airport.iata);
    const hasDelayCoverage = isFaaAirport
      ? faaValid
      : isIntlAirport
        ? intlValid && intlNormalIatas.has(airport.iata)
        : false;
    const coveredByNotam = notamTimestampInWindow && notamCovered.has(airport.icao);
    const delayFetchedAt = isFaaAirport ? faaFetchedAt : intlFetchedAt;
    if (!coveredNormalEntry && coveredByNotam && hasDelayCoverage && isInClaimWindow(delayFetchedAt)) {
      coveredNormalEntry = {
        iata: airport.iata,
        distanceKm,
        observedAtMs: Math.min(notamFetchedAt, delayFetchedAt),
      };
    }
  }

  if (disruptionEvidence.length > 0) {
    return {
      modality: 'aviation',
      state: 'corroborated',
      summary: `Aviation disruption observed near target: ${disruptionDetails.slice(0, 3).join('; ')}.`,
      ...(observedDisruptionAtMs !== undefined && observedDisruptionAtMs > 0
        ? { observedAtMs: observedDisruptionAtMs }
        : {}),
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
      summary: 'Aviation NOTAM or applicable airport delay caches are unavailable or stale.',
      sourceKey: AVIATION_NOTAM_KEY,
      evidenceIds: [],
      reasonCode: 'aviation_feeds_unavailable',
    };
  }

  if (nonSevereDisruptedHub) {
    return {
      modality: 'aviation',
      state: 'blind',
      summary: `Monitored airport ${nonSevereDisruptedHub.iata} (${roundKm(nonSevereDisruptedHub.distanceKm)} km) reported non-severe delay/disruption rather than normal ops, below the severe/major closure threshold.`,
      ...(nonSevereDisruptedHub.observedAtMs !== undefined
        ? { observedAtMs: nonSevereDisruptedHub.observedAtMs }
        : {}),
      distanceKm: roundKm(nonSevereDisruptedHub.distanceKm),
      sourceKey: nonSevereDisruptedHub.sourceKey,
      evidenceIds: [`airport:${nonSevereDisruptedHub.iata}`],
      reasonCode: 'aviation_nonsevere_disruption_observed',
    };
  }

  if (coveredNormalEntry) {
    return {
      modality: 'aviation',
      state: 'quiet',
      summary: `Monitored airport ${coveredNormalEntry.iata} (${roundKm(coveredNormalEntry.distanceKm)} km) reported normal ops with no NOTAM closure.`,
      observedAtMs: coveredNormalEntry.observedAtMs,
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

async function queryMaritimeAdapter(
  ctx: SensorAdapterContext,
  readCache: typeof readCachedJson,
): Promise<SensorObservation> {
  const { spacetime, resolution, nowMs, anchorMs, hasExplicitClaimedAt } = ctx;
  if (isOutsideFutureWindow(spacetime, nowMs) || anchorMs > nowMs + FUTURE_WINDOW_TOLERANCE_MS) {
    return {
      modality: 'maritime',
      state: 'blind',
      summary: 'Claimed window lies in the future and has not been observed by maritime sensors.',
      sourceKey: MARITIME_UKMTO_KEY,
      evidenceIds: [],
      reasonCode: 'future_window_not_yet_observed',
    };
  }

  const waterSurface =
    resolution.surface === 'land'
      ? 'land'
      : classifyUkmtoWaterSurface(spacetime.lat, spacetime.lon);
  if (waterSurface !== 'maritime') {
    const inland = waterSurface === 'land' || isWithinUkmtoRegionalBox(spacetime.lat, spacetime.lon);
    return {
      modality: 'maritime',
      state: 'blind',
      summary: inland
        ? 'Target coordinates lie on inland territory outside UKMTO maritime waters.'
        : 'Target coordinates lie outside UKMTO voluntary reporting area (Red Sea / Persian Gulf / Indian Ocean).',
      sourceKey: MARITIME_UKMTO_KEY,
      evidenceIds: [],
      reasonCode: inland ? 'maritime_inland_target' : 'maritime_outside_ukmto_aor',
    };
  }

  const [ukmtoRead, navWarnRead] = await Promise.all([
    readCache(MARITIME_UKMTO_KEY, true),
    readCache(MARITIME_NAVWARN_KEY, false),
  ]);

  const ukmtoPayload = ukmtoRead.status === 'hit' ? ukmtoRead.value : null;
  const ukmto = readUkmtoSnapshot(ukmtoPayload, nowMs);
  const searchRadiusKm = Math.max(spacetime.radiusKm, 100);

  if (ukmto.dataAvailable && !ukmto.stale) {
    const matchedIncidents = ukmto.incidents
      .filter((inc) => inc.location && hasValidGeoCoord(inc.location.latitude, inc.location.longitude))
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
    const navwarnRadiusKm = Math.max(spacetime.radiusKm, 75);
    const nearbyChokepoints = CHOKEPOINT_REGISTRY.filter(
      (cp) => haversineKm(spacetime.lat, spacetime.lon, cp.lat, cp.lon) <= Math.min(navwarnRadiusKm, 75),
    ).sort(
      (a, b) =>
        haversineKm(spacetime.lat, spacetime.lon, a.lat, a.lon) -
        haversineKm(spacetime.lat, spacetime.lon, b.lat, b.lon),
    );
    const matchedWarnings: Array<{
      readonly warning: NonNullable<ListNavigationalWarningsResponse['warnings']>[number];
      readonly distanceKm: number;
      readonly label: string;
    }> = [];
    for (const warning of navWarnData.warnings) {
      if (!warning || typeof warning.issuedAt !== 'number' || warning.issuedAt <= 0) continue;
      if (warning.issuedAt < spacetime.windowStartMs || warning.issuedAt > spacetime.windowEndMs) continue;
      const securityText = `${warning.area ?? ''} ${warning.text ?? ''}`;
      if (NAVWARN_ROUTINE_OR_EXERCISE_RE.test(securityText) || !NAVWARN_INCIDENT_RE.test(securityText)) {
        continue;
      }
      const explicitLoc =
        warning.location && hasValidGeoCoord(warning.location.latitude, warning.location.longitude)
          ? { lat: warning.location.latitude, lon: warning.location.longitude }
          : extractNavwarnCoords(warning.text ?? '');
      if (explicitLoc) {
        const dist = haversineKm(spacetime.lat, spacetime.lon, explicitLoc.lat, explicitLoc.lon);
        if (dist <= navwarnRadiusKm) {
          matchedWarnings.push({
            warning,
            distanceKm: dist,
            label: warning.area || 'reported coordinates',
          });
        }
        continue;
      }
      if (nearbyChokepoints.length === 0) continue;
      const text = `${warning.title ?? ''} ${securityText}`.toLowerCase();
      const chokepoint = nearbyChokepoints.find(
        (cp) =>
          text.includes(cp.displayName.toLowerCase()) ||
          text.includes(cp.relayName.toLowerCase()) ||
          (cp.corridorRiskName ? text.includes(cp.corridorRiskName.toLowerCase()) : false),
      );
      if (chokepoint) {
        matchedWarnings.push({
          warning,
          distanceKm: haversineKm(spacetime.lat, spacetime.lon, chokepoint.lat, chokepoint.lon),
          label: chokepoint.displayName,
        });
      }
    }
    if (matchedWarnings.length > 0) {
      matchedWarnings.sort((a, b) => a.distanceKm - b.distanceKm || b.warning.issuedAt - a.warning.issuedAt);
      const first = matchedWarnings[0]!;
      return {
        modality: 'maritime',
        state: 'corroborated',
        summary: `${matchedWarnings.length} active security navigational warning(s) matched near ${first.label}.`,
        observedAtMs: first.warning.issuedAt,
        distanceKm: roundKm(first.distanceKm),
        sourceKey: MARITIME_NAVWARN_KEY,
        evidenceIds: matchedWarnings.slice(0, 5).map(({ warning }) => `navwarn:${warning.id}`),
        reasonCode: 'maritime_navwarning_matched',
      };
    }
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

  if (ukmto.stale) {
    return {
      modality: 'maritime',
      state: 'unavailable',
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
    undefined,
    hasExplicitClaimedAt,
  );
  if (!cov.ok) {
    return cov.observation;
  }

  return {
    modality: 'maritime',
    state: 'quiet',
    summary: `UKMTO snapshot active inside AOR with no matching incident within ${Math.round(searchRadiusKm)} km ${cov.windowDescription}.`,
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
  if (resolution.isPowerGridClaim) {
    return {
      modality: 'outage',
      state: 'blind',
      summary: 'Electrical power grid outages are not monitored by Cloudflare Radar / internet BGP telemetry.',
      sourceKey: OUTAGE_SEED_KEY,
      evidenceIds: [],
      reasonCode: 'outage_power_grid_not_monitored',
    };
  }

  if (isOutsideFutureWindow(spacetime, nowMs) || anchorMs > nowMs + FUTURE_WINDOW_TOLERANCE_MS) {
    return {
      modality: 'outage',
      state: 'blind',
      summary: 'Claimed window lies in the future and has not been observed by outage sensors.',
      sourceKey: OUTAGE_SEED_KEY,
      evidenceIds: [],
      reasonCode: 'future_window_not_yet_observed',
    };
  }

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

  const fetchedAt =
    extractTimestampMs(outageData.fetchedAt) ||
    extractSeedMetaFetchedAt(metaRead.status === 'hit' ? metaRead.value : null);

  if (fetchedAt <= 0 || nowMs - fetchedAt > OUTAGE_STALE_MS) {
    return {
      modality: 'outage',
      state: 'unavailable',
      summary: 'Infrastructure outage feed freshness timestamp is missing or stale.',
      sourceKey: OUTAGE_SEED_KEY,
      evidenceIds: [],
      reasonCode: 'outage_feed_stale',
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

  if (!resolution.isCountryScoped) {
    return {
      modality: 'outage',
      state: 'blind',
      summary: `No nationwide outage recorded for ${targetIso2}; country-level outage telemetry cannot verify point-scoped disruptions as quiet.`,
      sourceKey: OUTAGE_SEED_KEY,
      evidenceIds: [],
      reasonCode: 'outage_point_scope_not_monitored',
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
    ctx.hasExplicitClaimedAt,
  );
  if (!cov.ok) {
    return cov.observation;
  }

  return {
    modality: 'outage',
    state: 'quiet',
    summary: `Cloudflare Radar / infrastructure outage feed is current with no matching outage in ${targetIso2} ${cov.windowDescription}.`,
    observedAtMs: cov.observedAtMs,
    sourceKey: OUTAGE_SEED_KEY,
    evidenceIds: [],
    reasonCode: 'outage_no_country_incident_in_window',
  };
}

async function querySeismicAdapter(
  ctx: SensorAdapterContext,
  readCache: typeof readCachedJson,
  readSeismicCache: typeof readCachedJson = readCache,
): Promise<SensorObservation> {
  const { spacetime, resolution, nowMs, anchorMs } = ctx;
  if (
    resolution.claimCategory === 'seismic_event' &&
    typeof resolution.claimedMagnitude === 'number' &&
    resolution.claimedMagnitude < 4.5
  ) {
    return {
      modality: 'seismic',
      state: 'blind',
      summary: `Claimed M${resolution.claimedMagnitude} earthquake falls below the M4.5+ seismic catalog threshold.`,
      sourceKey: SEISMIC_SEED_KEY,
      evidenceIds: [],
      reasonCode: 'seismic_below_catalog_magnitude_floor',
    };
  }

  if (isOutsideFutureWindow(spacetime, nowMs) || anchorMs > nowMs + FUTURE_WINDOW_TOLERANCE_MS) {
    return {
      modality: 'seismic',
      state: 'blind',
      summary: 'Claimed window lies in the future and has not been observed by seismic sensors.',
      sourceKey: SEISMIC_SEED_KEY,
      evidenceIds: [],
      reasonCode: 'future_window_not_yet_observed',
    };
  }

  const [seismicRead, metaRead] = await Promise.all([
    readSeismicCache(SEISMIC_SEED_KEY, true),
    readCache(SEISMIC_META_KEY, true),
  ]);

  const unwrappedSeismic =
    seismicRead.status === 'hit' ? unwrapEnvelope(seismicRead.value) : null;
  const seismicData = unwrappedSeismic
    ? (unwrappedSeismic.data as Partial<ListEarthquakesResponse> | null)
    : null;
  if (!seismicData || !Array.isArray(seismicData.earthquakes)) {
    return {
      modality: 'seismic',
      state: 'unavailable',
      summary: 'USGS / NRCan / EMSC seismology cache is unavailable.',
      sourceKey: SEISMIC_SEED_KEY,
      evidenceIds: [],
      reasonCode: 'seismic_cache_unavailable',
    };
  }

  const metaObj =
    metaRead.status === 'hit' && metaRead.value && typeof metaRead.value === 'object'
      ? (metaRead.value as { fetchedAt?: unknown; recordCount?: unknown })
      : null;
  const isRunSeedZeroMetaOverBareData =
    metaObj?.recordCount === 0 && seismicData.earthquakes.length > 0;
  const fetchedAt = unwrappedSeismic?._seed
    ? extractTimestampMs(unwrappedSeismic._seed.fetchedAt)
    : isRunSeedZeroMetaOverBareData
      ? 0
      : extractSeedMetaFetchedAt(metaObj);
  if (fetchedAt <= 0 || nowMs - fetchedAt > SEISMIC_STALE_MS) {
    return {
      modality: 'seismic',
      state: 'unavailable',
      summary: 'Seismic catalog freshness timestamp is missing or stale.',
      sourceKey: SEISMIC_SEED_KEY,
      evidenceIds: [],
      reasonCode: 'seismic_feed_stale',
    };
  }

  const surfaceEventOnly =
    resolution.claimCategory === 'kinetic_strike' || resolution.claimCategory === 'general';
  const expectedMagnitude =
    resolution.claimCategory === 'seismic_event' && typeof resolution.claimedMagnitude === 'number'
      ? resolution.claimedMagnitude
      : null;
  const searchRadiusKm = Math.max(spacetime.radiusKm, 75);
  const matchedQuakes = seismicData.earthquakes
    .filter(
      (q) =>
        q &&
        q.location &&
        hasValidGeoCoord(q.location.latitude, q.location.longitude) &&
        typeof q.occurredAt === 'number' &&
        Number.isFinite(q.occurredAt),
    )
    .map((q) => ({
      q,
      distanceKm: haversineKm(spacetime.lat, spacetime.lon, q.location!.latitude, q.location!.longitude),
    }))
    .filter(
      ({ q, distanceKm }) =>
        distanceKm <= searchRadiusKm &&
        q.occurredAt >= spacetime.windowStartMs &&
        q.occurredAt <= spacetime.windowEndMs &&
        (!surfaceEventOnly ||
          typeof q.depthKm !== 'number' ||
          !Number.isFinite(q.depthKm) ||
          q.depthKm <= 10) &&
        (expectedMagnitude === null ||
          (typeof q.magnitude === 'number' &&
            Number.isFinite(q.magnitude) &&
            Math.abs(q.magnitude - expectedMagnitude) <= SEISMIC_MAGNITUDE_TOLERANCE)),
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

  // Conventional strikes often yield energy below M4.5+ regional catalog detection thresholds,
  // so absence of a cataloged earthquake cannot confirm a kinetic strike was quiet.
  if (resolution.claimCategory === 'kinetic_strike') {
    return {
      modality: 'seismic',
      state: 'blind',
      summary: 'No cataloged earthquake within range; conventional strikes can fall below M4.5+ seismic catalog thresholds.',
      sourceKey: SEISMIC_SEED_KEY,
      evidenceIds: [],
      reasonCode: 'seismic_below_detection_threshold',
    };
  }

  if (
    resolution.claimCategory === 'seismic_event' &&
    resolution.claimedMagnitude == null
  ) {
    return {
      modality: 'seismic',
      state: 'blind',
      summary: 'Claimed earthquake specifies no magnitude; absence of an M4.5+ catalog event cannot confirm no smaller tremor occurred.',
      sourceKey: SEISMIC_SEED_KEY,
      evidenceIds: [],
      reasonCode: 'seismic_magnitude_unspecified_below_floor',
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
    undefined,
    ctx.hasExplicitClaimedAt,
  );
  if (!cov.ok) {
    return cov.observation;
  }

  let bandLabel = 'M4.5+';
  if (expectedMagnitude !== null) {
    const minMag = Math.max(4.5, expectedMagnitude - SEISMIC_MAGNITUDE_TOLERANCE);
    const maxMag = Math.min(10, expectedMagnitude + SEISMIC_MAGNITUDE_TOLERANCE);
    bandLabel = `matching M${minMag.toFixed(1)}–M${maxMag.toFixed(1)}`;
  }

  return {
    modality: 'seismic',
    state: 'quiet',
    summary: `Seismic catalog current with no ${bandLabel} event within ${Math.round(searchRadiusKm)} km ${cov.windowDescription}.`,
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
  const hasExplicitClaimedAt = deps.hasExplicitClaimedAt ?? (deps.anchorMs !== undefined);
  const defaultSensorTimeoutMs = deps.sensorTimeoutMs ?? DEFAULT_SENSOR_TIMEOUT_MS;
  const defaultOrbitalTimeoutMs = deps.orbitalTimeoutMs ?? ORBITAL_SENSOR_TIMEOUT_MS;
  const deadlineMs = deps.deadlineMs ?? Date.now() + Math.max(defaultSensorTimeoutMs, defaultOrbitalTimeoutMs);

  const readCache = deps.readCache ?? readCachedJson;
  const readSeismicCache = deps.readSeismicCache ?? deps.readCache ?? readCachedEnvelopeJson;
  const setCache = deps.setCache ?? setCachedJson;
  const loadNotams = deps.loadNotams ?? loadNotamClosures;
  const computeOrbitalPassesFn = deps.computeOrbitalPasses ?? computePointPasses;
  const fetchFn = deps.fetchFn ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));

  const modalities = selectModalitiesForClaim(resolution.claimCategory, spacetime, resolution);
  const ctx: SensorAdapterContext = {
    spacetime,
    resolution,
    nowMs,
    anchorMs,
    hasExplicitClaimedAt,
    deadlineMs,
  };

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
        return withSensorTimeout(modality, () => querySeismicAdapter(ctx, readCache, readSeismicCache), timeoutMs);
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

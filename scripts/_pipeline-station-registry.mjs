// @ts-check
//
// Validation helpers for the curated pipeline pump and compressor station
// registry (src/data/pipeline-stations.json).
//
// Every station must reference a pipeline in the registry that has a drawn
// route in src/data/pipeline-routes-{oil,gas}.json, sit within
// MAX_STATION_ROUTE_DISTANCE_KM of that drawn route, carry 4-decimal-place
// coordinates, and record its locationSource, locationRef, and lastChecked date.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { haversineKm } from '../shared/geo-distance.js';

export const MAX_STATION_ROUTE_DISTANCE_KM = 2;

const VALID_STATION_TYPES = new Set(['pump', 'compressor', 'valve', 'metering']);
const VALID_LOCATION_SOURCES = new Set(['openstreetmap', 'operator', 'regulator', 'manual']);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Shortest great-circle distance in km from (lat, lon) to a segment [(lon1,lat1), (lon2,lat2)].
 * @param {number} lat
 * @param {number} lon
 * @param {number} lon1
 * @param {number} lat1
 * @param {number} lon2
 * @param {number} lat2
 * @returns {number}
 */
export function pointToSegmentKm(lat, lon, lon1, lat1, lon2, lat2) {
  const cosLat = Math.cos((lat * Math.PI) / 180);
  const px = lon * cosLat;
  const py = lat;
  const ax = lon1 * cosLat;
  const ay = lat1;
  const bx = lon2 * cosLat;
  const by = lat2;
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
  return haversineKm(lat, lon, lat1 + t * (lat2 - lat1), lon1 + t * (lon2 - lon1));
}

/**
 * Minimum distance in km from (lat, lon) to any segment of a multi-polyline route.
 * @param {number} lat
 * @param {number} lon
 * @param {ReadonlyArray<ReadonlyArray<[number, number]>>} lines
 * @returns {number}
 */
export function pointToRouteDistanceKm(lat, lon, lines) {
  let best = Infinity;
  for (const line of lines) {
    if (line.length === 1) {
      const [ptLon, ptLat] = line[0];
      const d = haversineKm(lat, lon, ptLat, ptLon);
      if (d < best) best = d;
      continue;
    }
    for (let i = 0; i < line.length - 1; i++) {
      const [lon1, lat1] = line[i];
      const [lon2, lat2] = line[i + 1];
      const d = pointToSegmentKm(lat, lon, lon1, lat1, lon2, lat2);
      if (d < best) best = d;
    }
  }
  return best;
}

/** @param {number} value */
function hasFourDecimalPrecision(value) {
  return Math.abs(value * 1000 - Math.round(value * 1000)) > 1e-6;
}

/** @param {string} dateStr */
function isValidIsoDate(dateStr) {
  if (typeof dateStr !== 'string' || !ISO_DATE_RE.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** @param {unknown} urlStr */
function isValidHttpsUrl(urlStr) {
  if (typeof urlStr !== 'string' || /\s/.test(urlStr)) return false;
  try {
    const parsed = new URL(urlStr);
    return parsed.protocol === 'https:' && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

/**
 * @param {unknown} data
 * @param {{
 *   pipelines?: Record<string, unknown>,
 *   routes: Record<string, { lines: Array<Array<[number, number]>> }>,
 *   maxDistanceKm?: number,
 * }} context
 */
export function validatePipelineStationRegistry(data, context) {
  /** @type {string[]} */
  const errors = [];
  const maxDistanceKm = context.maxDistanceKm ?? MAX_STATION_ROUTE_DISTANCE_KM;

  if (!data || typeof data !== 'object') {
    return { ok: false, errors: ['registry must be a JSON object'], checkedCount: 0, maxObservedDistanceKm: 0 };
  }
  const obj = /** @type {Record<string, any>} */ (data);
  if (!Array.isArray(obj.stations) || obj.stations.length === 0) {
    return { ok: false, errors: ['stations must be a non-empty array'], checkedCount: 0, maxObservedDistanceKm: 0 };
  }

  const seenIds = new Set();
  let maxObservedDistanceKm = 0;
  let checkedCount = 0;

  for (let i = 0; i < obj.stations.length; i++) {
    const s = obj.stations[i];
    const label = s?.id ? `station[${s.id}]` : `station[${i}]`;
    if (!s || typeof s !== 'object') {
      errors.push(`${label}: entry must be an object`);
      continue;
    }
    if (typeof s.id !== 'string' || !/^[a-z0-9-]+$/.test(s.id)) {
      errors.push(`${label}: invalid id`);
    } else if (seenIds.has(s.id)) {
      errors.push(`${label}: duplicate id`);
    } else {
      seenIds.add(s.id);
    }

    if (typeof s.pipelineId !== 'string' || s.pipelineId.length === 0) {
      errors.push(`${label}: missing pipelineId`);
    } else if (context.pipelines && !Object.hasOwn(context.pipelines, s.pipelineId)) {
      errors.push(`${label}: unknown pipelineId "${s.pipelineId}"`);
    }

    if (typeof s.name !== 'string' || s.name.trim().length === 0) {
      errors.push(`${label}: missing name`);
    }
    if (typeof s.operator !== 'string' || s.operator.trim().length === 0) {
      errors.push(`${label}: missing operator`);
    }
    if (!VALID_STATION_TYPES.has(s.stationType)) {
      errors.push(`${label}: invalid stationType "${s.stationType}"`);
    }
    if (typeof s.country !== 'string' || !/^[A-Z]{2}$/.test(s.country)) {
      errors.push(`${label}: invalid ISO2 country "${s.country}"`);
    }

    if (!VALID_LOCATION_SOURCES.has(s.locationSource)) {
      errors.push(`${label}: invalid locationSource "${s.locationSource}"`);
    }
    if (!isValidHttpsUrl(s.locationRef)) {
      errors.push(`${label}: locationRef must be a valid https:// URL`);
    }
    if (!isValidIsoDate(s.lastChecked)) {
      errors.push(`${label}: lastChecked must be a valid YYYY-MM-DD date`);
    }

    const lat = s.location?.lat;
    const lon = s.location?.lon;
    const coordsValid = typeof lat === 'number' && typeof lon === 'number'
      && Number.isFinite(lat) && Number.isFinite(lon)
      && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180
      && !(lat === 0 && lon === 0);

    if (!coordsValid) {
      errors.push(`${label}: invalid location coordinates`);
      continue;
    }
    if (!hasFourDecimalPrecision(lat) && !hasFourDecimalPrecision(lon)) {
      errors.push(`${label}: location must have at least 4 decimal places on lat or lon`);
    }

    const route = typeof s.pipelineId === 'string' && Object.hasOwn(context.routes, s.pipelineId)
      ? context.routes[s.pipelineId]
      : undefined;
    if (!route || !Array.isArray(route.lines) || route.lines.length === 0) {
      errors.push(`${label}: pipeline "${s.pipelineId}" has no drawn route`);
      continue;
    }

    const distKm = pointToRouteDistanceKm(lat, lon, route.lines);
    checkedCount++;
    if (distKm > maxObservedDistanceKm) maxObservedDistanceKm = distKm;
    if (distKm > maxDistanceKm) {
      errors.push(`${label}: ${distKm.toFixed(3)} km from route "${s.pipelineId}" (max ${maxDistanceKm} km)`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    checkedCount,
    maxObservedDistanceKm: Math.round(maxObservedDistanceKm * 1000) / 1000,
  };
}

/**
 * Loads the repo's station registry, pipeline registries, and drawn routes.
 * @param {string} [repoRoot]
 */
export function loadPipelineStationValidationContext(repoRoot) {
  const root = repoRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const readJson = (/** @type {string} */ rel) => JSON.parse(readFileSync(resolve(root, rel), 'utf-8'));
  const stationsRegistry = readJson('src/data/pipeline-stations.json');
  const oilPipelines = readJson('scripts/data/pipelines-oil.json').pipelines ?? {};
  const gasPipelines = readJson('scripts/data/pipelines-gas.json').pipelines ?? {};
  const oilRoutes = readJson('src/data/pipeline-routes-oil.json').routes ?? {};
  const gasRoutes = readJson('src/data/pipeline-routes-gas.json').routes ?? {};
  return {
    stationsRegistry,
    pipelines: { ...oilPipelines, ...gasPipelines },
    routes: { ...oilRoutes, ...gasRoutes },
  };
}

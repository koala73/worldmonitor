import { fireRegionCountryCode } from '../wildfire/fire-country.mjs';

const CLUSTER_RADIUS_KM = 20;
const RECENT_PERSISTENCE_MS = 18 * 60 * 60 * 1000;
const BASELINE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
// History only feeds the 7-day baseline and 18-hour persistence checks.
// Retaining 30 days kept ~88% unread entries and bloated the Redis key to 19 MB.
const HISTORY_RETENTION_MS = BASELINE_WINDOW_MS;
const OBSERVATION_WINDOW_HOURS = 24;
const MS_PER_MINUTE = 60 * 1000;
const NEW_HEAT_MIN_FRP_MW = 5;
const NEW_HEAT_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
// 0.02 degrees is about 2 km of latitude, so a cell plus its 8 neighbours reaches about 3 km.
const NEW_HEAT_CELLS_PER_DEGREE = 50;
const NEW_HEAT_LAT_ROWS = 180 * NEW_HEAT_CELLS_PER_DEGREE;
const NEW_HEAT_LON_COLUMNS = 360 * NEW_HEAT_CELLS_PER_DEGREE;

const CONFLICT_REGIONS = new Set([
  'Ukraine',
  'Russia',
  'Israel/Gaza',
  'Syria',
  'Iran',
  'Taiwan',
  'North Korea',
  'Yemen',
  'Myanmar',
  'Sudan',
  'South Sudan',
  'Ethiopia',
  'Somalia',
  'Democratic Republic of the Congo',
  'Libya',
  'Mali',
  'Burkina Faso',
  'Niger',
  'Iraq',
  'Pakistan',
  'Lebanon',
]);

export function round(value, digits = 1) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function toRad(value) {
  return (value * Math.PI) / 180;
}

export function haversineKm(a, b) {
  const lat1 = toRad(a.latitude);
  const lon1 = toRad(a.longitude);
  const lat2 = toRad(b.latitude);
  const lon2 = toRad(b.longitude);
  const dLat = lat2 - lat1;
  const dLon = lon2 - lon1;
  const sinLat = Math.sin(dLat / 2);
  const sinLon = Math.sin(dLon / 2);
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLon * sinLon;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function sortDetections(detections) {
  return [...detections].sort((a, b) => (a.detectedAt ?? 0) - (b.detectedAt ?? 0));
}

export function clusterDetections(detections, radiusKm = CLUSTER_RADIUS_KM) {
  const sorted = sortDetections(detections);
  const clusters = [];

  for (const detection of sorted) {
    const location = detection.location || { latitude: 0, longitude: 0 };
    let best = null;
    let bestDistance = Infinity;

    for (const cluster of clusters) {
      if ((cluster.regionLabel || '') !== (detection.region || '')) continue;
      const distance = haversineKm(cluster.centroid, location);
      if (distance <= radiusKm && distance < bestDistance) {
        best = cluster;
        bestDistance = distance;
      }
    }

    if (!best) {
      best = {
        detections: [],
        centroid: { latitude: location.latitude, longitude: location.longitude },
        regionLabel: detection.region || 'Unknown',
      };
      clusters.push(best);
    }

    best.detections.push(detection);
    const count = best.detections.length;
    best.centroid = {
      latitude: ((best.centroid.latitude * (count - 1)) + location.latitude) / count,
      longitude: ((best.centroid.longitude * (count - 1)) + location.longitude) / count,
    };
  }

  return clusters;
}

function cellKey(location) {
  const lat = Math.round((location.latitude || 0) * 2) / 2;
  const lon = Math.round((location.longitude || 0) * 2) / 2;
  return `${lat.toFixed(1)}:${lon.toFixed(1)}`;
}

function average(values) {
  return values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

function stdDev(values, mean) {
  if (values.length < 2) return 0;
  const variance = values.reduce((sum, value) => sum + ((value - mean) ** 2), 0) / (values.length - 1);
  return Math.sqrt(Math.max(variance, 0));
}

function severityRank(status) {
  switch (status) {
    case 'THERMAL_STATUS_PERSISTENT':
      return 4;
    case 'THERMAL_STATUS_SPIKE':
      return 3;
    case 'THERMAL_STATUS_ELEVATED':
      return 2;
    default:
      return 1;
  }
}

function relevanceRank(relevance) {
  switch (relevance) {
    case 'THERMAL_RELEVANCE_HIGH':
      return 3;
    case 'THERMAL_RELEVANCE_MEDIUM':
      return 2;
    default:
      return 1;
  }
}

function deriveContext(regionLabel) {
  if (CONFLICT_REGIONS.has(regionLabel)) return 'THERMAL_CONTEXT_CONFLICT_ADJACENT';
  return 'THERMAL_CONTEXT_WILDLAND';
}

function deriveCountry(regionLabel) {
  return { code: fireRegionCountryCode(regionLabel) ?? 'XX', name: regionLabel || 'Unknown' };
}

function deriveConfidence(observationCount, uniqueSourceCount, baselineSamples) {
  if (observationCount >= 8 && uniqueSourceCount >= 2 && baselineSamples >= 4) return 'THERMAL_CONFIDENCE_HIGH';
  if (observationCount >= 4 && baselineSamples >= 2) return 'THERMAL_CONFIDENCE_MEDIUM';
  return 'THERMAL_CONFIDENCE_LOW';
}

function deriveStatus({ observationCount, totalFrp, countDelta, frpDelta, zScore, persistenceHours, baselineSamples }) {
  if (persistenceHours >= 12 && (countDelta >= 3 || totalFrp >= 80)) return 'THERMAL_STATUS_PERSISTENT';
  if (zScore >= 2.5 || countDelta >= 6 || frpDelta >= 120 || (observationCount >= 8 && totalFrp >= 150)) {
    return 'THERMAL_STATUS_SPIKE';
  }
  if (zScore >= 1.5 || countDelta >= 3 || frpDelta >= 50 || (baselineSamples === 0 && observationCount >= 5)) {
    return 'THERMAL_STATUS_ELEVATED';
  }
  return 'THERMAL_STATUS_NORMAL';
}

function deriveRelevance(status, context, totalFrp, persistenceHours) {
  if (
    context === 'THERMAL_CONTEXT_CONFLICT_ADJACENT' &&
    (status === 'THERMAL_STATUS_SPIKE' || status === 'THERMAL_STATUS_PERSISTENT')
  ) {
    return 'THERMAL_RELEVANCE_HIGH';
  }
  if (
    status === 'THERMAL_STATUS_PERSISTENT' ||
    totalFrp >= 120 ||
    persistenceHours >= 12
  ) {
    return 'THERMAL_RELEVANCE_MEDIUM';
  }
  return 'THERMAL_RELEVANCE_LOW';
}

function buildNarrativeFlags({ context, status, uniqueSourceCount, persistenceHours, nightDetectionShare, zScore, hasNewHeat }) {
  const flags = [];
  if (context === 'THERMAL_CONTEXT_CONFLICT_ADJACENT') flags.push('conflict_adjacent');
  if (status === 'THERMAL_STATUS_PERSISTENT') flags.push('persistent');
  if (status === 'THERMAL_STATUS_SPIKE') flags.push('spike');
  if (uniqueSourceCount >= 2) flags.push('multi_source');
  if (persistenceHours >= 12) flags.push('sustained');
  if (nightDetectionShare >= 0.5) flags.push('night_activity');
  if (zScore >= 2.5) flags.push('above_baseline');
  if (hasNewHeat) flags.push('new_heat');
  return flags;
}

function newHeatPosition(detection) {
  const latitude = detection?.location?.latitude;
  const longitude = detection?.location?.longitude;
  const detectedAt = detection?.detectedAt == null ? NaN : Number(detection.detectedAt);
  if (
    !Number.isFinite(latitude)
    || !Number.isFinite(longitude)
    || !Number.isFinite(detectedAt)
    || latitude < -90
    || latitude > 90
  ) return null;
  const row = Math.min(NEW_HEAT_LAT_ROWS - 1, Math.max(0, Math.floor((latitude + 90) * NEW_HEAT_CELLS_PER_DEGREE)));
  const wrappedLongitude = (((longitude + 180) % 360) + 360) % 360;
  const column = Math.floor(wrappedLongitude * NEW_HEAT_CELLS_PER_DEGREE) % NEW_HEAT_LON_COLUMNS;
  return { row, column, detectedAt };
}

/**
 * Detections that are new heat: seen at night, FRP of at least 5 MW, confidence
 * not low, and no detection of any kind in the same 0.02 degree cell or its 8
 * neighbours during the 7 days before it. Earlier entries of `detections`
 * count as history alongside `priorDetections`.
 *
 * Longitude columns wrap at the antimeridian. Latitude rows do not wrap over
 * the poles, and a cell's east-west width shrinks with cos(latitude), so the
 * reach is narrower than 3 km east-west at high latitudes.
 */
export function findNewHeatDetections(detections, priorDetections = []) {
  const current = Array.isArray(detections) ? detections : [];
  const prior = Array.isArray(priorDetections) ? priorDetections : [];
  const seenAtByCell = new Map();
  for (const detection of [...prior, ...current]) {
    const position = newHeatPosition(detection);
    if (!position) continue;
    const key = `${position.row}:${position.column}`;
    const seenAt = seenAtByCell.get(key);
    if (seenAt) seenAt.push(position.detectedAt);
    else seenAtByCell.set(key, [position.detectedAt]);
  }

  return current.filter((detection) => {
    if (String(detection?.dayNight || '').toUpperCase() !== 'N') return false;
    if (!(Number(detection.frp) >= NEW_HEAT_MIN_FRP_MW)) return false;
    if (detection.confidence === 'FIRE_CONFIDENCE_LOW') return false;
    const position = newHeatPosition(detection);
    if (!position) return false;
    for (let rowOffset = -1; rowOffset <= 1; rowOffset++) {
      const row = position.row + rowOffset;
      if (row < 0 || row >= NEW_HEAT_LAT_ROWS) continue;
      for (let columnOffset = -1; columnOffset <= 1; columnOffset++) {
        const column = (position.column + columnOffset + NEW_HEAT_LON_COLUMNS) % NEW_HEAT_LON_COLUMNS;
        const seenAt = seenAtByCell.get(`${row}:${column}`);
        if (seenAt?.some((at) => at < position.detectedAt && position.detectedAt - at <= NEW_HEAT_LOOKBACK_MS)) return false;
      }
    }
    return true;
  });
}

function buildSummary(clusters) {
  return {
    clusterCount: clusters.length,
    elevatedCount: clusters.filter((cluster) => cluster.status === 'THERMAL_STATUS_ELEVATED').length,
    spikeCount: clusters.filter((cluster) => cluster.status === 'THERMAL_STATUS_SPIKE').length,
    persistentCount: clusters.filter((cluster) => cluster.status === 'THERMAL_STATUS_PERSISTENT').length,
    conflictAdjacentCount: clusters.filter((cluster) => cluster.context === 'THERMAL_CONTEXT_CONFLICT_ADJACENT').length,
    highRelevanceCount: clusters.filter((cluster) => cluster.strategicRelevance === 'THERMAL_RELEVANCE_HIGH').length,
  };
}

function isEmergencyDetection(detection) {
  if (!detection || typeof detection !== 'object') return false;
  if (detection.kind === 'prescribed') return false;
  if (detection.emergency === false) return false;
  return true;
}

/**
 * Read a cell's retained history entries from either the compact v2 tuple shape
 * `[[observedAtMin, observationCount, totalFrp], ...]` or the legacy v1 object
 * shape `{ entries: [{ observedAt, observationCount, totalFrp, status }] }`.
 * Returns normalized `[observedAtMin, observationCount, totalFrp]` tuples within
 * `HISTORY_RETENTION_MS` of `nowMs`.
 */
function readCellHistoryEntries(cell, nowMinMs) {
  const rawList = Array.isArray(cell) ? cell : Array.isArray(cell?.entries) ? cell.entries : [];
  const kept = [];
  for (const entry of rawList) {
    let observedAtMin;
    let observationCount;
    let totalFrp;
    if (Array.isArray(entry)) {
      const min = Number(entry[0]);
      if (!Number.isFinite(min)) continue;
      observedAtMin = Math.round(min);
      observationCount = Number(entry[1] || 0);
      totalFrp = Number(entry[2] || 0);
    } else if (entry && typeof entry === 'object') {
      if (typeof entry.observedAt !== 'string' || !entry.observedAt) continue;
      const parsedMs = Date.parse(entry.observedAt);
      if (!Number.isFinite(parsedMs)) continue;
      observedAtMin = Math.round(parsedMs / MS_PER_MINUTE);
      observationCount = Number(entry.observationCount || 0);
      totalFrp = Number(entry.totalFrp || 0);
    } else {
      continue;
    }
    if ((nowMinMs - (observedAtMin * MS_PER_MINUTE)) > HISTORY_RETENTION_MS) continue;
    if (!Number.isFinite(observationCount) || !Number.isFinite(totalFrp)) continue;
    kept.push([observedAtMin, observationCount, totalFrp]);
  }
  return kept;
}

export function computeThermalEscalationWatch(detections, previousHistory = { cells: {} }, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const nowMin = Math.round(nowMs / MS_PER_MINUTE);
  const nowMinMs = nowMin * MS_PER_MINUTE;
  const sourceVersion = options.sourceVersion ?? 'thermal-escalation-v1';
  const emergencyDetections = (Array.isArray(detections) ? detections : []).filter(isEmergencyDetection);
  const clusters = clusterDetections(emergencyDetections, options.radiusKm ?? CLUSTER_RADIUS_KM);
  const previousCells = previousHistory?.cells ?? {};
  // Prior-week detections are not stored anywhere yet, so the seeder passes none
  // and no cluster is flagged until a caller supplies them.
  const newHeat = Array.isArray(options.priorDetections)
    ? new Set(findNewHeatDetections(detections, options.priorDetections))
    : null;
  const nextHistory = {
    v: 2,
    updatedAt: new Date(nowMs).toISOString(),
    cells: Object.fromEntries(
      Object.entries(previousCells)
        .map(([key, value]) => [key, readCellHistoryEntries(value, nowMinMs)])
        .filter(([, entries]) => entries.length > 0),
    ),
  };
  const output = [];

  for (const cluster of clusters) {
    const sorted = sortDetections(cluster.detections);
    if (sorted.length === 0) continue;

    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    const { code: countryCode, name: countryName } = deriveCountry(cluster.regionLabel);
    const legacyKey = cellKey(cluster.centroid);
    const key = `${legacyKey}|${cluster.regionLabel}`;
    const prevCell = previousCells[key] ?? previousCells[legacyKey];
    const prevEntries = readCellHistoryEntries(prevCell, nowMinMs);
    const baselineEntries = prevEntries.filter((entry) => (nowMinMs - (entry[0] * MS_PER_MINUTE)) <= BASELINE_WINDOW_MS);
    const baselineCounts = baselineEntries.map((entry) => entry[1]).filter(Number.isFinite);
    const baselineFrps = baselineEntries.map((entry) => entry[2]).filter(Number.isFinite);
    const baselineExpectedCount = average(baselineCounts);
    const baselineExpectedFrp = average(baselineFrps);
    const observationCount = sorted.length;
    const totalFrp = round(sorted.reduce((sum, detection) => sum + (Number(detection.frp) || 0), 0), 1);
    const maxFrp = round(sorted.reduce((max, detection) => Math.max(max, Number(detection.frp) || 0), 0), 1);
    const maxBrightness = round(sorted.reduce((max, detection) => Math.max(max, Number(detection.brightness) || 0), 0), 1);
    const avgBrightness = round(average(sorted.map((detection) => Number(detection.brightness) || 0)), 1);
    const countDelta = round(observationCount - baselineExpectedCount, 1);
    const frpDelta = round(totalFrp - baselineExpectedFrp, 1);
    const countSigma = baselineCounts.length >= 2 ? stdDev(baselineCounts, baselineExpectedCount) : 0;
    const zScore = round(countSigma > 0 ? (observationCount - baselineExpectedCount) / countSigma : 0, 2);
    const uniqueSourceCount = new Set(sorted.map((detection) => detection.satellite || 'unknown')).size;
    const nightDetectionShare = round(sorted.filter((detection) => String(detection.dayNight || '').toUpperCase() === 'N').length / observationCount, 2);
    const context = deriveContext(cluster.regionLabel);
    const lastPrevObservationMs = prevEntries.length > 0
      ? Math.max(...prevEntries.map((entry) => entry[0] * MS_PER_MINUTE))
      : 0;
    const persistenceHours = round(lastPrevObservationMs > 0 && (nowMinMs - lastPrevObservationMs) <= RECENT_PERSISTENCE_MS
      ? (nowMinMs - Math.min(Number(first.detectedAt) || nowMinMs, lastPrevObservationMs)) / (60 * 60 * 1000)
      : (Number(last.detectedAt) - Number(first.detectedAt)) / (60 * 60 * 1000), 1);
    const status = deriveStatus({
      observationCount,
      totalFrp,
      countDelta,
      frpDelta,
      zScore,
      persistenceHours,
      baselineSamples: baselineCounts.length,
    });
    const confidence = deriveConfidence(observationCount, uniqueSourceCount, baselineCounts.length);
    const strategicRelevance = deriveRelevance(status, context, totalFrp, persistenceHours);
    const narrativeFlags = buildNarrativeFlags({
      context,
      status,
      uniqueSourceCount,
      persistenceHours,
      nightDetectionShare,
      zScore,
      hasNewHeat: newHeat !== null && sorted.some((detection) => newHeat.has(detection)),
    });
    const clusterId = [
      countryCode.toLowerCase(),
      key.replace(/[:.]/g, '-'),
      new Date(nowMs).toISOString().slice(0, 13).replace(/[-T:]/g, ''),
    ].join(':');

    output.push({
      id: clusterId,
      centroid: {
        latitude: round(cluster.centroid.latitude, 4),
        longitude: round(cluster.centroid.longitude, 4),
      },
      countryCode,
      countryName,
      regionLabel: cluster.regionLabel,
      firstDetectedAt: new Date(Number(first.detectedAt)).toISOString(),
      lastDetectedAt: new Date(Number(last.detectedAt)).toISOString(),
      observationCount,
      uniqueSourceCount,
      maxBrightness,
      avgBrightness,
      maxFrp,
      totalFrp,
      nightDetectionShare,
      baselineExpectedCount: round(baselineExpectedCount, 1),
      baselineExpectedFrp: round(baselineExpectedFrp, 1),
      countDelta,
      frpDelta,
      zScore,
      persistenceHours: Math.max(0, persistenceHours),
      status,
      context,
      confidence,
      strategicRelevance,
      nearbyAssets: [],
      narrativeFlags,
    });

    nextHistory.cells[key] = [
      ...prevEntries,
      [nowMin, observationCount, totalFrp],
    ];
  }

  const sortedClusters = output.sort((a, b) => {
    return (
      relevanceRank(b.strategicRelevance) - relevanceRank(a.strategicRelevance)
      || severityRank(b.status) - severityRank(a.status)
      || b.totalFrp - a.totalFrp
      || b.observationCount - a.observationCount
    );
  });

  return {
    watch: {
      fetchedAt: new Date(nowMs).toISOString(),
      observationWindowHours: OBSERVATION_WINDOW_HOURS,
      sourceVersion,
      clusters: sortedClusters,
      summary: buildSummary(sortedClusters),
    },
    history: nextHistory,
  };
}

export function emptyThermalEscalationWatch(nowMs = 0, sourceVersion = 'thermal-escalation-v1') {
  return {
    fetchedAt: nowMs > 0 ? new Date(nowMs).toISOString() : '',
    observationWindowHours: OBSERVATION_WINDOW_HOURS,
    sourceVersion,
    clusters: [],
    summary: {
      clusterCount: 0,
      elevatedCount: 0,
      spikeCount: 0,
      persistentCount: 0,
      conflictAdjacentCount: 0,
      highRelevanceCount: 0,
    },
  };
}

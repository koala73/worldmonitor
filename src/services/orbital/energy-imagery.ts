import type { GeoPoint } from '../../../shared/orbital/pass-geometry.js';
import { MAX_CROP_HALF_SIZE_KM, normalizeCropHalfSizeKm } from '../../shared/storage-evidence';
import type { ImageryTarget } from './object-imagery';

export { MAX_CROP_HALF_SIZE_KM, normalizeCropHalfSizeKm };

/** Above-ground storage classes whose surface tank farms / LNG trains are visible from orbit (#12258). */
export const ABOVE_GROUND_STORAGE_TYPES: ReadonlySet<string> = new Set([
  'crude_tank_farm',
  'lng_export',
  'lng_import',
]);

export function isAboveGroundStorageFacility(facilityType: string | null | undefined): boolean {
  return typeof facilityType === 'string' && ABOVE_GROUND_STORAGE_TYPES.has(facilityType);
}

function isValidCoordinate(lat: unknown, lon: unknown): lat is number {
  return typeof lat === 'number' && typeof lon === 'number'
    && Number.isFinite(lat) && Number.isFinite(lon)
    && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
}

export interface StorageFacilityImageryInput {
  facilityType?: string | null;
  location?: { lat?: number; lon?: number } | null;
  lat?: number;
  lon?: number;
  cropHalfSizeKm?: number;
}

/**
 * Imagery target for an above-ground energy storage facility, or null for
 * underground storage (UGS), strategic reserves (SPR), or invalid coordinates.
 */
export function storageFacilityImageryTarget(facility: StorageFacilityImageryInput | null | undefined): ImageryTarget | null {
  if (!facility || !isAboveGroundStorageFacility(facility.facilityType)) return null;
  const lat = facility.location?.lat ?? facility.lat;
  const lon = facility.location?.lon ?? facility.lon;
  if (!isValidCoordinate(lat, lon)) return null;
  const cropHalfSizeKm = normalizeCropHalfSizeKm(facility.cropHalfSizeKm);
  return cropHalfSizeKm !== undefined
    ? { kind: 'point', point: { lat, lon: lon as number }, cropHalfSizeKm }
    : { kind: 'point', point: { lat, lon: lon as number } };
}

/**
 * True when a coordinate has four or more decimal places on at least one axis
 * (about 11 m precision at the equator), filtering out coarse city/region points.
 */
function hasFourDecimalPrecision(value: number): boolean {
  return Math.abs(value * 1000 - Math.round(value * 1000)) > 1e-6;
}

export function hasPreciseCoordinate(point: { lat?: number; lon?: number } | null | undefined): point is GeoPoint {
  if (!point || !isValidCoordinate(point.lat, point.lon)) return false;
  const lat = point.lat;
  const lon = point.lon as number;
  if (lat === 0 && lon === 0) return false;
  return hasFourDecimalPrecision(lat) || hasFourDecimalPrecision(lon);
}

export interface PipelineEndpointImageryTarget {
  role: 'start' | 'end';
  country: string;
  target: ImageryTarget;
}

export interface PipelineImageryInput {
  fromCountry?: string;
  toCountry?: string;
  startPoint?: { lat?: number; lon?: number } | null;
  endPoint?: { lat?: number; lon?: number } | null;
  waypoints?: ReadonlyArray<{ lat?: number; lon?: number }>;
}

/**
 * Imagery targets for a pipeline's precise terminal endpoints only.
 * Mid-route waypoints are never returned: route geometry between endpoints varies
 * too much to anchor a 6 km satellite image.
 */
export function pipelineEndpointImageryTargets(pipeline: PipelineImageryInput | null | undefined): PipelineEndpointImageryTarget[] {
  if (!pipeline) return [];
  const targets: PipelineEndpointImageryTarget[] = [];
  if (hasPreciseCoordinate(pipeline.startPoint)) {
    targets.push({
      role: 'start',
      country: pipeline.fromCountry ?? '',
      target: { kind: 'point', point: { lat: pipeline.startPoint.lat, lon: pipeline.startPoint.lon } },
    });
  }
  if (hasPreciseCoordinate(pipeline.endPoint)) {
    const start = targets[0]?.target.point;
    if (!start || start.lat !== pipeline.endPoint.lat || start.lon !== pipeline.endPoint.lon) {
      targets.push({
        role: 'end',
        country: pipeline.toCountry ?? '',
        target: { kind: 'point', point: { lat: pipeline.endPoint.lat, lon: pipeline.endPoint.lon } },
      });
    }
  }
  return targets;
}

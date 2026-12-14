import { haversineKm } from '../../../../shared/geo-distance.js';
import { hashString } from '../../../_shared/hash';
import { ValidationError } from '../../../../src/generated/server/worldmonitor/incidents/v1/service_server';
import type {
  ListIncidentChangesRequest,
  ListIncidentsRequest,
} from '../../../../src/generated/server/worldmonitor/incidents/v1/service_server';
import type {
  IncidentClass,
  IncidentConfidence,
  IncidentLocation,
  IncidentRecord,
  IncidentSeverity,
  LifecycleState,
} from '../schema';

export const EU27_COUNTRY_CODES: readonly string[] = Object.freeze([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR',
  'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL',
  'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE',
]);

export const EU27_COUNTRY_SET: ReadonlySet<string> = new Set(EU27_COUNTRY_CODES);

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;
export const DEFAULT_WINDOW_DAYS = 7;
export const MAX_RETENTION_DAYS = 30;
export const MAX_RADIUS_KM = 5000;
const DAY_MS = 24 * 60 * 60 * 1000;

export const VALID_INCIDENT_CLASSES: ReadonlySet<IncidentClass> = new Set([
  'civil_unrest',
  'security_threat',
  'transport_disruption',
  'infrastructure_outage',
  'hazard_weather',
  'public_health',
  'industrial_accident',
  'official_advisory',
  'unknown',
]);

export const SEVERITY_RANK: Readonly<Record<IncidentSeverity, number>> = Object.freeze({
  unknown: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
});

export const CONFIDENCE_RANK: Readonly<Record<IncidentConfidence, number>> = Object.freeze({
  low_unverified: 1,
  single_source: 2,
  corroborated: 3,
  confirmed: 4,
});

export const VALID_LIFECYCLE_STATES: ReadonlySet<LifecycleState> = new Set([
  'new',
  'developing',
  'resolved',
  'withdrawn',
  'unknown',
]);

export const DEFAULT_ACTIVE_STATUSES: readonly LifecycleState[] = Object.freeze(['new', 'developing']);

export type TimeField = 'occurred_at' | 'updated_at';

export interface BoundingBox {
  readonly minLon: number;
  readonly minLat: number;
  readonly maxLon: number;
  readonly maxLat: number;
}

export interface RadiusFilter {
  readonly lat: number;
  readonly lon: number;
  readonly radiusKm: number;
}

export interface AccessScope {
  readonly tier: number;
  readonly commercialRedistributionAllowed: boolean;
  readonly principalScope: string;
}

export interface NormalizedIncidentFilter {
  readonly euOnly: boolean;
  readonly countries: readonly string[];
  readonly effectiveCountries: readonly string[] | null;
  readonly emptyCountryIntersection: boolean;
  readonly bbox: BoundingBox | null;
  readonly radius: RadiusFilter | null;
  readonly hasSpatialFilter: boolean;
  readonly includeApproximate: boolean;
  readonly includeUnknownLocation: boolean;
  readonly from: number;
  readonly to: number;
  readonly hasExplicitFrom: boolean;
  readonly hasExplicitTo: boolean;
  readonly timeField: TimeField;
  readonly categories: readonly IncidentClass[];
  readonly minSeverity: IncidentSeverity | null;
  readonly statuses: readonly LifecycleState[];
  readonly minConfidence: IncidentConfidence | null;
  readonly pageSize: number;
}

export interface NormalizedChangeFilter {
  readonly euOnly: boolean;
  readonly countries: readonly string[];
  readonly effectiveCountries: readonly string[] | null;
  readonly emptyCountryIntersection: boolean;
  readonly bbox: BoundingBox | null;
  readonly radius: RadiusFilter | null;
  readonly hasSpatialFilter: boolean;
  readonly includeApproximate: boolean;
  readonly includeUnknownLocation: boolean;
  readonly categories: readonly IncidentClass[];
  readonly minSeverity: IncidentSeverity | null;
  readonly statuses: readonly LifecycleState[];
  readonly minConfidence: IncidentConfidence | null;
  readonly pageSize: number;
}

export type IncidentMatchResult =
  | { readonly matched: true }
  | {
      readonly matched: false;
      readonly reason:
        | 'restricted_rights'
        | 'revoked'
        | 'unknown_location'
        | 'approximate_location'
        | 'country'
        | 'bbox'
        | 'radius'
        | 'time'
        | 'category'
        | 'severity'
        | 'status'
        | 'confidence';
    };

export function isEu27Country(code: string): boolean {
  return EU27_COUNTRY_SET.has(code.trim().toUpperCase());
}

export function resolveAccessScope(request?: Request): AccessScope {
  if (!request) {
    return { tier: 1, commercialRedistributionAllowed: true, principalScope: 'default' };
  }
  const tierHeader = request.headers.get('x-worldmonitor-entitlement-tier') ?? request.headers.get('x-wm-tier');
  const parsedTier = tierHeader ? Number.parseInt(tierHeader, 10) : Number.NaN;
  const tier = Number.isFinite(parsedTier) && parsedTier >= 0 ? parsedTier : 1;

  const commercialHeader = request.headers.get('x-worldmonitor-commercial-rights');
  const commercialRedistributionAllowed = commercialHeader === null
    ? tier >= 1
    : commercialHeader === 'true' || commercialHeader === '1';

  const principalScope = request.headers.get('x-worldmonitor-rate-limit-scope')
    ?? (request.headers.get('x-worldmonitor-key') ? 'api-key' : 'session');

  return { tier, commercialRedistributionAllowed, principalScope };
}

function parseCountries(raw: readonly string[] | undefined): string[] {
  if (!raw || raw.length === 0) return [];
  const expanded: string[] = [];
  for (const entry of raw) {
    for (const token of entry.split(',')) {
      const normalized = token.trim().toUpperCase();
      if (!normalized) continue;
      if (!/^[A-Z]{2}$/.test(normalized)) {
        throw new ValidationError([{
          field: 'countries',
          description: `Invalid ISO 3166-1 alpha-2 country code: "${token.trim()}"`,
        }]);
      }
      expanded.push(normalized);
    }
  }
  const unique = [...new Set(expanded)].sort();
  if (unique.length > 50) {
    throw new ValidationError([{
      field: 'countries',
      description: 'At most 50 country codes may be specified',
    }]);
  }
  return unique;
}

export function parseBoundingBox(raw: string | undefined): BoundingBox | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  const parts = trimmed.split(',').map((part) => part.trim());
  if (parts.length !== 4 || parts.some((part) => part === '')) {
    throw new ValidationError([{
      field: 'bbox',
      description: 'bbox must be "minLon,minLat,maxLon,maxLat" in decimal degrees',
    }]);
  }
  const nums = parts.map((part) => Number(part));
  if (nums.some((n) => !Number.isFinite(n))) {
    throw new ValidationError([{
      field: 'bbox',
      description: 'bbox coordinates must be finite numbers',
    }]);
  }
  const [minLon, minLat, maxLon, maxLat] = nums as [number, number, number, number];
  if (minLon < -180 || maxLon > 180 || minLon > 180 || maxLon < -180) {
    throw new ValidationError([{
      field: 'bbox',
      description: 'bbox longitude values must lie in [-180, 180]',
    }]);
  }
  if (minLat < -90 || maxLat > 90 || minLat > 90 || maxLat < -90) {
    throw new ValidationError([{
      field: 'bbox',
      description: 'bbox latitude values must lie in [-90, 90]',
    }]);
  }
  if (minLon > maxLon || minLat > maxLat) {
    throw new ValidationError([{
      field: 'bbox',
      description: 'bbox must satisfy minLon <= maxLon and minLat <= maxLat',
    }]);
  }
  return { minLon, minLat, maxLon, maxLat };
}

export function parseRadiusFilter(
  lat: number | undefined,
  lon: number | undefined,
  radiusKm: number | undefined,
): RadiusFilter | null {
  const presentCount = [lat, lon, radiusKm].filter((v) => v !== undefined && v !== null).length;
  if (presentCount === 0) return null;
  // Sebuf GET query decoders default omitted optional numeric query params to 0.
  if ((lat ?? 0) === 0 && (lon ?? 0) === 0 && (radiusKm ?? 0) === 0) return null;
  if (presentCount < 3) {
    throw new ValidationError([{
      field: 'radius_km',
      description: 'lat, lon, and radius_km must all be provided together for radius search',
    }]);
  }
  if (!Number.isFinite(lat) || lat! < -90 || lat! > 90) {
    throw new ValidationError([{ field: 'lat', description: 'lat must be a finite number in [-90, 90]' }]);
  }
  if (!Number.isFinite(lon) || lon! < -180 || lon! > 180) {
    throw new ValidationError([{ field: 'lon', description: 'lon must be a finite number in [-180, 180]' }]);
  }
  if (!Number.isFinite(radiusKm) || radiusKm! <= 0 || radiusKm! > MAX_RADIUS_KM) {
    throw new ValidationError([{
      field: 'radius_km',
      description: `radius_km must be > 0 and <= ${MAX_RADIUS_KM} km`,
    }]);
  }
  return { lat: lat!, lon: lon!, radiusKm: radiusKm! };
}

function parseCategories(raw: readonly string[] | undefined): IncidentClass[] {
  if (!raw || raw.length === 0) return [];
  const expanded: IncidentClass[] = [];
  for (const entry of raw) {
    for (const token of entry.split(',')) {
      const normalized = token.trim().toLowerCase() as IncidentClass;
      if (!normalized) continue;
      if (!VALID_INCIDENT_CLASSES.has(normalized)) {
        throw new ValidationError([{
          field: 'categories',
          description: `Unknown incident category: "${token.trim()}"`,
        }]);
      }
      expanded.push(normalized);
    }
  }
  return [...new Set(expanded)].sort();
}

function parseMinSeverity(raw: string | undefined): IncidentSeverity | null {
  const normalized = (raw ?? '').trim().toLowerCase();
  if (!normalized) return null;
  if (!(normalized in SEVERITY_RANK) || normalized === 'unknown') {
    throw new ValidationError([{
      field: 'min_severity',
      description: 'min_severity must be one of: low, medium, high, critical',
    }]);
  }
  return normalized as IncidentSeverity;
}

function parseMinConfidence(raw: string | undefined): IncidentConfidence | null {
  const normalized = (raw ?? '').trim().toLowerCase();
  if (!normalized) return null;
  if (!(normalized in CONFIDENCE_RANK)) {
    throw new ValidationError([{
      field: 'min_confidence',
      description: 'min_confidence must be one of: low_unverified, single_source, corroborated, confirmed',
    }]);
  }
  return normalized as IncidentConfidence;
}

function parseStatuses(raw: readonly string[] | undefined): LifecycleState[] {
  if (!raw || raw.length === 0) return [...DEFAULT_ACTIVE_STATUSES];
  const expanded: LifecycleState[] = [];
  for (const entry of raw) {
    for (const token of entry.split(',')) {
      const normalized = token.trim().toLowerCase() as LifecycleState;
      if (!normalized) continue;
      if (!VALID_LIFECYCLE_STATES.has(normalized)) {
        throw new ValidationError([{
          field: 'statuses',
          description: `Unknown lifecycle status: "${token.trim()}"`,
        }]);
      }
      expanded.push(normalized);
    }
  }
  if (expanded.length === 0) return [...DEFAULT_ACTIVE_STATUSES];
  return [...new Set(expanded)].sort();
}

function parseTimeField(raw: string | undefined): TimeField {
  const normalized = (raw ?? '').trim().toLowerCase();
  if (!normalized || normalized === 'occurred_at') return 'occurred_at';
  if (normalized === 'updated_at') return 'updated_at';
  throw new ValidationError([{
    field: 'time_field',
    description: 'time_field must be "occurred_at" or "updated_at"',
  }]);
}

function parsePageSize(raw: number | undefined): number {
  if (!raw || raw <= 0) return DEFAULT_PAGE_SIZE;
  if (!Number.isInteger(raw) || raw > MAX_PAGE_SIZE) {
    throw new ValidationError([{
      field: 'page_size',
      description: `page_size must be an integer between 1 and ${MAX_PAGE_SIZE}`,
    }]);
  }
  return raw;
}

function computeEffectiveCountries(
  euOnly: boolean,
  countries: readonly string[],
): { effectiveCountries: readonly string[] | null; emptyCountryIntersection: boolean } {
  if (!euOnly && countries.length === 0) {
    return { effectiveCountries: null, emptyCountryIntersection: false };
  }
  if (euOnly && countries.length === 0) {
    return { effectiveCountries: EU27_COUNTRY_CODES, emptyCountryIntersection: false };
  }
  if (!euOnly) {
    return { effectiveCountries: countries, emptyCountryIntersection: false };
  }
  const intersected = countries.filter((code) => EU27_COUNTRY_SET.has(code));
  return {
    effectiveCountries: intersected,
    emptyCountryIntersection: intersected.length === 0,
  };
}

export function parseListIncidentsFilter(
  req: Partial<ListIncidentsRequest>,
  nowMs: number = Date.now(),
): NormalizedIncidentFilter {
  const euOnly = Boolean(req.euOnly);
  const countries = parseCountries(req.countries);
  const { effectiveCountries, emptyCountryIntersection } = computeEffectiveCountries(euOnly, countries);
  const bbox = parseBoundingBox(req.bbox);
  const radius = parseRadiusFilter(req.lat, req.lon, req.radiusKm);
  const hasSpatialFilter = bbox !== null || radius !== null;
  const includeApproximate = Boolean(req.includeApproximate);
  const includeUnknownLocation = Boolean(req.includeUnknownLocation);
  const timeField = parseTimeField(req.timeField);
  const categories = parseCategories(req.categories);
  const minSeverity = parseMinSeverity(req.minSeverity);
  const statuses = parseStatuses(req.statuses);
  const minConfidence = parseMinConfidence(req.minConfidence);
  const pageSize = parsePageSize(req.pageSize);

  const rawFrom = typeof req.from === 'number' && Number.isFinite(req.from) ? req.from : 0;
  const rawTo = typeof req.to === 'number' && Number.isFinite(req.to) ? req.to : 0;
  if (rawFrom < 0 || rawTo < 0) {
    throw new ValidationError([{ field: 'from', description: 'from and to must be non-negative Unix epoch ms' }]);
  }

  const to = rawTo > 0 ? rawTo : nowMs;
  const from = rawFrom > 0 ? rawFrom : Math.max(0, to - DEFAULT_WINDOW_DAYS * DAY_MS);
  if (from > to) {
    throw new ValidationError([{ field: 'from', description: 'from must be less than or equal to to' }]);
  }
  if (to - from > MAX_RETENTION_DAYS * DAY_MS) {
    throw new ValidationError([{
      field: 'from',
      description: `Time window cannot exceed ${MAX_RETENTION_DAYS} days`,
    }]);
  }

  return {
    euOnly,
    countries,
    effectiveCountries,
    emptyCountryIntersection,
    bbox,
    radius,
    hasSpatialFilter,
    includeApproximate,
    includeUnknownLocation,
    from,
    to,
    hasExplicitFrom: rawFrom > 0,
    hasExplicitTo: rawTo > 0,
    timeField,
    categories,
    minSeverity,
    statuses,
    minConfidence,
    pageSize,
  };
}

export function parseChangeFilter(req: Partial<ListIncidentChangesRequest>): NormalizedChangeFilter {
  const euOnly = Boolean(req.euOnly);
  const countries = parseCountries(req.countries);
  const { effectiveCountries, emptyCountryIntersection } = computeEffectiveCountries(euOnly, countries);
  const bbox = parseBoundingBox(req.bbox);
  const radius = parseRadiusFilter(req.lat, req.lon, req.radiusKm);
  return {
    euOnly,
    countries,
    effectiveCountries,
    emptyCountryIntersection,
    bbox,
    radius,
    hasSpatialFilter: bbox !== null || radius !== null,
    includeApproximate: Boolean(req.includeApproximate),
    includeUnknownLocation: Boolean(req.includeUnknownLocation),
    categories: parseCategories(req.categories),
    minSeverity: parseMinSeverity(req.minSeverity),
    statuses: parseStatuses(req.statuses),
    minConfidence: parseMinConfidence(req.minConfidence),
    pageSize: parsePageSize(req.pageSize),
  };
}

export function extractIncidentCountryCodes(location: IncidentLocation): readonly string[] {
  switch (location.precision) {
    case 'point':
    case 'locality':
    case 'region':
      return [location.countryCode.toUpperCase()];
    case 'multi_area':
      return location.countryCodes.map((c) => c.toUpperCase());
    case 'unknown':
      return location.countryCode ? [location.countryCode.toUpperCase()] : [];
  }
}

export function incidentEffectiveOccurrenceMs(record: IncidentRecord): number {
  return record.timestamps.occurredAt ?? record.timestamps.firstSeenAt;
}

export function incidentSortTimeMs(record: IncidentRecord, timeField: TimeField): number {
  return timeField === 'updated_at'
    ? record.timestamps.updatedAt
    : incidentEffectiveOccurrenceMs(record);
}

function pointInBbox(lat: number, lon: number, bbox: BoundingBox): boolean {
  return lon >= bbox.minLon && lon <= bbox.maxLon && lat >= bbox.minLat && lat <= bbox.maxLat;
}

function pointInRadius(lat: number, lon: number, radius: RadiusFilter): boolean {
  return haversineKm(radius.lat, radius.lon, lat, lon) <= radius.radiusKm;
}

function matchesSpatialGeometry(
  location: IncidentLocation,
  bbox: BoundingBox | null,
  radius: RadiusFilter | null,
  includeApproximate: boolean,
): { ok: true } | { ok: false; reason: 'unknown_location' | 'approximate_location' | 'bbox' | 'radius' } {
  if (location.precision === 'unknown') {
    return { ok: false, reason: 'unknown_location' };
  }
  if (!location.eligibleForPreciseMapQuery && !includeApproximate) {
    return { ok: false, reason: 'approximate_location' };
  }

  const candidatePoints: Array<{ lat: number; lon: number }> = [];
  if (location.precision === 'point' || location.precision === 'locality') {
    candidatePoints.push({ lat: location.coordinates.latitude, lon: location.coordinates.longitude });
  } else if (location.precision === 'region') {
    if (location.coordinates) {
      candidatePoints.push({ lat: location.coordinates.latitude, lon: location.coordinates.longitude });
    }
  } else if (location.precision === 'multi_area') {
    for (const area of location.areas) {
      if (area.coordinates) {
        candidatePoints.push({ lat: area.coordinates.latitude, lon: area.coordinates.longitude });
      }
    }
  }

  if (candidatePoints.length === 0) {
    return { ok: false, reason: 'approximate_location' };
  }

  if (bbox && !candidatePoints.some((pt) => pointInBbox(pt.lat, pt.lon, bbox))) {
    return { ok: false, reason: 'bbox' };
  }
  if (radius && !candidatePoints.some((pt) => pointInRadius(pt.lat, pt.lon, radius))) {
    return { ok: false, reason: 'radius' };
  }
  return { ok: true };
}

export function isRecordRevoked(record: IncidentRecord, revokedUrls: ReadonlySet<string>): boolean {
  if (revokedUrls.size === 0) return false;
  return record.sources.length > 0 && record.sources.every((s) => s.originalUrl && revokedUrls.has(s.originalUrl));
}

export function isAccessScopeEntitledForIncidents(accessScope: AccessScope): boolean {
  return accessScope.commercialRedistributionAllowed || accessScope.tier >= 1;
}

export function isRecordRightsPermitted(
  record: IncidentRecord,
  accessScope: AccessScope,
  restrictedIncidentIds?: ReadonlySet<string>,
): boolean {
  if (restrictedIncidentIds?.has(record.id) && !accessScope.commercialRedistributionAllowed) {
    return false;
  }
  if (!isAccessScopeEntitledForIncidents(accessScope)) {
    return false;
  }
  return true;
}

export function normalizeConfidenceForRead(record: IncidentRecord): IncidentConfidence {
  if (record.corroboration.hasLowConfidenceOnly) {
    return 'low_unverified';
  }
  if (
    record.confidence === 'confirmed'
    && !record.corroboration.hasOfficialConfirmation
    && record.sources.every((s) => s.isLowConfidenceSignal || s.authority === 'aggregator_signal')
  ) {
    return 'low_unverified';
  }
  return record.confidence;
}

export function matchIncident(
  record: IncidentRecord,
  filter: Pick<
    NormalizedIncidentFilter,
    | 'effectiveCountries'
    | 'emptyCountryIntersection'
    | 'bbox'
    | 'radius'
    | 'hasSpatialFilter'
    | 'includeApproximate'
    | 'includeUnknownLocation'
    | 'categories'
    | 'minSeverity'
    | 'statuses'
    | 'minConfidence'
  > & { readonly from?: number; readonly to?: number; readonly timeField?: TimeField },
  accessScope: AccessScope,
  revokedUrls: ReadonlySet<string>,
  restrictedIncidentIds?: ReadonlySet<string>,
): IncidentMatchResult {
  if (isRecordRevoked(record, revokedUrls)) {
    return { matched: false, reason: 'revoked' };
  }
  if (!isRecordRightsPermitted(record, accessScope, restrictedIncidentIds)) {
    return { matched: false, reason: 'restricted_rights' };
  }
  if (filter.emptyCountryIntersection) {
    return { matched: false, reason: 'country' };
  }

  if (filter.statuses.length > 0 && !filter.statuses.includes(record.lifecycle)) {
    return { matched: false, reason: 'status' };
  }
  if (filter.categories.length > 0 && !filter.categories.includes(record.incidentClass)) {
    return { matched: false, reason: 'category' };
  }
  if (filter.minSeverity && SEVERITY_RANK[record.severity] < SEVERITY_RANK[filter.minSeverity]) {
    return { matched: false, reason: 'severity' };
  }
  const effectiveConfidence = normalizeConfidenceForRead(record);
  if (filter.minConfidence && CONFIDENCE_RANK[effectiveConfidence] < CONFIDENCE_RANK[filter.minConfidence]) {
    return { matched: false, reason: 'confidence' };
  }

  if (filter.timeField && (filter.from !== undefined || filter.to !== undefined)) {
    const t = incidentSortTimeMs(record, filter.timeField);
    if (filter.from !== undefined && t < filter.from) {
      return { matched: false, reason: 'time' };
    }
    if (filter.to !== undefined && t > filter.to) {
      return { matched: false, reason: 'time' };
    }
  }

  if (filter.hasSpatialFilter) {
    const spatial = matchesSpatialGeometry(record.location, filter.bbox, filter.radius, filter.includeApproximate);
    if (!spatial.ok) {
      return { matched: false, reason: spatial.reason };
    }
  } else if (record.location.precision === 'unknown' && !filter.includeUnknownLocation) {
    return { matched: false, reason: 'unknown_location' };
  }

  if (filter.effectiveCountries !== null) {
    const recordCountries = extractIncidentCountryCodes(record.location);
    const allowed = new Set(filter.effectiveCountries);
    if (recordCountries.length === 0) {
      return { matched: false, reason: 'unknown_location' };
    }
    if (!recordCountries.some((code) => allowed.has(code))) {
      return { matched: false, reason: 'country' };
    }
  }

  return { matched: true };
}

export function computeFilterHash(
  filter: Pick<
    NormalizedIncidentFilter,
    | 'euOnly'
    | 'countries'
    | 'bbox'
    | 'radius'
    | 'includeApproximate'
    | 'includeUnknownLocation'
    | 'categories'
    | 'minSeverity'
    | 'statuses'
    | 'minConfidence'
  > & { readonly from?: number; readonly to?: number; readonly timeField?: TimeField },
): string {
  const canonical = JSON.stringify({
    euOnly: filter.euOnly,
    countries: filter.countries,
    bbox: filter.bbox,
    radius: filter.radius,
    includeApproximate: filter.includeApproximate,
    includeUnknownLocation: filter.includeUnknownLocation,
    categories: filter.categories,
    minSeverity: filter.minSeverity,
    statuses: filter.statuses,
    minConfidence: filter.minConfidence,
    ...(filter.timeField ? { timeField: filter.timeField } : {}),
    ...(filter.from !== undefined ? { from: filter.from } : {}),
    ...(filter.to !== undefined ? { to: filter.to } : {}),
  });
  return hashString(canonical);
}

export function computeSyncFilterHash(
  filter: Pick<
    NormalizedIncidentFilter,
    | 'euOnly'
    | 'countries'
    | 'bbox'
    | 'radius'
    | 'includeApproximate'
    | 'includeUnknownLocation'
    | 'categories'
    | 'minSeverity'
    | 'statuses'
    | 'minConfidence'
  >,
): string {
  return computeFilterHash({
    euOnly: filter.euOnly,
    countries: filter.countries,
    bbox: filter.bbox,
    radius: filter.radius,
    includeApproximate: filter.includeApproximate,
    includeUnknownLocation: filter.includeUnknownLocation,
    categories: filter.categories,
    minSeverity: filter.minSeverity,
    statuses: filter.statuses,
    minConfidence: filter.minConfidence,
  });
}

export function computeAccessScopeHash(accessScope: AccessScope): string {
  return hashString(
    JSON.stringify({
      tier: accessScope.tier,
      commercial: accessScope.commercialRedistributionAllowed,
      principal: accessScope.principalScope,
    }),
  );
}

export function buildIncidentCacheKey(
  route: 'list-incidents' | 'get-incident-coverage',
  filterHash: string,
  accessScope: AccessScope,
  extra: Record<string, string | number | boolean | undefined> = {},
): string {
  const accessHash = computeAccessScopeHash(accessScope);
  const extraHash = hashString(JSON.stringify(extra));
  return `incidents:rpc:v1:${route}:${accessHash}:${filterHash}:${extraHash}`;
}

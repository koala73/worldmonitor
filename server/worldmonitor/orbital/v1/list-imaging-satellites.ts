/**
 * RPC: listImagingSatellites -- serves the imaging catalog that
 * scripts/seed-orbital-catalog.mjs publishes, plus the sensor-profile
 * inventory it was matched against. Nothing is fetched from CelesTrak here.
 *
 * Satellites are matched to profiles again on read, so a catalog seeded under
 * an older inventory never names a profile this response does not list.
 */
import type {
  CatalogDay,
  ImagingSatellite,
  ListImagingSatellitesRequest,
  ListImagingSatellitesResponse,
  OmmElements,
  SensorProfile,
  ServerContext,
} from '../../../../src/generated/server/worldmonitor/orbital/v1/service_server';
import {
  matchSensorProfile,
  SENSOR_INVENTORY_VERSION,
  SENSOR_PROFILES,
} from '../../../../shared/orbital/sensor-profiles.js';
import { ORBITAL_CATALOG_KEY } from '../../../_shared/cache-keys';
import { readCachedJson } from '../../../_shared/redis';
import { markNoStoreFallbackResponse } from '../../../_shared/response-headers';

/** Must equal api/health.js SEED_META.orbitalCatalog.maxStaleMin; pinned by tests. */
export const ORBITAL_CATALOG_MAX_STALE_MINUTES = 540;
const MAX_AGE_MS = ORBITAL_CATALOG_MAX_STALE_MINUTES * 60_000;
const CATALOG_L1_TTL_MS = 60_000;

// Only the whole public catalog is shared; profile_id narrows each caller's copy. Never cache the request or its headers.
let catalogL1: { response: ListImagingSatellitesResponse; expiresAt: number } | undefined;
let inFlight: Promise<ListImagingSatellitesResponse> | undefined;

interface StoredSatellite {
  noradId: number;
  name: string;
  profileId: string;
  elements: Record<string, unknown>;
}

interface StoredCatalog {
  source: string;
  fetchedAt: number;
  satellites: StoredSatellite[];
  ring: Array<{ day: string; fetchedAt: number; elements: Array<Record<string, unknown>> }>;
}

const PROFILES: SensorProfile[] = SENSOR_PROFILES.map((profile) => ({
  id: profile.id,
  family: profile.family,
  operator: profile.operator,
  category: profile.category,
  coverage: profile.coverage,
  sources: [...profile.sources],
}));

function num(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function toOmmElements(omm: Record<string, unknown>): OmmElements {
  return {
    objectName: str(omm.OBJECT_NAME),
    objectId: str(omm.OBJECT_ID),
    epoch: str(omm.EPOCH),
    meanMotion: num(omm.MEAN_MOTION),
    eccentricity: num(omm.ECCENTRICITY),
    inclination: num(omm.INCLINATION),
    raOfAscNode: num(omm.RA_OF_ASC_NODE),
    argOfPericenter: num(omm.ARG_OF_PERICENTER),
    meanAnomaly: num(omm.MEAN_ANOMALY),
    ephemerisType: num(omm.EPHEMERIS_TYPE),
    classificationType: str(omm.CLASSIFICATION_TYPE),
    noradCatId: num(omm.NORAD_CAT_ID),
    elementSetNo: num(omm.ELEMENT_SET_NO),
    revAtEpoch: num(omm.REV_AT_EPOCH),
    bstar: num(omm.BSTAR),
    meanMotionDot: num(omm.MEAN_MOTION_DOT),
    meanMotionDdot: num(omm.MEAN_MOTION_DDOT),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asStoredCatalog(value: unknown): StoredCatalog | null {
  if (!isRecord(value) || !Array.isArray(value.satellites) || !Number.isFinite(value.fetchedAt)) return null;
  return {
    source: str(value.source),
    fetchedAt: value.fetchedAt as number,
    satellites: value.satellites.filter((s): s is StoredSatellite => isRecord(s) && isRecord(s.elements)),
    ring: Array.isArray(value.ring)
      ? value.ring.filter((d): d is StoredCatalog['ring'][number] =>
        isRecord(d) && typeof d.day === 'string' && Array.isArray(d.elements))
      : [],
  };
}

function profiledElements(omm: unknown): OmmElements | null {
  if (!isRecord(omm)) return null;
  return matchSensorProfile(num(omm.NORAD_CAT_ID), str(omm.OBJECT_NAME)) ? toOmmElements(omm) : null;
}

function emptyCatalog(): ListImagingSatellitesResponse {
  return {
    inventoryVersion: SENSOR_INVENTORY_VERSION,
    profiles: PROFILES,
    satellites: [],
    ring: [],
    fetchedAt: 0,
    source: '',
    stale: true,
  };
}

/** Re-matches a stored catalog against the current sensor inventory; stale when empty or older than the health limit. */
export function toCatalogResponse(value: unknown, nowMs: number): ListImagingSatellitesResponse {
  const catalog = asStoredCatalog(value);
  if (!catalog) return emptyCatalog();
  const satellites: ImagingSatellite[] = [];
  for (const stored of catalog.satellites) {
    const elements = toOmmElements(stored.elements);
    const profile = matchSensorProfile(elements.noradCatId, elements.objectName);
    if (profile) satellites.push({ noradId: elements.noradCatId, name: elements.objectName, profileId: profile.id, elements });
  }
  const ring: CatalogDay[] = catalog.ring.map((day) => ({
    day: day.day,
    fetchedAt: num(day.fetchedAt),
    elements: day.elements.map(profiledElements).filter((e): e is OmmElements => e !== null),
  }));
  return {
    inventoryVersion: SENSOR_INVENTORY_VERSION,
    profiles: PROFILES,
    satellites,
    ring,
    fetchedAt: catalog.fetchedAt,
    source: catalog.source,
    stale: satellites.length === 0 || nowMs - catalog.fetchedAt > MAX_AGE_MS,
  };
}

async function loadCatalog(): Promise<ListImagingSatellitesResponse> {
  const read = await readCachedJson(ORBITAL_CATALOG_KEY, true);
  if (read.status === 'error') {
    const message = read.error instanceof Error ? read.error.message : String(read.error);
    console.warn(`[orbital-catalog] ${ORBITAL_CATALOG_KEY} read failed: ${message}`);
  }
  if (read.status !== 'hit') return emptyCatalog();
  const now = Date.now();
  const response = toCatalogResponse(read.value, now);
  if (!response.stale && response.fetchedAt <= now) {
    catalogL1 = { response, expiresAt: Math.min(now + CATALOG_L1_TTL_MS, response.fetchedAt + MAX_AGE_MS) };
  }
  return response;
}

function getCatalog(): Promise<ListImagingSatellitesResponse> {
  if (catalogL1 && Date.now() < catalogL1.expiresAt) return Promise.resolve(catalogL1.response);
  catalogL1 = undefined;
  inFlight ??= loadCatalog().finally(() => { inFlight = undefined; });
  return inFlight;
}

/** One sensor family of the catalog: its profile, its satellites and their ring elements. */
function narrowToProfile(catalog: ListImagingSatellitesResponse, profileId: string): ListImagingSatellitesResponse {
  const satellites = catalog.satellites.filter((s) => s.profileId === profileId);
  const noradIds = new Set(satellites.map((s) => s.noradId));
  return {
    ...catalog,
    profiles: catalog.profiles.filter((p) => p.id === profileId),
    satellites,
    ring: satellites.length === 0 ? []
      : catalog.ring.map((day) => ({ ...day, elements: day.elements.filter((e) => noradIds.has(e.noradCatId)) })),
  };
}

/** Serves the seeded imaging catalog; a missing or unreadable key yields an uncached empty stale catalog. */
export async function listImagingSatellites(
  ctx: ServerContext,
  req: ListImagingSatellitesRequest,
): Promise<ListImagingSatellitesResponse> {
  const catalog = await getCatalog();
  const only = req.profileId ? narrowToProfile(catalog, req.profileId) : catalog;
  // Copy mutable fields for each caller, including callers awaiting the same read.
  const response = {
    ...only,
    profiles: only.profiles.map((p) => ({ ...p, sources: [...p.sources] })),
    satellites: only.satellites.map((s) => ({ ...s, elements: s.elements && { ...s.elements } })),
    ring: only.ring.map((day) => ({ ...day, elements: day.elements.map((e) => ({ ...e })) })),
    // A read can cross the freshness limit while this caller waits.
    stale: catalog.stale || Date.now() - catalog.fetchedAt > MAX_AGE_MS,
  };
  // An empty catalog must not sit in the CDN for the slow tier's hour after the seeder recovers.
  return catalog.satellites.length === 0 ? markNoStoreFallbackResponse(ctx.request, response) : response;
}

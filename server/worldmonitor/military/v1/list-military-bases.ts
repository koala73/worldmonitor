import type {
  ServerContext,
  ListMilitaryBasesRequest,
  ListMilitaryBasesResponse,
  MilitaryBaseEntry,
  MilitaryBaseCluster,
} from '../../../../src/generated/server/worldmonitor/military/v1/service_server';

import filterParamContracts from '../../../../shared/openapi-filter-param-contracts.json';
import {
  getCachedJson,
  setCachedJson,
  getHashFieldsBatch,
  runRedisPipeline,
  getKeyPrefix,
  type RedisPipelineCommand,
} from '../../../_shared/redis';
import { unwrapEnvelope } from '../../../_shared/seed-envelope.js';
import { markNoCacheResponse, setResponseHeader } from '../../../_shared/response-headers';
import { getUsageScope } from '../../../_shared/usage';
// @ts-expect-error — JS module, no declaration file
import { captureSilentError } from '../../../../api/_sentry-edge.js';

const VALID_TYPES = new Set(filterParamContracts.militaryBaseTypes);
const VALID_KINDS = new Set(filterParamContracts.militaryBaseKinds);
const COUNTRY_RE = /^[A-Z]{2}$/;

// Keep active-version L1 well below the seeder's 30s post-publish cleanup grace
// (scripts/seed-military-bases.mjs::GRACE_PERIOD_MS) and retry live on empty views.
const ACTIVE_VERSION_L1_TTL_MS = 10_000;
const BBOX_RESULT_L1_TTL_MS = 30_000;
const BBOX_RESULT_L1_MAX_SLOTS = 128;
// Cap per-slot and total retained entries so anonymous callers cannot pin
// megabytes of unclustered zoom>=8 whole-world snapshots in an Edge isolate.
const BBOX_RESULT_L1_MAX_ENTRIES = 500;
const BBOX_RESULT_L1_MAX_TOTAL_ENTRIES = 8_000;
const BASE_META_L1_MAX_ENTRIES = 5_000;
const BASE_META_L1_MAX_VERSIONS = 2;
const BBOX_REDIS_TTL_SECONDS = 3_600;

interface ActiveVersionSlot {
  version: string;
  rawKeys: boolean;
  expiresAt: number;
}
interface BboxL1Slot {
  value: ListMilitaryBasesResponse;
  entryCount: number;
  expiresAt: number;
}
let activeVersionL1: ActiveVersionSlot | null = null;
let activeVersionInFlight: Promise<{ version: string; rawKeys: boolean } | null> | null = null;
const bboxResultL1 = new Map<string, BboxL1Slot>();
let bboxResultL1TotalEntries = 0;
const bboxInFlight = new Map<string, Promise<ListMilitaryBasesResponse | null>>();
const baseMetaL1ByVersion = new Map<string, Map<string, Record<string, unknown>>>();

function isMilitaryBasesL1Enabled(): boolean {
  if (process.env.WM_TEST_ENABLE_L1_CACHE === '1') return true;
  return !process.env.NODE_TEST_CONTEXT && !process.env.VITEST;
}

async function resolveActiveBasesVersion(
  forceRefresh = false,
): Promise<{ version: string; rawKeys: boolean; fromL1: boolean } | null> {
  const l1Enabled = isMilitaryBasesL1Enabled();
  if (!forceRefresh && l1Enabled && activeVersionL1 && activeVersionL1.expiresAt > Date.now()) {
    return { version: activeVersionL1.version, rawKeys: activeVersionL1.rawKeys, fromL1: true };
  }
  if (!forceRefresh && l1Enabled && activeVersionInFlight) {
    const inflight = await activeVersionInFlight;
    return inflight ? { ...inflight, fromL1: false } : null;
  }

  const load = (async () => {
    let activeVersion = await getCachedJson('military:bases:active') as string | null;
    let rawKeys = false;
    if (!activeVersion) {
      activeVersion = await getCachedJson('military:bases:active', true) as string | null;
      rawKeys = true;
    }
    if (!activeVersion) {
      if (l1Enabled) activeVersionL1 = null;
      return null;
    }
    const resolved = { version: String(activeVersion), rawKeys };
    if (l1Enabled) {
      activeVersionL1 = { ...resolved, expiresAt: Date.now() + ACTIVE_VERSION_L1_TTL_MS };
    }
    return resolved;
  })();

  if (!l1Enabled || forceRefresh) {
    const fresh = await load;
    return fresh ? { ...fresh, fromL1: false } : null;
  }
  activeVersionInFlight = load;
  try {
    const fresh = await load;
    return fresh ? { ...fresh, fromL1: false } : null;
  } finally {
    if (activeVersionInFlight === load) activeVersionInFlight = null;
  }
}

function deleteBboxResultL1(cacheKey: string): void {
  const existing = bboxResultL1.get(cacheKey);
  if (!existing) return;
  bboxResultL1.delete(cacheKey);
  bboxResultL1TotalEntries = Math.max(0, bboxResultL1TotalEntries - existing.entryCount);
}

function readBboxResultL1(cacheKey: string): ListMilitaryBasesResponse | null {
  if (!isMilitaryBasesL1Enabled()) return null;
  const hit = bboxResultL1.get(cacheKey);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    deleteBboxResultL1(cacheKey);
    return null;
  }
  bboxResultL1.delete(cacheKey);
  bboxResultL1.set(cacheKey, hit);
  return hit.value;
}

function writeBboxResultL1(cacheKey: string, value: ListMilitaryBasesResponse): void {
  if (!isMilitaryBasesL1Enabled()) return;
  const entryCount = value.bases.length + value.clusters.length;
  if (entryCount > BBOX_RESULT_L1_MAX_ENTRIES) {
    deleteBboxResultL1(cacheKey);
    return;
  }
  deleteBboxResultL1(cacheKey);
  bboxResultL1.set(cacheKey, {
    value,
    entryCount,
    expiresAt: Date.now() + BBOX_RESULT_L1_TTL_MS,
  });
  bboxResultL1TotalEntries += entryCount;

  while (
    bboxResultL1.size > BBOX_RESULT_L1_MAX_SLOTS ||
    bboxResultL1TotalEntries > BBOX_RESULT_L1_MAX_TOTAL_ENTRIES
  ) {
    const oldest = bboxResultL1.keys().next();
    if (oldest.done) break;
    deleteBboxResultL1(oldest.value);
  }
}

function scheduleBackgroundWrite(promise: Promise<unknown>): void {
  const bg = promise.catch(() => {});
  const ctx = getUsageScope()?.ctx;
  if (ctx) {
    try {
      ctx.waitUntil(bg);
      return;
    } catch {
      // Fall through to detached promise if waitUntil rejects outside request lifecycle.
    }
  }
  void bg;
}

function getVersionMetaMap(version: string): Map<string, Record<string, unknown>> {
  let versionMap = baseMetaL1ByVersion.get(version);
  if (versionMap) {
    baseMetaL1ByVersion.delete(version);
    baseMetaL1ByVersion.set(version, versionMap);
    return versionMap;
  }
  versionMap = new Map<string, Record<string, unknown>>();
  baseMetaL1ByVersion.set(version, versionMap);
  while (baseMetaL1ByVersion.size > BASE_META_L1_MAX_VERSIONS) {
    const oldest = baseMetaL1ByVersion.keys().next();
    if (oldest.done) break;
    baseMetaL1ByVersion.delete(oldest.value);
  }
  return versionMap;
}

async function resolveBaseMetaMap(
  version: string,
  metaKey: string,
  allIds: string[],
  rawKeys: boolean,
): Promise<Map<string, Record<string, unknown>>> {
  const l1Enabled = isMilitaryBasesL1Enabled();
  // Capture the version-scoped map BEFORE awaiting Redis so a concurrent
  // publish cannot cause an in-flight old-version read to leak rows into the
  // new version's cache.
  const versionMap = l1Enabled ? getVersionMetaMap(version) : null;
  const resolved = new Map<string, Record<string, unknown>>();
  const missing: string[] = [];
  for (const id of allIds) {
    const cached = versionMap ? versionMap.get(id) : undefined;
    if (cached) {
      resolved.set(id, cached);
    } else {
      missing.push(id);
    }
  }
  if (missing.length > 0) {
    const fetched = await getHashFieldsBatch(metaKey, missing, rawKeys);
    for (const id of missing) {
      const raw = fetched.get(id);
      if (!raw) continue;
      let meta: Record<string, unknown>;
      try { meta = JSON.parse(raw); } catch { continue; }
      resolved.set(id, meta);
      if (versionMap) {
        if (versionMap.size >= BASE_META_L1_MAX_ENTRIES) {
          const oldest = versionMap.keys().next();
          if (!oldest.done) versionMap.delete(oldest.value);
        }
        versionMap.set(id, meta);
      }
    }
  }
  return resolved;
}

export function __resetMilitaryBasesL1ForTests(): void {
  activeVersionL1 = null;
  activeVersionInFlight = null;
  bboxResultL1.clear();
  bboxResultL1TotalEntries = 0;
  bboxInFlight.clear();
  baseMetaL1ByVersion.clear();
}

const quantize = (v: number, step: number, upper = false) => (upper ? Math.ceil(v / step) : Math.floor(v / step)) * step;
const MAX_FILTER_LENGTH = 20;

function normalizeOptionalFilter(
  value: string | undefined,
  transform: (input: string) => string,
): string {
  if (!value) return '';
  return transform(value).trim().slice(0, MAX_FILTER_LENGTH);
}

function getBboxGridStep(zoom: number): number {
  if (zoom < 5) return 5;
  if (zoom <= 7) return 1;
  return 0.5;
}

function haversineDistKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function bboxDimensionsKm(
  swLat: number, swLon: number, neLat: number, neLon: number,
): { centerLat: number; centerLon: number; widthKm: number; heightKm: number } {
  const centerLat = (swLat + neLat) / 2;
  const centerLon = (swLon + neLon) / 2;
  const heightKm = haversineDistKm(swLat, centerLon, neLat, centerLon);
  const widthKm = haversineDistKm(centerLat, swLon, centerLat, neLon);
  return { centerLat, centerLon, widthKm: Math.max(widthKm, 1), heightKm: Math.max(heightKm, 1) };
}

function getGeoSearchCap(zoom: number): number {
  if (zoom < 5) return 2000;
  if (zoom <= 7) return 5000;
  return 10000;
}

function getClusterCellSize(zoom: number): number {
  if (zoom < 4) return 5;
  if (zoom < 6) return 2;
  if (zoom < 8) return 0.5;
  return 0;
}

function clusterBases(
  bases: MilitaryBaseEntry[], cellSize: number,
): { entries: MilitaryBaseEntry[]; clusters: MilitaryBaseCluster[] } {
  if (cellSize === 0 || bases.length <= 200) return { entries: bases, clusters: [] };

  const cells = new Map<string, MilitaryBaseEntry[]>();
  for (const b of bases) {
    const ck = `${Math.floor(b.latitude / cellSize)}:${Math.floor(b.longitude / cellSize)}`;
    let arr = cells.get(ck);
    if (!arr) { arr = []; cells.set(ck, arr); }
    arr.push(b);
  }

  const entries: MilitaryBaseEntry[] = [];
  const clusters: MilitaryBaseCluster[] = [];

  for (const group of cells.values()) {
    if (group.length === 1) {
      entries.push(group[0]!);
      continue;
    }
    let latSum = 0, lonSum = 0;
    const typeCounts = new Map<string, number>();
    for (const b of group) {
      latSum += b.latitude;
      lonSum += b.longitude;
      typeCounts.set(b.type, (typeCounts.get(b.type) || 0) + 1);
    }
    let dominantType = 'other';
    let maxCount = 0;
    for (const [t, c] of typeCounts) {
      if (c > maxCount) { maxCount = c; dominantType = t; }
    }
    clusters.push({
      latitude: latSum / group.length,
      longitude: lonSum / group.length,
      count: group.length,
      dominantType,
      expansionZoom: cellSize >= 2 ? 6 : cellSize >= 0.5 ? 8 : 10,
    });
  }

  return { entries, clusters };
}

export async function listMilitaryBases(
  ctx: ServerContext,
  req: ListMilitaryBasesRequest,
): Promise<ListMilitaryBasesResponse> {
  try {
    const empty: ListMilitaryBasesResponse = { bases: [], clusters: [], totalInView: 0, truncated: false };

    if (!req.neLat && !req.neLon && !req.swLat && !req.swLon) return empty;

    const zoom = Math.max(0, Math.min(22, req.zoom || 3));
    const gridStep = getBboxGridStep(zoom);
    const swLat = quantize(Math.max(-90, Math.min(90, req.swLat)), gridStep);
    const neLat = quantize(Math.max(-90, Math.min(90, req.neLat)), gridStep, true);
    const swLon = quantize(Math.max(-180, Math.min(180, req.swLon)), gridStep);
    const neLon = quantize(Math.max(-180, Math.min(180, req.neLon)), gridStep, true);

    const typeFilter = normalizeOptionalFilter(req.type, v => v.toLowerCase());
    const kindFilter = normalizeOptionalFilter(req.kind, v => v.toLowerCase());
    const countryFilter = normalizeOptionalFilter(req.country, v => v.toUpperCase());

    if (typeFilter && !VALID_TYPES.has(typeFilter)) return empty;
    if (kindFilter && !VALID_KINDS.has(kindFilter)) return empty;
    if (countryFilter && !COUNTRY_RE.test(countryFilter)) return empty;

    const active = await resolveActiveBasesVersion();
    if (!active) {
      markNoCacheResponse(ctx.request);
      setResponseHeader(ctx.request, 'X-Bases-Debug', 'no-active-version');
      console.warn('military:bases:active key missing — run seed script');
      return empty;
    }

    const qBB = [swLat, swLon, neLat, neLon].join(':');
    const queryVersion = async (
      versionInfo: { version: string; rawKeys: boolean; fromL1: boolean },
      allowVersionRetry: boolean,
    ): Promise<ListMilitaryBasesResponse | null> => {
      const { version: v, rawKeys, fromL1 } = versionInfo;
      setResponseHeader(ctx.request, 'X-Bases-Debug', `v=${v},raw=${rawKeys}`);
      const geoKey = `military:bases:geo:${v}`;
      const metaKey = `military:bases:meta:${v}`;
      const cacheKey = `military:bases:v2:${qBB}:${zoom}:${typeFilter}:${kindFilter}:${countryFilter}:${v}`;

      const l1Hit = readBboxResultL1(cacheKey);
      if (l1Hit) return l1Hit;

      const executeLookup = async (): Promise<
        | { kind: 'result'; value: ListMilitaryBasesResponse; cacheable: boolean }
        | { kind: 'retry'; next: { version: string; rawKeys: boolean; fromL1: boolean } }
        | { kind: 'missing-active' }
      > => {
        const antimeridian = swLon > neLon;
        const cap = getGeoSearchCap(zoom);
        const prefix = getKeyPrefix();
        const prefixedCacheKey = prefix ? `${prefix}${cacheKey}` : cacheKey;
        const finalGeoKey = rawKeys || !prefix ? geoKey : `${prefix}${geoKey}`;

        // Combine the bbox cache lookup and GEOSEARCH into one Redis pipeline
        // round-trip so cold bboxes skip an entire sequential network RTT.
        const commands: RedisPipelineCommand[] = [['GET', prefixedCacheKey]];
        if (antimeridian) {
          const dims1 = bboxDimensionsKm(swLat, swLon, neLat, 180);
          const dims2 = bboxDimensionsKm(swLat, -180, neLat, neLon);
          commands.push(
            ['GEOSEARCH', finalGeoKey, 'FROMLONLAT', String(dims1.centerLon), String(dims1.centerLat), 'BYBOX', String(dims1.widthKm), String(dims1.heightKm), 'km', 'ASC', 'COUNT', String(cap)],
            ['GEOSEARCH', finalGeoKey, 'FROMLONLAT', String(dims2.centerLon), String(dims2.centerLat), 'BYBOX', String(dims2.widthKm), String(dims2.heightKm), 'km', 'ASC', 'COUNT', String(cap)],
          );
        } else {
          const dims = bboxDimensionsKm(swLat, swLon, neLat, neLon);
          commands.push(
            ['GEOSEARCH', finalGeoKey, 'FROMLONLAT', String(dims.centerLon), String(dims.centerLat), 'BYBOX', String(dims.widthKm), String(dims.heightKm), 'km', 'ASC', 'COUNT', String(cap)],
          );
        }

        const pipeResults = await runRedisPipeline(commands, true);
        const rawCached = pipeResults[0]?.result;
        if (typeof rawCached === 'string' && rawCached.length > 0) {
          try {
            const parsed = unwrapEnvelope(JSON.parse(rawCached)).data as ListMilitaryBasesResponse | null;
            if (parsed && typeof parsed === 'object' && Array.isArray(parsed.bases)) {
              return { kind: 'result', value: parsed, cacheable: true };
            }
          } catch {
            // Fall through to GEOSEARCH results on malformed cached entry.
          }
        }

        let allIds: string[];
        if (antimeridian) {
          const ids1 = Array.isArray(pipeResults[1]?.result) ? (pipeResults[1]!.result as unknown[]).filter((x): x is string => typeof x === 'string') : [];
          const ids2 = Array.isArray(pipeResults[2]?.result) ? (pipeResults[2]!.result as unknown[]).filter((x): x is string => typeof x === 'string') : [];
          const seen = new Set<string>();
          allIds = [];
          for (const id of [...ids1, ...ids2]) {
            if (!seen.has(id)) { seen.add(id); allIds.push(id); }
          }
        } else {
          const rawIds = pipeResults[1]?.result;
          allIds = Array.isArray(rawIds) ? rawIds.filter((x): x is string => typeof x === 'string') : [];
        }

        const truncated = allIds.length >= cap;
        if (allIds.length === 0) {
          // If the active version came from L1 and GEOSEARCH returned nothing,
          // the seeder may have published a new version and cleaned up the old
          // geo key. Re-read military:bases:active before caching an empty view.
          if (allowVersionRetry && fromL1) {
            const refreshed = await resolveActiveBasesVersion(true);
            if (!refreshed) return { kind: 'missing-active' };
            if (refreshed.version !== v || refreshed.rawKeys !== rawKeys) {
              return { kind: 'retry', next: refreshed };
            }
          }
          const computed: ListMilitaryBasesResponse = { bases: [], clusters: [], totalInView: 0, truncated: false };
          scheduleBackgroundWrite(setCachedJson(cacheKey, computed, BBOX_REDIS_TTL_SECONDS));
          return { kind: 'result', value: computed, cacheable: true };
        }

        const metaMap = await resolveBaseMetaMap(v, metaKey, allIds, rawKeys);
        const bases: MilitaryBaseEntry[] = [];

        for (const id of allIds) {
          const meta = metaMap.get(id);
          if (!meta) continue;

          const tier = (meta.tier as number) || 2;
          if (zoom < 5 && tier > 1) continue;
          if (zoom >= 5 && zoom < 8 && tier > 2) continue;

          if (typeFilter && meta.type !== typeFilter) continue;
          if (kindFilter && meta.kind !== kindFilter) continue;
          if (countryFilter && meta.countryIso2 !== countryFilter) continue;

          bases.push({
            id: String(meta.id || id),
            name: String(meta.name || ''),
            latitude: Number(meta.lat) || 0,
            longitude: Number(meta.lon) || 0,
            kind: String(meta.kind || ''),
            countryIso2: String(meta.countryIso2 || ''),
            type: String(meta.type || 'other'),
            tier,
            catAirforce: Boolean(meta.catAirforce),
            catNaval: Boolean(meta.catNaval),
            catNuclear: Boolean(meta.catNuclear),
            catSpace: Boolean(meta.catSpace),
            catTraining: Boolean(meta.catTraining),
            branch: String(meta.branch || ''),
            status: String(meta.status || ''),
          });
        }

        const cellSize = getClusterCellSize(zoom);
        const { entries, clusters } = clusterBases(bases, cellSize);

        const computed: ListMilitaryBasesResponse = {
          bases: entries,
          clusters,
          totalInView: bases.length,
          truncated,
        };
        scheduleBackgroundWrite(setCachedJson(cacheKey, computed, BBOX_REDIS_TTL_SECONDS));
        return { kind: 'result', value: computed, cacheable: true };
      };

      let pending = bboxInFlight.get(cacheKey);
      let retryNext: { version: string; rawKeys: boolean; fromL1: boolean } | null = null;
      let missingActive = false;
      if (!pending) {
        pending = (async (): Promise<ListMilitaryBasesResponse | null> => {
          const outcome = await executeLookup();
          if (outcome.kind === 'retry') {
            retryNext = outcome.next;
            return null;
          }
          if (outcome.kind === 'missing-active') {
            missingActive = true;
            return null;
          }
          return outcome.value;
        })().finally(() => {
          bboxInFlight.delete(cacheKey);
        });
        bboxInFlight.set(cacheKey, pending);
      }

      const result = await pending;
      if (retryNext) return queryVersion(retryNext, false);
      if (missingActive) {
        setResponseHeader(ctx.request, 'X-Bases-Debug', 'no-active-version');
        return null;
      }
      if (!result) return null;
      writeBboxResultL1(cacheKey, result);
      return result;
    };

    const result = await queryVersion(active, true);
    if (!result) {
      markNoCacheResponse(ctx.request);
      return empty;
    }
    return result;
  } catch (err) {
    markNoCacheResponse(ctx.request);
    // Fixed marker only: exception text can carry internals (cache-key names
    // from the shared-cache backoff error). The detail goes to the server log.
    console.error('[military-bases] listMilitaryBases failed:', err instanceof Error ? err.message : String(err));
    captureSilentError(err, { tags: { route: 'military/list-military-bases', step: 'handler-catch' } });
    setResponseHeader(ctx.request, 'X-Bases-Debug', 'error');
    return { bases: [], clusters: [], totalInView: 0, truncated: false };
  }
}

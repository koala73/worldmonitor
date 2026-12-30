import type { ListWebcamsRequest, ListWebcamsResponse, WebcamEntry, WebcamCluster, ServerContext } from '../../../../src/generated/server/worldmonitor/webcam/v1/service_server';
import { ValidationError } from '../../../../src/generated/server/worldmonitor/webcam/v1/service_server';
import { geoSearchByBoxStrict, getHashFieldsBatchStrict, getCachedJsonBatch, getKeyPrefix, runRedisPipeline } from '../../../_shared/redis';

import { readRequiredSeed, SeedUnavailableError } from '../../../_shared/required-seed';

const MAX_RESULTS = 2000;
const RESPONSE_CACHE_TTL = 3600; // 1 hour, per catalog tile

function getClusterCellSize(zoom: number): number {
  if (zoom < 3) return 8;
  if (zoom <= 4) return 5;
  if (zoom <= 6) return 2;
  if (zoom <= 8) return 0.5;
  return 0; // no clustering
}

function clusterWebcams(
  webcams: Array<{ webcamId: string; title: string; lat: number; lng: number; category: string; country: string }>,
  cellSize: number,
): { singles: WebcamEntry[]; clusters: WebcamCluster[] } {
  if (cellSize <= 0) {
    return {
      singles: webcams.map(w => ({
        webcamId: w.webcamId, title: w.title,
        lat: w.lat, lng: w.lng,
        category: w.category, country: w.country,
      })),
      clusters: [],
    };
  }

  const buckets = new Map<string, typeof webcams>();
  for (const w of webcams) {
    const key = `${Math.floor(w.lat / cellSize)}:${Math.floor(w.lng / cellSize)}`;
    let bucket = buckets.get(key);
    if (!bucket) { bucket = []; buckets.set(key, bucket); }
    bucket.push(w);
  }

  const singles: WebcamEntry[] = [];
  const clusters: WebcamCluster[] = [];

  for (const bucket of buckets.values()) {
    if (bucket.length === 1) {
      const w = bucket[0]!;
      singles.push({
        webcamId: w.webcamId, title: w.title,
        lat: w.lat, lng: w.lng,
        category: w.category, country: w.country,
      });
    } else {
      // Circular mean for longitude (antimeridian-safe)
      const toRad = Math.PI / 180;
      const toDeg = 180 / Math.PI;
      let sinSum = 0, cosSum = 0, latSum = 0;
      const catSet = new Set<string>();
      for (const w of bucket) {
        latSum += w.lat;
        sinSum += Math.sin(w.lng * toRad);
        cosSum += Math.cos(w.lng * toRad);
        catSet.add(w.category);
      }
      clusters.push({
        lat: latSum / bucket.length,
        lng: Math.atan2(sinSum, cosSum) * toDeg,
        count: bucket.length,
        categories: [...catSet],
      });
    }
  }

  return { singles, clusters };
}

export async function listWebcams(_ctx: ServerContext, req: ListWebcamsRequest): Promise<ListWebcamsResponse> {
  const values = {
    zoom: req.zoom ?? 3,
    boundW: req.boundW ?? -180,
    boundS: req.boundS ?? -90,
    boundE: req.boundE ?? 180,
    boundN: req.boundN ?? 90,
  };
  const violations = Object.entries(values)
    .filter(([, value]) => !Number.isFinite(value))
    .map(([field]) => ({ field, description: 'Must be a finite number' }));
  if (violations.length) throw new ValidationError(violations);

  // MapLibre supports zoom through 22. Preserve the existing <3 / <=4 / <=6
  // / <=8 clustering boundaries for fractional zoom values.
  const zoom = Math.max(0, Math.min(22,
    values.zoom < 3 ? Math.floor(values.zoom) : Math.ceil(values.zoom)));

  // Clamp before quantization: the global map still needs the full 360 x 180
  // degree box, but no query can exceed that globe-sized maximum. Bounds round
  // outward to whole degrees, so a viewport gets every camera at its edges.
  const qW = Math.floor(Math.max(-180, Math.min(180, values.boundW)));
  const qS = Math.floor(Math.max(-90, Math.min(90, values.boundS)));
  const qE = Math.ceil(Math.max(-180, Math.min(180, values.boundE)));
  const qN = Math.ceil(Math.max(-90, Math.min(90, values.boundN)));

  // Read active version
  const version = await readRequiredSeed('webcam:cameras:active', value =>
    typeof value === 'string' && value.length > 0 ? value
      : typeof value === 'number' && Number.isFinite(value) ? String(value) : undefined)
    .catch((error: unknown) => {
      lastBatch = undefined;
      throw error;
    });

  const geoKey = `webcam:cameras:geo:${version}`;
  const metaKey = `webcam:cameras:meta:${version}`;

  // S > N describes the same latitude band (the old query used |N - S|).
  const latLo = Math.min(qS, qN);
  const latHi = Math.max(qS, qN);
  // W > E crosses the antimeridian: two longitude ranges, each ordered and
  // capped on its own as the two GEOSEARCH calls were.
  const lonRanges: Array<[number, number]> = qW > qE ? [[qW, 180], [-180, qE]] : [[qW, qE]];

  try {
    const tiles = await readTiles(version, geoKey, metaKey, lonRanges, latLo, latHi);
    const centerLat = (latLo + latHi) / 2;
    const webcams: TileCamera[] = [];
    for (const [w, e] of lonRanges) {
      const centerLon = (w + e) / 2;
      const inRange = tiles.filter(c => c.lat >= latLo && c.lat <= latHi && c.lng >= w && c.lng <= e);
      // Nearest the viewport centre first, as GEOSEARCH ... ASC returned them;
      // the cluster popup shows the first 20.
      inRange.sort((a, b) => haversineKm(centerLat, centerLon, a.lat, a.lng) - haversineKm(centerLat, centerLon, b.lat, b.lng));
      webcams.push(...inRange.slice(0, MAX_RESULTS));
    }

    const cellSize = getClusterCellSize(zoom);
    const { singles, clusters } = clusterWebcams(webcams, cellSize);
    return { webcams: singles, clusters, totalInView: webcams.length };
  } catch {
    throw new SeedUnavailableError(geoKey);
  }
}

type TileCamera = { webcamId: string; title: string; lat: number; lng: number; category: string; country: string };

// The shared cache holds the seeded catalog split into fixed 30-degree tiles,
// never a caller's viewport: 12 x 6 = 72 entries per catalog version, together
// the size of the catalog once. The viewport filter, ordering and clustering
// run here, so no request parameter can mint a new cache entry.
const TILE_DEG = 30;
const TILE_COLS = 360 / TILE_DEG;
const TILE_ROWS = 180 / TILE_DEG;
// A rebuild reads the whole catalog. This is a safety ceiling far above the
// seeded catalog, not a sampling limit: reaching it fails the request uncached
// rather than caching a truncated catalog.
const CATALOG_MAX_CAMERAS = 20000;

// The seeder swaps the pointer instead of editing a version. Retain only the
// last tile batch, for at most a minute even if Redis evicts a tile early.
const SEED_TTL_MS = 24 * 60 * 60 * 1000;
type TileBatch = {
  prefix: string;
  version: string;
  expiresAt: number;
  tiles?: ReadonlyMap<string, TileCamera[]>;
};
let lastBatch: TileBatch | undefined;

function isTileCamera(value: unknown): value is TileCamera {
  if (!value || typeof value !== 'object') return false;
  const row = value as Partial<TileCamera>;
  return typeof row.webcamId === 'string' && row.webcamId.length > 0
    && typeof row.title === 'string' && typeof row.category === 'string' && typeof row.country === 'string'
    && typeof row.lat === 'number' && Math.abs(row.lat) <= 90
    && typeof row.lng === 'number' && Math.abs(row.lng) <= 180;
}

const tileCol = (lng: number) => Math.max(0, Math.min(TILE_COLS - 1, Math.floor((lng + 180) / TILE_DEG)));
const tileRow = (lat: number) => Math.max(0, Math.min(TILE_ROWS - 1, Math.floor((lat + 90) / TILE_DEG)));
const tileKey = (version: string, col: number, row: number) => `webcam:tile:${version}:${col}:${row}`;

async function readTiles(
  version: string,
  geoKey: string,
  metaKey: string,
  lonRanges: Array<[number, number]>,
  latLo: number,
  latHi: number,
): Promise<TileCamera[]> {
  const wanted = new Set<string>();
  for (const [w, e] of lonRanges) {
    for (let col = tileCol(w); col <= tileCol(e); col++) {
      for (let row = tileRow(latLo); row <= tileRow(latHi); row++) wanted.add(tileKey(version, col, row));
    }
  }

  const keys = [...wanted];
  const now = Date.now();
  const prefix = getKeyPrefix();
  const seededAt = Number(version);
  const expiresAt = Math.min(now + 60_000, seededAt + SEED_TTL_MS);
  const eligible = process.env.LOCAL_API_MODE !== 'tauri-sidecar'
    && /^\d{13}$/.test(version) && seededAt <= now && now < expiresAt;
  const prior = lastBatch;
  if (eligible && prior?.prefix === prefix && prior.version === version && now < prior.expiresAt) {
    const tiles = prior.tiles;
    if (tiles && keys.every(key => tiles.has(key))) return keys.flatMap(key => tiles.get(key)!);
  }

  // Replace before awaiting Redis. A late read cannot restore a batch after
  // another request observed a missing pointer, a version swap or a tile miss.
  const batch: TileBatch = { prefix, version, expiresAt };
  lastBatch = eligible ? batch : undefined;
  let readFailed = false;
  const cached = await getCachedJsonBatch(keys, false, () => { readFailed = true; });
  if (keys.every(key => Array.isArray(cached.get(key)))) {
    const rows = keys.flatMap(key => cached.get(key) as TileCamera[]);
    if (eligible && !readFailed && rows.length < CATALOG_MAX_CAMERAS && rows.every(isTileCamera)) {
      batch.tiles = cached as ReadonlyMap<string, TileCamera[]>;
    }
    return rows;
  }

  const tiles = await sharedBuildTiles(version, geoKey, metaKey);
  return keys.flatMap(key => tiles.get(key) ?? []);
}

// Concurrent misses in one instance share a single rebuild per catalog
// version. The entry is dropped when the rebuild settles, so it never serves
// as a cache and a failed rebuild is retried by the next request.
const rebuilds = new Map<string, Promise<Map<string, TileCamera[]>>>();

function sharedBuildTiles(version: string, geoKey: string, metaKey: string): Promise<Map<string, TileCamera[]>> {
  let rebuild = rebuilds.get(version);
  if (!rebuild) {
    rebuild = buildTiles(version, geoKey, metaKey).finally(() => rebuilds.delete(version));
    rebuilds.set(version, rebuild);
  }
  return rebuild;
}

/** Read the whole seeded catalog once and cache it as every tile, empty ones included. */
async function buildTiles(version: string, geoKey: string, metaKey: string): Promise<Map<string, TileCamera[]>> {
  const ids = await geoSearchByBoxStrict(geoKey, 0, 0, 360 * 111.32, 180 * 111.32, CATALOG_MAX_CAMERAS, true);
  if (ids.length >= CATALOG_MAX_CAMERAS) {
    // Distinguish a grown catalog from a dead seed; both surface as 503.
    console.error(`[webcam] catalog reached the ${CATALOG_MAX_CAMERAS}-camera tile ceiling; raise CATALOG_MAX_CAMERAS`);
    throw new Error('webcam catalog exceeds its ceiling');
  }
  if (ids.length === 0) {
    // The active pointer outlives the geo/meta keys by six hours. Redis
    // GEOSEARCH returns [] for a missing key as well as an empty catalog.
    const [seedKeys] = await runRedisPipeline([['EXISTS', geoKey, metaKey]], true);
    if (seedKeys?.error || seedKeys?.result !== 2) throw new SeedUnavailableError(geoKey);
  }

  const tiles = new Map<string, TileCamera[]>();
  for (let col = 0; col < TILE_COLS; col++) {
    for (let row = 0; row < TILE_ROWS; row++) tiles.set(tileKey(version, col, row), []);
  }
  const metaMap = await getHashFieldsBatchStrict(metaKey, ids, true);
  for (const id of ids) {
    const raw = metaMap.get(id);
    if (!raw) throw new SeedUnavailableError(metaKey);
    let meta: { title?: string; lat?: number; lng?: number; category?: string; country?: string };
    try { meta = JSON.parse(raw); } catch { throw new SeedUnavailableError(metaKey); }
    const camera: TileCamera = {
      webcamId: id,
      title: meta.title || '',
      lat: meta.lat || 0,
      lng: meta.lng || 0,
      category: meta.category || 'other',
      country: meta.country || '',
    };
    tiles.get(tileKey(version, tileCol(camera.lng), tileRow(camera.lat)))!.push(camera);
  }

  // One pipelined write. runRedisPipeline logs transport failures itself but
  // returns per-command errors (a full Redis rejects writes this way), so a
  // rejected write must be reported here; the cameras are still served.
  const writes = await runRedisPipeline([...tiles].map(([key, tile]) => ['SET', key, JSON.stringify(tile), 'EX', RESPONSE_CACHE_TTL]));
  const rejected = writes.filter(write => write?.error);
  if (rejected.length) console.warn(`[webcam] tile cache write rejected for ${rejected.length}/${tiles.size} tiles: ${rejected[0]!.error}`);
  return tiles;
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(a)));
}

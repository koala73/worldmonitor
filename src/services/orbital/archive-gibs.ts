import type { GeoPoint } from '../../../shared/orbital/pass-geometry.js';
import { defaultFetch, requestArchive, type ArchiveFailure, type ArchiveId, type ArchiveReply, type ArchiveRequestOptions, type ArchiveResult, type FetchLike } from './archive-result';
import { cropBox, gibsSnapshotUrl, type CropBox } from './crop-url';
import type { PassWindow } from './pass-query';
import { BoundedCache, shareWork, type SharedWork } from './request-cache';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const GIBS_DOMAINS_URL = 'https://gibs.earthdata.nasa.gov/wmts/epsg4326/best/1.0.0';
/** How far back to look for the newest geostationary frame. */
export const GEOSTATIONARY_LOOKBACK_MS = 6 * HOUR_MS;
const MAX_TIME_STEPS = 2_000;

export interface TimeRange {
  startMs: number;
  endMs: number;
  stepMs: number;
}

/** One image-per-day global layer, shown in its own row and never counted as a pass's image. No days means the source is unavailable. */
export interface DailyMosaicRow {
  kind: 'daily-mosaic';
  archive: ArchiveId;
  source: string;
  layer: string;
  noradId: number;
  /** Image URLs carry the point: paint them through `loadArchiveImage`, never straight into `img.src`. */
  days: Array<{ date: string; imageUrl: string | null }>;
  /** Where the point sits in each day's crop; the centre when absent. */
  pointInCrop?: CropPosition;
}

/** The newest full-disk frame of a geostationary satellite that sees the point. */
export interface GeostationaryRow {
  kind: 'geostationary';
  archive: ArchiveId;
  source: string;
  layer: string;
  noradId: number;
  cadenceMinutes: number | null;
  latest: GeostationaryFrame | null;
}

export interface GeostationaryFrame {
  time: string;
  /** Carries the point: paint it through `loadArchiveImage`, never straight into `img.src`. */
  imageUrl: string | null;
  /** Earlier advertised frames, newest first, for when the archive cannot yet serve `imageUrl`. */
  fallbacks: Array<{ time: string; imageUrl: string }>;
}

const isoSecond = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`;

/** Archives can advertise a frame before they serve it, so the newest frame carries earlier ones as fallbacks. */
export const FRAME_FALLBACKS = 2;

export function latestFrame(times: readonly number[], imageUrl: (time: string) => string | null): GeostationaryFrame | null {
  const latestMs = times[times.length - 1];
  if (latestMs === undefined) return null;
  const fallbacks = times.slice(-1 - FRAME_FALLBACKS, -1).reverse().flatMap((ms) => {
    const time = isoSecond(ms);
    const url = imageUrl(time);
    return url ? [{ time, imageUrl: url }] : [];
  });
  return { time: isoSecond(latestMs), imageUrl: imageUrl(isoSecond(latestMs)), fallbacks };
}

/** Earlier days a daily mosaic tile steps back through when a day has no data at the point. */
export const MOSAIC_FALLBACK_DAYS = 3;

/** GIBS paints areas with no data yet (not imaged, not processed, or a swath gap) as black JPEG pixels. */
const NO_DATA_LEVEL = 12;
const NO_DATA_SHARE = 0.9;

/** Where the point sits in a crop, as fractions of its width from the west edge and height from the north edge. */
export interface CropPosition {
  x: number;
  y: number;
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

/** The point's position in its crop, which is off-centre where the crop slides inside a pole or the antimeridian. */
export function pointInCrop(point: GeoPoint, box: CropBox): CropPosition {
  return {
    x: box.east > box.west ? clamp01((point.lon - box.west) / (box.east - box.west)) : 0.5,
    y: box.north > box.south ? clamp01((box.north - point.lat) / (box.north - box.south)) : 0.5,
  };
}

/** Bounds of a window a quarter of `size` wide around `at`, kept inside the crop. */
function windowAround(at: number, size: number): [number, number] {
  const span = Math.max(1, Math.ceil(size / 4));
  const start = Math.min(Math.max(Math.round(at * size - span / 2), 0), size - span);
  return [start, start + span];
}

/** Whether an RGBA crop has no data around the point, which is at `at` (the centre unless the crop slid). */
export function hasNoDataAtPoint(rgba: ArrayLike<number>, width: number, height: number, at: CropPosition = { x: 0.5, y: 0.5 }): boolean {
  const [x0, x1] = windowAround(at.x, width);
  const [y0, y1] = windowAround(at.y, height);
  let empty = 0;
  let total = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 4;
      total++;
      if (rgba[i + 3]! < 16 || Math.max(rgba[i]!, rgba[i + 1]!, rgba[i + 2]!) <= NO_DATA_LEVEL) empty++;
    }
  }
  return total > 0 && empty / total >= NO_DATA_SHARE;
}

interface GibsLayer {
  source: string;
  layer: string;
  matrixSet: string;
  noradId: number;
}

export const GIBS_DAILY_MOSAICS: readonly GibsLayer[] = [
  { source: 'MODIS Terra', layer: 'MODIS_Terra_CorrectedReflectance_TrueColor', matrixSet: '250m', noradId: 25994 },
  { source: 'MODIS Aqua', layer: 'MODIS_Aqua_CorrectedReflectance_TrueColor', matrixSet: '250m', noradId: 27424 },
  { source: 'VIIRS Suomi NPP', layer: 'VIIRS_SNPP_CorrectedReflectance_TrueColor', matrixSet: '250m', noradId: 37849 },
  { source: 'VIIRS NOAA-20', layer: 'VIIRS_NOAA20_CorrectedReflectance_TrueColor', matrixSet: '250m', noradId: 43013 },
];

/** `subLonDeg`: the satellite's nominal equatorial longitude, which decides what its disk can see. */
export const GIBS_GEOSTATIONARY: readonly (GibsLayer & { subLonDeg: number })[] = [
  { source: 'GOES-East', layer: 'GOES-East_ABI_GeoColor', matrixSet: '1km', noradId: 60133, subLonDeg: -75.2 },
  { source: 'GOES-West', layer: 'GOES-West_ABI_GeoColor', matrixSet: '1km', noradId: 51850, subLonDeg: -137.2 },
  { source: 'Himawari-9', layer: 'Himawari_AHI_Band3_Red_Visible_1km', matrixSet: '1km', noradId: 41836, subLonDeg: 140.7 },
];

function periodMs(period: string): number | null {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(period);
  if (!m) return null;
  const ms = (+(m[1] ?? 0)) * DAY_MS + (+(m[2] ?? 0)) * HOUR_MS + (+(m[3] ?? 0)) * 60_000 + (+(m[4] ?? 0)) * 1000;
  return ms > 0 ? ms : null;
}

/** Parses OGC time extents such as `2026-11-06/2026-11-13/P1D,2026-11-14T00:00:00Z/...`. */
export function parseTimeDomain(text: string): TimeRange[] {
  return text.split(',').flatMap((part) => {
    const [start, end, period] = part.trim().split('/');
    const startMs = Date.parse(start ?? '');
    const endMs = Date.parse(end ?? '');
    const stepMs = periodMs(period ?? '');
    return Number.isFinite(startMs) && Number.isFinite(endMs) && stepMs !== null && endMs >= startMs ? [{ startMs, endMs, stepMs }] : [];
  });
}

/** Every time step of `ranges` inside [fromMs, toMs]. */
export function timesWithin(ranges: TimeRange[], fromMs: number, toMs: number): number[] {
  const times: number[] = [];
  for (const { startMs, endMs, stepMs } of ranges) {
    const first = startMs + Math.max(0, Math.ceil((fromMs - startMs) / stepMs)) * stepMs;
    for (let t = first; t <= Math.min(endMs, toMs) && times.length < MAX_TIME_STEPS; t += stepMs) times.push(t);
  }
  return times.sort((a, b) => a - b);
}

const startOfUtcDay = (ms: number) => Math.floor(ms / DAY_MS) * DAY_MS;
const isoDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function fetchDomain(url: string, options: ArchiveRequestOptions): Promise<ArchiveReply<TimeRange[]>> {
  return requestArchive('nasa-gibs', url, {}, options, async (response) => {
    const domain = /<Domain>([^<]*)<\/Domain>/.exec(await response.text());
    if (!domain) throw new TypeError('no time domain');
    return parseTimeDomain(domain[1]!);
  });
}

/** A day still being processed can gain data; a day before today rarely changes. */
const DOMAIN_FRESH_MS = 5 * 60_000;
const PAST_DOMAIN_FRESH_MS = 6 * HOUR_MS;
const domainCaches = new WeakMap<FetchLike, BoundedCache<SharedWork<ArchiveReply<TimeRange[]>>>>();

/**
 * Daily time domains by layer and days, shared across fire dots and lookups in
 * this tab. The URL names only the layer and the days, never a point. Failures
 * are never kept, and one consumer aborting never cancels another's request.
 */
async function dailyDomain(url: string, options: ArchiveRequestOptions): Promise<ArchiveReply<TimeRange[]>> {
  const transport = options.fetch ?? defaultFetch;
  let cache = domainCaches.get(transport);
  if (!cache) domainCaches.set(transport, cache = new BoundedCache(64));
  const nowMs = Date.now();
  let work = cache.get(url, nowMs);
  if (!work || work.abandoned) {
    const { fetch, timeoutMs } = options;
    const created = shareWork((signal) => fetchDomain(url, { fetch, timeoutMs, signal }));
    const lastDay = Date.parse(url.slice(-14, -4));
    const past = Number.isFinite(lastDay) && lastDay + DAY_MS <= startOfUtcDay(nowMs);
    const owner = cache;
    owner.set(url, created, nowMs + (past ? PAST_DOMAIN_FRESH_MS : DOMAIN_FRESH_MS));
    const forget = () => owner.delete(url, created);
    created.done.then((reply) => { if (!reply.ok) forget(); }, forget);
    work = created;
  }
  return work.join(options.signal, () => ({ ok: false as const, failure: { archive: 'nasa-gibs' as const, reason: 'aborted' as const } }));
}

/** Asks GIBS which times a layer has, for the whole globe, so the request carries no point. */
export type LayerTimes =
  | { ok: true; times: number[]; stepMs: number | null }
  | { ok: false; failure: ArchiveFailure };

async function layerTimes(layer: GibsLayer, fromMs: number, toMs: number, daily: boolean, options: ArchiveRequestOptions): Promise<LayerTimes> {
  const fmt = daily ? isoDate : isoSecond;
  const url = `${GIBS_DOMAINS_URL}/${layer.layer}/default/${layer.matrixSet}/all/${fmt(fromMs)}--${fmt(toMs)}.xml`;
  const reply = daily ? await dailyDomain(url, options) : await fetchDomain(url, options);
  if (!reply.ok) return { ok: false, failure: { ...reply.failure, source: layer.source } };
  const ranges = reply.value;
  return { ok: true, times: timesWithin(ranges, daily ? startOfUtcDay(fromMs) : fromMs, toMs), stepMs: ranges[ranges.length - 1]?.stepMs ?? null };
}

/** Every failed layer, so a source that did not answer still keeps its row. */
export function layerFailures(answers: LayerTimes[]): ArchiveFailure[] {
  return answers.flatMap((answer) => (answer.ok ? [] : [answer.failure]));
}

export interface FrameQuery extends ArchiveRequestOptions {
  point: GeoPoint;
  window: PassWindow;
  nowMs: number;
  box?: CropBox;
}

export async function searchGibsDailyMosaics(query: FrameQuery & { noradIds?: ReadonlySet<number> }): Promise<ArchiveResult<DailyMosaicRow>> {
  const box = query.box ?? cropBox(query.point);
  const toMs = Math.min(query.window.endMs, query.nowMs);
  const layers = query.noradIds ? GIBS_DAILY_MOSAICS.filter((layer) => query.noradIds!.has(layer.noradId)) : GIBS_DAILY_MOSAICS;
  const answers = await Promise.all(layers.map((layer) => layerTimes(layer, query.window.startMs, toMs, true, query)));
  const failures = layerFailures(answers);
  const items = layers.map((layer, i): DailyMosaicRow => {
    const answer = answers[i]!;
    const days = (answer.ok ? answer.times : []).map((t) => isoDate(t)).reverse().map((date) => ({ date, imageUrl: gibsSnapshotUrl(layer.layer, date, box) }));
    return { kind: 'daily-mosaic', archive: 'nasa-gibs', source: layer.source, layer: layer.layer, noradId: layer.noradId, days, pointInCrop: pointInCrop(query.point, box) };
  });
  return { status: 'ok', archive: 'nasa-gibs', items, failures };
}

/** Frames for the geostationary satellites the pass computation found in view of the point. */
export async function searchGibsGeostationary(query: FrameQuery & { visibleNoradIds: ReadonlySet<number> }): Promise<ArchiveResult<GeostationaryRow>> {
  const layers = GIBS_GEOSTATIONARY.filter((layer) => query.visibleNoradIds.has(layer.noradId));
  const box = query.box ?? cropBox(query.point);
  const fromMs = query.nowMs - GEOSTATIONARY_LOOKBACK_MS;
  const answers = await Promise.all(layers.map((layer) => layerTimes(layer, fromMs, query.nowMs, false, query)));
  const failures = layerFailures(answers);
  const items = layers.map((layer, i): GeostationaryRow => {
    const answer = answers[i]!;
    return {
      kind: 'geostationary',
      archive: 'nasa-gibs',
      source: layer.source,
      layer: layer.layer,
      noradId: layer.noradId,
      cadenceMinutes: !answer.ok || answer.stepMs === null ? null : answer.stepMs / 60_000,
      latest: answer.ok ? latestFrame(answer.times, (time) => gibsSnapshotUrl(layer.layer, time, box)) : null,
    };
  });
  return { status: 'ok', archive: 'nasa-gibs', items, failures };
}

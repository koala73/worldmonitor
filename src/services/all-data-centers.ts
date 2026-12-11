import { staticAssetUrl } from '@/config/static-asset-url';

/**
 * Every data center we have a location for, from the committed extract at `/data/data-centers.json`
 * (built by `scripts/build-data-centers.mjs`). It merges two datasets:
 *
 *  - OpenStreetMap data centres, under the ODbL 1.0 (credit and licence link required).
 *  - The PNNL Global Data Center Environmental Footprint dataset (CC BY 4.0), whose locations and
 *    IT power come from 451 Research by S&P Global, reprinted with permission on condition that they
 *    stay free: never move this file or layer behind Pro, the paid API, or the MCP tools.
 *    The S&P notice below must accompany every 451 Research value shown.
 *
 * The file is ~660 KB, so it is fetched only when the layer is first enabled and never ships in a JS
 * chunk. The promise is cached; a failed load is not.
 */

export const DATA_CENTERS_URL = '/data/data-centers.json';
export const OSM_ATTRIBUTION = '© OpenStreetMap contributors';
export const OSM_COPYRIGHT_URL = 'https://www.openstreetmap.org/copyright';
export const SP_REPRINT_NOTICE =
  'Locations and IT power: 451 Research by S&P Global. Copyright © 2026 S&P Global and/or its Affiliates. All Rights Reserved. Reprinted with permission of S&P Global.';
export const PNNL_DATASET_URL = 'https://doi.org/10.5281/zenodo.23955405';

const OSM_ID_RE = /^([nwr])(\d{1,15})$/;
const OSM_TYPE_PATH = { n: 'node', w: 'way', r: 'relation' } as const;
const LOAD_TIMEOUT_MS = 30_000;

export interface DataCenterPoint {
  /** OSM element id with a type prefix (n = node, w = way, r = relation); `p<n>` for a dot that exists only in the 451 Research data. */
  id: string;
  source: 'osm' | '451';
  lat: number;
  lon: number;
  /** Empty when the mapper gave no name, and always empty for a 451-only dot. */
  name: string;
  /** Empty when the mapper gave no operator, and always empty for a 451-only dot. */
  operator: string;
  /** Set for 451-only dots. */
  country: string;
  /** Summed 451 Research IT power in MW of the facilities at this dot, or null when the archive has none. */
  itPowerMW: number | null;
}

export interface DataCenterDataset {
  features: DataCenterPoint[];
}

/** The openstreetmap.org page of an OSM dot, or null when the id is not a `n`/`w`/`r` + digits id. */
export function osmElementUrl(id: string): string | null {
  const match = OSM_ID_RE.exec(id);
  if (!match) return null;
  return `https://www.openstreetmap.org/${OSM_TYPE_PATH[match[1] as keyof typeof OSM_TYPE_PATH]}/${match[2]}`;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function validCoords(lat: unknown, lon: unknown): lat is number {
  return typeof lat === 'number' && typeof lon === 'number'
    && Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
}

function power(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Parses the extract. Bad rows are dropped; the rest of the file still loads. */
export function parseDataCenters(raw: unknown): DataCenterDataset {
  if (!raw || typeof raw !== 'object') throw new Error('data centers: payload is not an object');
  const doc = raw as Record<string, unknown>;
  if (!Array.isArray(doc.features)) throw new Error('data centers: features is not an array');

  const features: DataCenterPoint[] = [];
  for (const row of doc.features) {
    if (!Array.isArray(row)) continue;
    const [id, lat, lon, name, operator, itPowerMW] = row as unknown[];
    if (typeof id !== 'string' || !OSM_ID_RE.test(id) || !validCoords(lat, lon)) continue;
    features.push({ id, source: 'osm', lat, lon: lon as number, name: text(name), operator: text(operator), country: '', itPowerMW: power(itPowerMW) });
  }

  const own = (doc.facilities451 as { features?: unknown } | undefined)?.features;
  if (Array.isArray(own)) {
    own.forEach((row, index) => {
      if (!Array.isArray(row)) return;
      const [lat, lon, country, itPowerMW] = row as unknown[];
      if (!validCoords(lat, lon)) return;
      features.push({ id: `p${index}`, source: '451', lat, lon: lon as number, name: '', operator: '', country: text(country), itPowerMW: power(itPowerMW) });
    });
  }

  return { features };
}

let loadPromise: Promise<DataCenterDataset> | null = null;

export function loadAllDataCenters(): Promise<DataCenterDataset> {
  if (loadPromise) return loadPromise;
  const attempt = (async () => {
    const response = await fetch(staticAssetUrl(DATA_CENTERS_URL), {
      signal: AbortSignal.timeout(LOAD_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`data centers: HTTP ${response.status}`);
    return parseDataCenters(await response.json());
  })();
  loadPromise = attempt;
  // A failed load must not be cached, or one flaky request disables the layer until reload.
  attempt.catch(() => { if (loadPromise === attempt) loadPromise = null; });
  return attempt;
}

/** Test seam: forget the cached load. */
export function resetDataCentersForTest(): void {
  loadPromise = null;
}

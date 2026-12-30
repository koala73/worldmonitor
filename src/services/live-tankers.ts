// Live Tankers service — fetches per-vessel position reports for AIS ship
// type 80-89 (tanker class) inside chokepoint bounding boxes. Powers the
// LiveTankersLayer on the Energy Atlas map.
//
// Per the parity-push plan U8 (docs/plans/2026-04-25-003-feat-energy-parity-pushup-plan.md):
// - Sources bbox centroids from `src/config/chokepoint-registry.ts`
//   (NOT `server/.../_chokepoint-ids.ts` — that file strips lat/lon).
// - One getVesselSnapshot call per chokepoint, ±2° box around centroid.
// - In-memory cache, 60s TTL per chokepoint key.
// - On per-zone failure, returns the last successful response for up to
//   MAX_STALE_MS (one outage doesn't blank the whole layer, and a lost AIS feed
//   doesn't leave old positions on a live map).
//
// The handler-side cache (server/worldmonitor/maritime/v1/get-vessel-snapshot.ts)
// also caches by quantized bbox + tankers flag at 60s TTL, and the gateway
// 'live' tier (server/gateway.ts) sets s-maxage=60 so concurrent identical
// requests across users get absorbed at the CDN. This three-layer cache
// (CDN → handler → service) means the per-tab 6-call/min worst case scales
// sub-linearly with the user count.

import { CHOKEPOINT_REGISTRY, type ChokepointRegistryEntry } from '@/config/chokepoint-registry';
import { getRpcBaseUrl } from '@/services/rpc-client';

import type { SnapshotCandidateReport } from '@/generated/client/worldmonitor/maritime/v1/service_client';
import { MaritimeServiceClient } from '@/services/generated-rpc-clients';
import { recordAisSources } from '@/services/maritime/ais-sources';

const client = new MaritimeServiceClient(getRpcBaseUrl(), {
  fetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args),
});

// ±2° box around each chokepoint centroid. Tuned in the implementation
// section of plan U8 — Hormuz traffic at peak transit is ~50-150 vessels
// in this box, well below the server-side 200/zone cap. Implementer should
// adjust if a specific zone (e.g. Malacca, much busier) consistently fills
// the cap.
const BBOX_HALF_DEGREES = 2;

// Cache TTL must match the gateway 'live' tier's s-maxage (60s). Going
// shorter wastes CDN cache hits; going longer breaks the freshness contract.
const CACHE_TTL_MS = 60_000;
const MAX_STALE_MS = 10 * 60_000;

// Default chokepoints whose live tankers we render. Energy-relevant subset
// of the full chokepoint registry — global trade hubs that aren't oil/gas
// chokepoints (e.g. Strait of Dover, English Channel) are skipped.
const DEFAULT_CHOKEPOINT_IDS = new Set<string>([
  'hormuz_strait',
  'suez',
  'bab_el_mandeb',
  'malacca_strait',
  'panama',
  'bosphorus', // Turkish Straits per CHOKEPOINT_REGISTRY canonical id
]);

interface CacheSlot {
  data: SnapshotCandidateReport[];
  fetchedAt: number;
  /** Upstream snapshot timestamp, so server + client stale windows do not compound. */
  dataAt: number;
  /** Monotonic fetch sequence so a slow older request cannot overwrite a newer slot. */
  seq: number;
}

const cache = new Map<string, CacheSlot>();
let latestTankerFetchSeq = 0;

// Read the clock at the point of use: a slow fetch can outlast the limit.
const isServable = (slot: CacheSlot): boolean => Date.now() - slot.dataAt < MAX_STALE_MS;

export interface ChokepointTankers {
  chokepoint: ChokepointRegistryEntry;
  tankers: SnapshotCandidateReport[];
  /** True when this zone's last fetch failed and we're serving stale data. */
  stale: boolean;
}

function getDefaultChokepoints(): ChokepointRegistryEntry[] {
  return CHOKEPOINT_REGISTRY.filter((c) => DEFAULT_CHOKEPOINT_IDS.has(c.id));
}

function bboxFor(c: ChokepointRegistryEntry): {
  swLat: number; swLon: number; neLat: number; neLon: number;
} {
  return {
    swLat: c.lat - BBOX_HALF_DEGREES,
    swLon: c.lon - BBOX_HALF_DEGREES,
    neLat: c.lat + BBOX_HALF_DEGREES,
    neLon: c.lon + BBOX_HALF_DEGREES,
  };
}

async function fetchOne(
  c: ChokepointRegistryEntry,
  signal?: AbortSignal,
): Promise<{ tankers: SnapshotCandidateReport[]; dataAt: number; sources?: string[] }> {
  const bbox = bboxFor(c);
  const resp = await client.getVesselSnapshot(
    {
      ...bbox,
      includeCandidates: false,
      includeTankers: true,
    },
    { signal },
  );
  // An API key or tester cookie gets no ship positions. Its empty list says
  // nothing about how many tankers there are, so the zone fails instead.
  if (resp.positionsWithheld) throw new Error('Ship positions are withheld from this caller');
  // An unavailable snapshot is not a zone without tankers.
  if (!resp.dataAvailable || !resp.snapshot) throw new Error('AIS snapshot unavailable');
  const now = Date.now();
  const rawAt = Number.isFinite(resp.snapshot.snapshotAt) && resp.snapshot.snapshotAt > 0
    ? resp.snapshot.snapshotAt
    : Number.isFinite(resp.fetchedAt) && resp.fetchedAt > 0
      ? resp.fetchedAt
      : now;
  const dataAt = Math.min(rawAt, now);
  if (now - dataAt >= MAX_STALE_MS) throw new Error('AIS snapshot stale');
  return {
    tankers: resp.snapshot.tankerReports,
    dataAt,
    sources: resp.snapshot.status?.sources,
  };
}

/**
 * Fetch tanker positions for a set of chokepoints, returning per-zone
 * results. Failed zones return their last successful data with `stale: true`
 * until it is MAX_STALE_MS old. After that, or if a zone has never succeeded,
 * the zone is omitted from the return value.
 *
 * @param chokepoints - chokepoints to query. Defaults to the energy-relevant
 *                      subset (Hormuz, Suez, Bab el-Mandeb, Malacca, Panama,
 *                      Turkish Straits) when omitted.
 * @param options.signal - AbortSignal to cancel in-flight RPC calls when
 *                      the caller's context tears down (layer toggled off,
 *                      map destroyed, newer refresh started). Without this,
 *                      a slow older refresh can race-write stale data after
 *                      a newer one already populated the layer state.
 */
export async function fetchLiveTankers(
  chokepoints?: ChokepointRegistryEntry[],
  options: { signal?: AbortSignal } = {},
): Promise<ChokepointTankers[]> {
  const targets = chokepoints ?? getDefaultChokepoints();
  const now = Date.now();
  const { signal } = options;
  const fetchSeq = ++latestTankerFetchSeq;
  const observedSources: string[] = [];
  let sawDefinedSources = false;

  const results = await Promise.allSettled(
    targets.map(async (c) => {
      const slot = cache.get(c.id);
      if (slot && now - slot.fetchedAt < CACHE_TTL_MS && isServable(slot)) {
        return { chokepoint: c, tankers: slot.data, stale: false };
      }
      // Bail early if already aborted before the per-zone fetch starts —
      // saves a wasted RPC + cache write when the caller has moved on.
      if (signal?.aborted) {
        if (slot && isServable(slot)) return { chokepoint: c, tankers: slot.data, stale: true };
        throw new DOMException('aborted before fetch', 'AbortError');
      }
      try {
        const { tankers, dataAt, sources } = await fetchOne(c, signal);
        // Re-check abort after the fetch resolves: prevents a slow
        // resolver from clobbering cache after the caller cancelled.
        if (signal?.aborted) {
          if (slot && isServable(slot)) return { chokepoint: c, tankers: slot.data, stale: true };
          throw new DOMException('aborted after fetch', 'AbortError');
        }
        if (sources !== undefined) {
          sawDefinedSources = true;
          for (const s of sources) {
            if (s && !observedSources.includes(s)) observedSources.push(s);
          }
        }
        const completedAt = Date.now();
        const currentSlot = cache.get(c.id);
        if (!currentSlot || fetchSeq > currentSlot.seq) {
          cache.set(c.id, { data: tankers, fetchedAt: completedAt, dataAt, seq: fetchSeq });
        }
        return { chokepoint: c, tankers, stale: false };
      } catch (err) {
        // Per-zone failure: serve last-known data if any. The layer
        // continues rendering even if one chokepoint's relay is flaky.
        if (slot && isServable(slot)) {
          return { chokepoint: c, tankers: slot.data, stale: true };
        }
        throw err; // no usable last-known data → drop this zone
      }
    }),
  );

  // Publish observed feeds once per refresh so concurrent chokepoint calls
  // cannot race or overwrite newer refreshes with stale sources.
  if (sawDefinedSources && !signal?.aborted && fetchSeq === latestTankerFetchSeq) {
    recordAisSources(observedSources);
  }

  return results
    .filter((r): r is PromiseFulfilledResult<ChokepointTankers> => r.status === 'fulfilled')
    .map((r) => r.value);
}

// Internal exports for test coverage; not part of the public surface.
export const _internal = {
  bboxFor,
  getDefaultChokepoints,
  CACHE_TTL_MS,
  BBOX_HALF_DEGREES,
};

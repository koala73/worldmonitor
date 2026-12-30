import type {
  ServerContext,
  ListAcledEventsRequest,
  ListAcledEventsResponse,
} from '../../../../src/generated/server/worldmonitor/conflict/v1/service_server';

import { getCachedJson, getCachedRawString, REDIS_OP_TIMEOUT_MS, runRedisPipeline } from '../../../_shared/redis';
import { unwrapEnvelope, type SeedMeta } from '../../../_shared/seed-envelope';
import { normalizeCountryToIso2 } from '../../../_shared/country-normalize';
import { markNoStoreFallbackResponse } from '../../../_shared/response-headers';

const REDIS_CACHE_KEY = 'conflict:acled:v1';
/** The seeded snapshot (seed-conflict-intel.mjs): ACLED rows, or GDELT fallback rows when ACLED has no credentials. */
export const ACLED_SEED_KEY = `${REDIS_CACHE_KEY}:all:0:0`;
export const ACLED_DEFAULT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
// Railway seeds ACLED on a 15–60 min cadence; a 30s isolate L1 cache avoids
// re-downloading and re-parsing the ~1.5 MB global blob on every request while
// keeping freshness well within the seed interval.
const ACLED_L1_TTL_MS = 30_000;
const PROBE_BYTES = 1024;
const PUBLICATION_VERSION = /^acled-hapi-pizzint:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface AcledSeedIndex {
  events: ListAcledEventsResponse['events'];
  pagination: ListAcledEventsResponse['pagination'];
  byIso2: Map<string, ListAcledEventsResponse['events']>;
  byRawCountry: Map<string, ListAcledEventsResponse['events']>;
  expiresAt: number;
  prefix?: { value: string; byteLength: number };
}

let acledSeedL1: AcledSeedIndex | null = null;
let acledSeedInFlight: Promise<AcledSeedIndex | null> | null = null;

function isAcledL1Enabled(): boolean {
  if (process.env.WM_TEST_ENABLE_L1_CACHE === '1') return true;
  return !process.env.NODE_TEST_CONTEXT && !process.env.VITEST;
}

function buildAcledSeedIndex(seeded: ListAcledEventsResponse, expiresAt: number): AcledSeedIndex {
  // GDELT fallback rows in this seed have no coordinates and cannot be mapped by this RPC.
  const events: ListAcledEventsResponse['events'] = [];
  const byIso2 = new Map<string, ListAcledEventsResponse['events']>();
  const byRawCountry = new Map<string, ListAcledEventsResponse['events']>();
  for (const event of seeded.events) {
    if (
      !event.location
      || !Number.isFinite(event.location.latitude) || Math.abs(event.location.latitude) > 90
      || !Number.isFinite(event.location.longitude) || Math.abs(event.location.longitude) > 180
    ) {
      continue;
    }
    events.push(event);
    let rawList = byRawCountry.get(event.country);
    if (!rawList) {
      rawList = [];
      byRawCountry.set(event.country, rawList);
    }
    rawList.push(event);
    const iso2 = acledCountryCode(event.country);
    if (iso2 !== null) {
      let isoList = byIso2.get(iso2);
      if (!isoList) {
        isoList = [];
        byIso2.set(iso2, isoList);
      }
      isoList.push(event);
    }
  }
  return { events, pagination: seeded.pagination, byIso2, byRawCountry, expiresAt };
}

// Match the writer's entire canonical header, including the per-publication UUID.
// A clock or the old constant sourceVersion alone cannot identify the stored data.
function publicationPrefix(raw: string, seed: SeedMeta | null, count: number): AcledSeedIndex['prefix'] {
  if (raw.length <= PROBE_BYTES || !seed || !Number.isSafeInteger(seed.fetchedAt) || seed.fetchedAt <= 0
    || seed.recordCount !== count || count === 0 || seed.state !== 'OK' || seed.schemaVersion !== 1
    || typeof seed.sourceVersion !== 'string' || !PUBLICATION_VERSION.test(seed.sourceVersion)) return;
  const { fetchedAt, recordCount, sourceVersion, schemaVersion, state } = seed;
  const header = JSON.stringify({ fetchedAt, recordCount, sourceVersion, schemaVersion, state });
  if (!raw.startsWith(`{"_seed":${header},"data":{"events":[`)) return;
  // encodeInto stops before a split character. REST JSON and TextDecoder can
  // replace incomplete UTF-8 differently. Copy only the complete prefix.
  const bytes = new Uint8Array(PROBE_BYTES);
  const { written } = new TextEncoder().encodeInto(raw, bytes);
  return { value: new TextDecoder().decode(bytes.subarray(0, written)), byteLength: written };
}

async function refreshAcledIndex(previous: AcledSeedIndex | null): Promise<AcledSeedIndex | null> {
  if (process.env.LOCAL_API_MODE === 'tauri-sidecar') {
    const seeded = await getCachedJson(ACLED_SEED_KEY, true) as ListAcledEventsResponse | null;
    return seeded ? buildAcledSeedIndex(seeded, Date.now() + ACLED_L1_TTL_MS) : null;
  }

  let raw: string | null;
  // Reserve at least three quarters of the original read budget for a full GET.
  const probeMs = Math.min(250, Math.floor(REDIS_OP_TIMEOUT_MS / 4));
  if (previous?.prefix && probeMs > 0) {
    const deadline = performance.now() + REDIS_OP_TIMEOUT_MS;
    const probe = await runRedisPipeline([['GETRANGE', ACLED_SEED_KEY, 0, previous.prefix.byteLength - 1]], true, probeMs);
    const remaining = deadline - performance.now();
    if (remaining <= 0) return null;
    if (probe.length === 1 && !probe[0]?.error && probe[0]?.result === previous.prefix.value) {
      previous.expiresAt = Date.now() + ACLED_L1_TTL_MS;
      return previous;
    }
    const full = await runRedisPipeline([['GET', ACLED_SEED_KEY]], true, remaining);
    if (full.length !== 1 || full[0]?.error || typeof full[0]?.result !== 'string') return null;
    raw = full[0].result;
  } else {
    raw = await getCachedRawString(ACLED_SEED_KEY);
  }
  if (!raw) return null;
  const { _seed, data } = unwrapEnvelope(JSON.parse(raw));
  const seeded = data as ListAcledEventsResponse | null;
  if (!Array.isArray(seeded?.events)) return null;
  const index = buildAcledSeedIndex(seeded, Date.now() + ACLED_L1_TTL_MS);
  index.prefix = publicationPrefix(raw, _seed, seeded.events.length);
  return index;
}

async function loadAcledSeedIndex(): Promise<AcledSeedIndex | null> {
  const l1Enabled = isAcledL1Enabled();
  if (l1Enabled && acledSeedL1 && acledSeedL1.expiresAt > Date.now()) {
    return acledSeedL1;
  }
  if (l1Enabled && acledSeedInFlight) return acledSeedInFlight;

  const load = refreshAcledIndex(l1Enabled ? acledSeedL1 : null);
  if (!l1Enabled) return load;
  acledSeedL1 = null;
  acledSeedInFlight = load;
  try {
    acledSeedL1 = await load;
    return acledSeedL1;
  } finally {
    if (acledSeedInFlight === load) acledSeedInFlight = null;
  }
}

export function __resetAcledL1ForTests(): void {
  acledSeedL1 = null;
  acledSeedInFlight = null;
}

interface AcledEventWindow {
  startMs: number;
  endMs: number;
}

export function resolveAcledEventWindow(
  req: Pick<ListAcledEventsRequest, 'start' | 'end'>,
  now = Date.now(),
): AcledEventWindow {
  return {
    startMs: req.start > 0 ? req.start : Math.floor((now - ACLED_DEFAULT_WINDOW_MS) / 86_400_000) * 86_400_000,
    endMs: req.end > 0 ? req.end : now,
  };
}

export function acledCountryCode(country: string): string | null {
  // ACLED omits "the" in the DRC name used by the shared gazetteer.
  return normalizeCountryToIso2(country)
    ?? (country.trim().toLowerCase() === 'democratic republic of congo' ? 'CD' : null);
}

// Railway owns ACLED fetching. Caller filters never create cache entries or live requests.
export async function listAcledEvents(
  ctx: ServerContext,
  req: ListAcledEventsRequest,
): Promise<ListAcledEventsResponse> {
  try {
    const indexed = await loadAcledSeedIndex();
    if (indexed) {
      let events = indexed.events;
      if (req.country || req.start !== 0 || req.end !== 0) {
        const window = resolveAcledEventWindow(req);
        if (req.country) {
          const country = acledCountryCode(req.country);
          if (country !== null) {
            // If req.country resolves to an ISO2, an event matches iff its ISO2 matches
            // OR its raw event.country equals req.country (which also resolves to the same ISO2).
            events = indexed.byIso2.get(country) ?? [];
          } else {
            events = indexed.byRawCountry.get(req.country) ?? [];
          }
        }
        events = events.filter(event => event.occurredAt >= window.startMs && event.occurredAt <= window.endMs);
      }
      return { events, pagination: indexed.pagination };
    }
  } catch {
    // A failed seed read retains the empty RPC contract, without caching the outage.
  }
  return markNoStoreFallbackResponse(ctx.request, { events: [], pagination: undefined });
}

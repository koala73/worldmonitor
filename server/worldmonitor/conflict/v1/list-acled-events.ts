import type {
  ServerContext,
  ListAcledEventsRequest,
  ListAcledEventsResponse,
} from '../../../../src/generated/server/worldmonitor/conflict/v1/service_server';

import { getCachedJson } from '../../../_shared/redis';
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

interface AcledSeedIndex {
  events: ListAcledEventsResponse['events'];
  pagination: ListAcledEventsResponse['pagination'];
  byIso2: Map<string, ListAcledEventsResponse['events']>;
  byRawCountry: Map<string, ListAcledEventsResponse['events']>;
  expiresAt: number;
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

async function loadAcledSeedIndex(): Promise<AcledSeedIndex | null> {
  const l1Enabled = isAcledL1Enabled();
  if (l1Enabled && acledSeedL1 && acledSeedL1.expiresAt > Date.now()) {
    return acledSeedL1;
  }
  if (l1Enabled && acledSeedInFlight) return acledSeedInFlight;

  const load = (async (): Promise<AcledSeedIndex | null> => {
    const seeded = await getCachedJson(ACLED_SEED_KEY, true) as ListAcledEventsResponse | null;
    if (!seeded) return null;
    const index = buildAcledSeedIndex(seeded, Date.now() + ACLED_L1_TTL_MS);
    if (l1Enabled) acledSeedL1 = index;
    return index;
  })();

  if (!l1Enabled) return load;
  acledSeedInFlight = load;
  try {
    return await load;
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

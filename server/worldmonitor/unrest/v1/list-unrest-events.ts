/**
 * ListUnrestEvents RPC -- reads seeded unrest data from Railway seed cache.
 * All external ACLED/GDELT API calls happen in seed-unrest.mjs on Railway.
 */

import type {
  ServerContext,
  ListUnrestEventsRequest,
  ListUnrestEventsResponse,
  UnrestEvent,
} from '../../../../src/generated/server/worldmonitor/unrest/v1/service_server';

import { sortBySeverityAndRecency } from './_shared';
import { readRequiredSeed } from '../../../_shared/required-seed';
import { resolveCountryCode } from '../../../../shared/country-code-resolve';

const SEED_CACHE_KEY = 'unrest:events:v1';
const UNREST_L1_TTL_MS = 30_000;

interface UnrestSeedIndex {
  sortedEvents: UnrestEvent[];
  byIso2: Map<string, UnrestEvent[]>;
  expiresAt: number;
}

let unrestSeedL1: UnrestSeedIndex | null = null;
let unrestSeedInFlight: Promise<UnrestSeedIndex> | null = null;

function isUnrestL1Enabled(): boolean {
  if (process.env.WM_TEST_ENABLE_L1_CACHE === '1') return true;
  return !process.env.NODE_TEST_CONTEXT && !process.env.VITEST;
}

function buildUnrestSeedIndex(events: UnrestEvent[], expiresAt: number): UnrestSeedIndex {
  // Pre-sort once per cached snapshot: filtering by country/time preserves this exact order.
  const sortedEvents = sortBySeverityAndRecency(events);
  const byIso2 = new Map<string, UnrestEvent[]>();
  for (const event of sortedEvents) {
    const iso2 = resolveCountryCode(event.country);
    if (!iso2) continue;
    let bucket = byIso2.get(iso2);
    if (!bucket) {
      bucket = [];
      byIso2.set(iso2, bucket);
    }
    bucket.push(event);
  }
  return { sortedEvents, byIso2, expiresAt };
}

async function loadUnrestSeedIndex(): Promise<UnrestSeedIndex> {
  const l1Enabled = isUnrestL1Enabled();
  if (l1Enabled && unrestSeedL1 && unrestSeedL1.expiresAt > Date.now()) {
    return unrestSeedL1;
  }
  if (l1Enabled && unrestSeedInFlight) return unrestSeedInFlight;

  const load = (async (): Promise<UnrestSeedIndex> => {
    const seedData = await readRequiredSeed(SEED_CACHE_KEY, decodeUnrestSeed);
    const index = buildUnrestSeedIndex(seedData.events, Date.now() + UNREST_L1_TTL_MS);
    if (l1Enabled) unrestSeedL1 = index;
    return index;
  })();

  if (!l1Enabled) return load;
  unrestSeedInFlight = load;
  try {
    return await load;
  } finally {
    if (unrestSeedInFlight === load) unrestSeedInFlight = null;
  }
}

export function __resetUnrestL1ForTests(): void {
  unrestSeedL1 = null;
  unrestSeedInFlight = null;
}

function isSeedUnrestEvent(value: unknown): value is UnrestEvent {
  if (!value || typeof value !== 'object') return false;
  const event = value as Record<string, unknown>;
  const location = event.location;
  return typeof event.id === 'string'
    && typeof event.title === 'string'
    && typeof event.summary === 'string'
    && typeof event.city === 'string'
    && typeof event.country === 'string'
    && typeof event.region === 'string'
    && typeof event.eventType === 'string'
    && typeof event.severity === 'string'
    && typeof event.sourceType === 'string'
    && typeof event.confidence === 'string'
    && typeof event.occurredAt === 'number'
    && Number.isFinite(event.occurredAt)
    && typeof event.fatalities === 'number'
    && Number.isFinite(event.fatalities)
    && Array.isArray(event.sources) && event.sources.every((source) => typeof source === 'string')
    && Array.isArray(event.tags) && event.tags.every((tag) => typeof tag === 'string')
    && Array.isArray(event.actors) && event.actors.every((actor) => typeof actor === 'string')
    && Array.isArray(event.sourceUrls) && event.sourceUrls.every((url) => typeof url === 'string')
    && (location === undefined || (
      typeof location === 'object'
      && location !== null
      && Number.isFinite((location as { latitude?: unknown }).latitude)
      && Number.isFinite((location as { longitude?: unknown }).longitude)
    ));
}

/**
 * One malformed event (the seeder writes an unparseable ACLED date as
 * occurredAt: null) must not take down the whole feed: drop it and serve the
 * rest. A seed that is missing, not an array, or has no usable event left out
 * of a non-empty array is unavailable, not a confirmed empty feed.
 */
function decodeUnrestSeed(value: unknown): ListUnrestEventsResponse | undefined {
  const data = value as { events?: unknown } | null;
  if (!data || !Array.isArray(data.events)) return undefined;
  const events = data.events.filter(isSeedUnrestEvent).map((event) => {
    if (event.sourceType !== 'UNREST_SOURCE_TYPE_GDELT') return event;
    return {
      ...event,
      eventType: 'UNREST_EVENT_TYPE_UNSPECIFIED' as const,
      severity: 'SEVERITY_LEVEL_UNSPECIFIED' as const,
      confidence: 'CONFIDENCE_LEVEL_LOW' as const,
      summary: 'Unverified media signal. This location is mentioned in unrest-related articles; a local event is not verified.',
    };
  });
  if (data.events.length > 0 && events.length === 0) return undefined;
  return { events, clusters: [], pagination: undefined };
}

export async function listUnrestEvents(
  _ctx: ServerContext,
  req: ListUnrestEventsRequest,
): Promise<ListUnrestEventsResponse> {
  const indexed = await loadUnrestSeedIndex();
  let filtered = indexed.sortedEvents;
  if (req.country) {
    const country = resolveCountryCode(req.country);
    filtered = country ? (indexed.byIso2.get(country) ?? []) : [];
  }
  if (req.start > 0) {
    filtered = filtered.filter((e) => e.occurredAt >= req.start);
  }
  if (req.end > 0) {
    filtered = filtered.filter((e) => e.occurredAt <= req.end);
  }
  return { events: filtered, clusters: [], pagination: undefined };
}

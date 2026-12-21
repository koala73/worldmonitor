import type {
  ServerContext,
  ListUcdpEventsRequest,
  ListUcdpEventsResponse,
  UcdpViolenceEvent,
} from '../../../../src/generated/server/worldmonitor/conflict/v1/service_server';
import { getCachedJson } from '../../../_shared/redis';
import { markNoStoreFallbackResponse } from '../../../_shared/response-headers';
import { resolveCountryCode } from '../../../../shared/country-code-resolve';

const CACHE_KEY = 'conflict:ucdp-events:v1';
const UCDP_L1_TTL_MS = 30_000;

interface UcdpSeedIndex {
  events: UcdpViolenceEvent[];
  candidateVersion: string;
  byIso2: Map<string, UcdpViolenceEvent[]>;
  expiresAt: number;
}

let ucdpSeedL1: UcdpSeedIndex | null = null;
let ucdpSeedInFlight: Promise<UcdpSeedIndex | null> | null = null;

function isUcdpL1Enabled(): boolean {
  if (process.env.WM_TEST_ENABLE_L1_CACHE === '1') return true;
  return !process.env.NODE_TEST_CONTEXT && !process.env.VITEST;
}

function buildUcdpSeedIndex(
  raw: { events: UcdpViolenceEvent[]; candidateVersion?: string | null },
  expiresAt: number,
): UcdpSeedIndex {
  const byIso2 = new Map<string, UcdpViolenceEvent[]>();
  for (const e of raw.events) {
    const iso2 = resolveCountryCode(e.country);
    if (!iso2) continue;
    let bucket = byIso2.get(iso2);
    if (!bucket) {
      bucket = [];
      byIso2.set(iso2, bucket);
    }
    bucket.push(e);
  }
  return {
    events: raw.events,
    candidateVersion: raw.candidateVersion ?? '',
    byIso2,
    expiresAt,
  };
}

async function loadUcdpSeedIndex(): Promise<UcdpSeedIndex | null> {
  const l1Enabled = isUcdpL1Enabled();
  if (l1Enabled && ucdpSeedL1 && ucdpSeedL1.expiresAt > Date.now()) {
    return ucdpSeedL1;
  }
  if (l1Enabled && ucdpSeedInFlight) return ucdpSeedInFlight;

  const load = (async (): Promise<UcdpSeedIndex | null> => {
    const raw = await getCachedJson(CACHE_KEY, true) as { events?: UcdpViolenceEvent[]; candidateVersion?: string | null } | null;
    if (!raw?.events?.length) return null;
    const index = buildUcdpSeedIndex(
      { events: raw.events, candidateVersion: raw.candidateVersion },
      Date.now() + UCDP_L1_TTL_MS,
    );
    if (l1Enabled) ucdpSeedL1 = index;
    return index;
  })();

  if (!l1Enabled) return load;
  ucdpSeedInFlight = load;
  try {
    return await load;
  } finally {
    if (ucdpSeedInFlight === load) ucdpSeedInFlight = null;
  }
}

export function __resetUcdpL1ForTests(): void {
  ucdpSeedL1 = null;
  ucdpSeedInFlight = null;
}

// All UCDP fetching happens on Railway (ais-relay.cjs seedUcdpEvents loop).
// This handler reads pre-seeded data from Redis only.
// Gold standard: Vercel reads, Railway writes.

export async function listUcdpEvents(
  ctx: ServerContext,
  req: ListUcdpEventsRequest,
): Promise<ListUcdpEventsResponse> {
  try {
    const indexed = await loadUcdpSeedIndex();
    if (!indexed) return markNoStoreFallbackResponse(ctx.request, { events: [], pagination: undefined, candidateVersion: '' });
    let events = indexed.events;
    if (req.country) {
      const country = resolveCountryCode(req.country);
      events = country ? (indexed.byIso2.get(country) ?? []) : [];
    }
    return { events, pagination: undefined, candidateVersion: indexed.candidateVersion };
  } catch {
    return markNoStoreFallbackResponse(ctx.request, { events: [], pagination: undefined, candidateVersion: '' });
  }
}

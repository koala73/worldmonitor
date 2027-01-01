import type {
  ServerContext,
  GetPizzintStatusRequest,
  GetPizzintStatusResponse,
  TensionEvidence,
} from '../../../../src/generated/server/worldmonitor/intelligence/v1/service_server';

import { readCachedJson, logCacheReadError } from '../../../_shared/redis';
import { markNoCacheResponse, markNoStoreFallbackResponse } from '../../../_shared/response-headers';
import pairs from '../../../../scripts/shared/gdelt-tension-pairs.json';

const SEED_KEY = 'intelligence:pizzint:seed:v1';
const TENSION_KEY = 'gdelt:bulk:dyad-tension:v1';
const SCORES_KEY = 'gdelt:bulk:dyad-scores:v1';
// Written by scripts/seed-tension-evidence.mjs every 15 minutes.
const EVIDENCE_KEY = 'intelligence:tension-evidence:v1';
const MAX_AGE_MS = 45 * 60_000;
const PIZZINT_L1_TTL_MS = 15_000;
const EVIDENCE_CHANNELS = new Set(['strikes', 'airports', 'military_aircraft', 'pla_aircraft', 'pla_ships', 'sanctions']);
const AIRPORT_STATUSES = new Set(['closed', 'halted', 'restricted']);
const ISO2 = /^[A-Z]{2}$/;
const KNOWN_PAIR_IDS = new Set(pairs.map(config => config.id));

interface PizzintL1Entry {
  response: GetPizzintStatusResponse;
  expiresAt: number;
  freshnessDeadlines: number[];
}

const pizzintL1 = new Map<boolean, PizzintL1Entry>();
const pizzintInFlight = new Map<boolean, Promise<{ response: GetPizzintStatusResponse; failed: boolean }>>();

function isPizzintL1Enabled(): boolean {
  if (process.env.WM_TEST_ENABLE_L1_CACHE === '1') return true;
  return !process.env.NODE_TEST_CONTEXT && !process.env.VITEST;
}

export function __resetPizzintL1ForTests(): void {
  pizzintL1.clear();
  pizzintInFlight.clear();
}

const isFresh = (updatedAt: unknown): boolean => typeof updatedAt === 'number'
  && updatedAt <= Date.now() && Date.now() - updatedAt <= MAX_AGE_MS;
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

function toEvidence(item: unknown): TensionEvidence | null {
  const stored = item as Record<string, unknown> | null;
  if (!stored || stored.notable !== true || !EVIDENCE_CHANNELS.has(stored.channel as string)) return null;
  const { value, baseline, countries, airports, observedAt } = stored;
  if (!isCount(value) || !(baseline == null || isCount(baseline)) || !isCount(observedAt)) return null;
  if (!Array.isArray(countries) || !countries.every(cc => typeof cc === 'string' && ISO2.test(cc))) return null;
  if (!Array.isArray(airports) || !airports.every(airport => typeof airport?.name === 'string'
    && AIRPORT_STATUSES.has(airport.status))) return null;
  return {
    channel: stored.channel as string,
    value,
    ...(baseline == null ? {} : { baseline }),
    countries,
    airports: airports.map(({ name, status }) => ({ name, status })),
    observedAt,
  };
}

async function loadPizzintStatus(includeGdelt: boolean): Promise<{
  response: GetPizzintStatusResponse;
  failed: boolean;
}> {
  const l1Enabled = isPizzintL1Enabled();
  if (l1Enabled) {
    const hit = pizzintL1.get(includeGdelt);
    const now = Date.now();
    if (hit && hit.expiresAt > now && hit.freshnessDeadlines.every(deadline => now <= deadline)) {
      return { response: hit.response, failed: false };
    }
    const existing = pizzintInFlight.get(includeGdelt);
    if (existing) return existing;
  }

  const work = (async (): Promise<{ response: GetPizzintStatusResponse; failed: boolean }> => {
    let failed = false;
    async function readKey(key: string): Promise<unknown> {
      try {
        const read = await readCachedJson(key, true);
        if (read.status === 'error') {
          logCacheReadError(key, read.error);
          failed = true;
        }
        return read.status === 'hit' ? read.value : null;
      } catch { failed = true; return null; }
    }

    const [pizza, scores, evidence] = await Promise.all([
      readKey(SEED_KEY),
      includeGdelt ? readKey(SCORES_KEY) : null,
      includeGdelt ? readKey(EVIDENCE_KEY) : null,
    ]);

    // Scores can expire while the other reads are in flight. Select them once
    // after all three settle, preserving a fresh empty array as a valid result.
    const freshnessDeadlines: number[] = [];
    function freshPairs(value: unknown) {
      const seed = value as { updatedAt?: unknown; tensionPairs?: GetPizzintStatusResponse['tensionPairs'] } | null;
      if (isFresh(seed?.updatedAt) && Array.isArray(seed?.tensionPairs)) {
        freshnessDeadlines.push((seed.updatedAt as number) + MAX_AGE_MS);
        return seed.tensionPairs;
      }
      return null;
    }
    const tensionPairs = includeGdelt
      ? freshPairs(scores) ?? freshPairs(await readKey(TENSION_KEY)) ?? []
      : [];
    const stored = evidence as { updatedAt?: number; live?: unknown } | null;
    let live: Record<string, unknown> = {};
    if (isFresh(stored?.updatedAt) && stored?.live && typeof stored.live === 'object' && !Array.isArray(stored.live)) {
      freshnessDeadlines.push((stored.updatedAt as number) + MAX_AGE_MS);
      live = stored.live as Record<string, unknown>;
    }
    const evidenceFor = (id: string): TensionEvidence[] => (Array.isArray(live[id]) ? live[id] : [])
      .map(toEvidence)
      .filter((item): item is TensionEvidence => item !== null);
    const response: GetPizzintStatusResponse = {
      pizzint: (pizza as GetPizzintStatusResponse | null)?.pizzint,
      tensionPairs: tensionPairs.filter(pair =>
        pair && KNOWN_PAIR_IDS.has(pair.id)
        && Number.isFinite(pair.score) && pair.score >= 0 && pair.score <= 100
        && Number.isFinite(pair.changePercent)).map(pair => ({ ...pair, evidence: evidenceFor(pair.id) })),
    };

    if (l1Enabled && !failed) {
      pizzintL1.set(includeGdelt, {
        response,
        expiresAt: Date.now() + PIZZINT_L1_TTL_MS,
        freshnessDeadlines,
      });
    }
    return { response, failed };
  })();

  if (!l1Enabled) return work;
  pizzintInFlight.set(includeGdelt, work);
  try {
    return await work;
  } finally {
    if (pizzintInFlight.get(includeGdelt) === work) pizzintInFlight.delete(includeGdelt);
  }
}

export async function getPizzintStatus(
  ctx: ServerContext,
  req: GetPizzintStatusRequest,
): Promise<GetPizzintStatusResponse> {
  // Recheck the source clock on every request; the route's shared cache tier
  // would otherwise keep numeric scores beyond the source freshness budget.
  const includeGdelt = Boolean(req.includeGdelt);
  if (includeGdelt) markNoCacheResponse(ctx.request);
  const { response, failed } = await loadPizzintStatus(includeGdelt);
  return failed ? markNoStoreFallbackResponse(ctx.request, response) : response;
}

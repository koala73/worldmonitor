import type {
  ServerContext,
  GetGmxOpenInterestRequest,
  GetGmxOpenInterestResponse,
  GmxOpenInterestMarket,
} from '../../../../src/generated/server/worldmonitor/market/v1/service_server';
import { getCachedJson } from '../../../_shared/redis';
import {
  GMX_NETWORK,
  applyGmxFreshness,
  validateGmxSnapshot,
} from '../../../../shared/gmx-open-interest.js';

const SEED_CACHE_KEY = 'market:gmx-open-interest:v1';

function emptyResponse(): GetGmxOpenInterestResponse {
  return { ts: 0, fetchedAt: '', network: GMX_NETWORK, markets: [], unavailable: true };
}

export function mapGmxOpenInterest(raw: unknown, now = Date.now()): GetGmxOpenInterestResponse {
  // Cached rows were written by buildGmxOpenInterestSnapshot. The validator
  // rejects an incomplete or malformed snapshot instead of serving partial zeros.
  if (!validateGmxSnapshot(raw)) return emptyResponse();
  // Redis can retain a snapshot past the freshness limit, so re-check the
  // stored clocks here rather than trusting the publication-time stale flag.
  const snapshot = applyGmxFreshness(raw, now);
  const markets: GmxOpenInterestMarket[] = snapshot.markets.map((market) => ({
    symbol: market.symbol,
    display: market.display,
    address: market.address,
    longInterest: market.longInterest,
    shortInterest: market.shortInterest,
    longShare: market.longShare ?? undefined,
    updatedAt: Number.isFinite(market.updatedAt) ? market.updatedAt : 0,
    stale: Boolean(market.stale),
    unavailable: Boolean(market.unavailable),
  }));
  return {
    ts: snapshot.ts,
    fetchedAt: snapshot.fetchedAt,
    network: snapshot.network,
    markets,
    unavailable: false,
  };
}

export async function getGmxOpenInterest(
  _ctx: ServerContext,
  _req: GetGmxOpenInterestRequest,
): Promise<GetGmxOpenInterestResponse> {
  try {
    const raw = await getCachedJson(SEED_CACHE_KEY, true);
    return mapGmxOpenInterest(raw);
  } catch (err) {
    console.error('[getGmxOpenInterest] Redis read or parse failed:', err instanceof Error ? err.message : err);
    return emptyResponse();
  }
}

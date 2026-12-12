/**
 * ListInternetConnectivity RPC -- reads IODA country reachability from the seed cache.
 * All IODA API calls happen in scripts/seed-ioda-connectivity.mjs on Railway.
 *
 * An absent key answers with no countries and fetchedAt 0, which the panel
 * reads as "no IODA data", not "every country normal". A Redis read error on
 * either key is a 503 so the client keeps its last good copy.
 */

import {
  ApiError,
  type ServerContext,
  type ConnectivitySignal,
  type CountryConnectivity,
  type ListInternetConnectivityRequest,
  type ListInternetConnectivityResponse,
} from '../../../../src/generated/server/worldmonitor/infrastructure/v1/service_server';

import { logCacheReadError, readCachedJson } from '../../../_shared/redis';

const SEED_CACHE_KEY = 'infra:ioda-connectivity:v1';
// runSeed advances this clock only after a publish, so it is the list's real age.
const SEED_META_KEY = 'seed-meta:infra:ioda-connectivity';
const BANDS = new Set(['normal', 'degraded', 'outage', 'blackout', 'unknown']);

function toBand(value: unknown): string {
  return typeof value === 'string' && BANDS.has(value) ? value : 'unknown';
}

function toSignal(raw: unknown): ConnectivitySignal {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    band: toBand(s.band),
    ratio: Number.isFinite(s.ratio) ? Number(s.ratio) : 0,
    latestAt: Number.isFinite(s.latestAt) ? Number(s.latestAt) : 0,
    reason: typeof s.reason === 'string' ? s.reason : '',
  };
}

function toCountry(raw: unknown): CountryConnectivity | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  if (typeof c.countryCode !== 'string' || !/^[A-Z]{2}$/.test(c.countryCode)) return null;
  return {
    countryCode: c.countryCode,
    countryName: typeof c.countryName === 'string' ? c.countryName : c.countryCode,
    band: toBand(c.band),
    activeProbing: toSignal(c.activeProbing),
    bgp: toSignal(c.bgp),
  };
}

export async function listInternetConnectivity(
  _ctx: ServerContext,
  req: ListInternetConnectivityRequest,
): Promise<ListInternetConnectivityResponse> {
  const [cached, seedMeta] = await Promise.all([
    readCachedJson(SEED_CACHE_KEY, true),
    readCachedJson(SEED_META_KEY, true),
  ]);
  for (const [key, read] of [[SEED_CACHE_KEY, cached], [SEED_META_KEY, seedMeta]] as const) {
    if (read.status === 'error') {
      logCacheReadError(key, read.error);
      throw new ApiError(503, 'Internet connectivity cache unavailable', '');
    }
  }
  const data = cached.status === 'hit' ? cached.value as { countries?: unknown } | null : null;
  if (!data || !Array.isArray(data.countries)) return { countries: [], fetchedAt: 0 };

  const countries = data.countries.map(toCountry).filter((c): c is CountryConnectivity => c !== null);
  const target = req.country?.toUpperCase();
  const meta = seedMeta.status === 'hit' ? seedMeta.value as { fetchedAt?: unknown } | null : null;
  const fetchedAt = Number.isFinite(meta?.fetchedAt) ? Number(meta?.fetchedAt) : 0;
  return {
    countries: target ? countries.filter((c) => c.countryCode === target) : countries,
    fetchedAt,
  };
}

import type {
  InfrastructureServiceHandler,
  ServerContext,
  ReverseGeocodeRequest,
  ReverseGeocodeResponse,
} from '../../../../src/generated/server/worldmonitor/infrastructure/v1/service_server';
import { ApiError } from '../../../../src/generated/server/worldmonitor/infrastructure/v1/service_server';
import { getCachedJson, setCachedJson } from '../../../_shared/redis';
import { checkScopedRateLimit } from '../../../_shared/rate-limit';
import { placeSearchCallerKey } from './search-place';
import { geocodeCacheKey } from '../../../../shared/geocode-cache-key.js';

const NOMINATIM_BASE = 'https://nominatim.openstreetmap.org/reverse';
const CHROME_UA = 'WorldMonitor/2.0 (https://worldmonitor.app)';
const PROVIDER_RATE_LIMIT_SCOPE = 'reverse-geocode';
const PROVIDER_RATE_LIMIT_IDENTIFIER = 'global';
const PROVIDER_RATE_LIMIT_PER_SECOND = 1;
const PROVIDER_RATE_LIMIT_WINDOW = '1 s' as const;
// Per-caller cap on cache misses, checked before the global bucket so one
// caller cannot hold every provider slot. The caller is the gateway-stamped
// principal when there is one, else `ip:<client>`; anonymous callers share
// `rl:scope:reverse-geocode-miss:ip:<client>` with api/reverse-geocode.js, so
// alternating routes does not double a client's share.
const CLIENT_MISS_RATE_LIMIT_SCOPE = 'reverse-geocode-miss';
const CLIENT_MISS_RATE_LIMIT_PER_MINUTE = 10;
const CLIENT_MISS_RATE_LIMIT_WINDOW = '60 s' as const;

interface ReverseCacheEntry {
  country?: string;
  code?: string;
  displayName?: string;
  error?: string;
}

interface NominatimResponse {
  display_name?: string;
  address?: {
    country?: string;
    country_code?: string;
  };
}

function isValidCoordinates(lat: number, lon: number): boolean {
  return Number.isFinite(lat)
    && Number.isFinite(lon)
    && lat >= -90
    && lat <= 90
    && lon >= -180
    && lon <= 180;
}

function normalizeCacheEntry(entry: ReverseCacheEntry | null): ReverseGeocodeResponse | null {
  if (!entry) return null;
  return {
    country: entry.country || '',
    code: entry.code || '',
    displayName: entry.displayName || '',
    error: '',
  };
}

/**
 * ReverseGeocode resolves coordinates to a country/address with caching.
 */
export const reverseGeocode: InfrastructureServiceHandler['reverseGeocode'] = async (
  ctx: ServerContext,
  req: ReverseGeocodeRequest,
): Promise<ReverseGeocodeResponse> => {
  const { lat, lon } = req;
  if (!isValidCoordinates(lat, lon)) {
    return {
      country: '',
      code: '',
      displayName: '',
      error: 'valid lat (-90..90) and lon (-180..180) required',
    };
  }

  const cacheKey = geocodeCacheKey(lat, lon);

  const cached = await getCachedJson(cacheKey);
  if (cached && typeof cached === 'object') {
    const normalized = normalizeCacheEntry(cached as ReverseCacheEntry);
    if (normalized) return normalized;
  }

  // The gateway endpoint limiter already enforced the Cloudflare edge proof
  // for IP-keyed callers before this handler runs.
  const clientMissLimit = await checkScopedRateLimit(
    CLIENT_MISS_RATE_LIMIT_SCOPE,
    CLIENT_MISS_RATE_LIMIT_PER_MINUTE,
    CLIENT_MISS_RATE_LIMIT_WINDOW,
    placeSearchCallerKey(ctx.request),
  );
  if (clientMissLimit.degraded) {
    throw new ApiError(503, 'Rate-limit service temporarily unavailable', '');
  }
  if (!clientMissLimit.allowed) {
    // This denial can last most of a minute, so tell the caller when to retry.
    const retryAfter = Math.max(1, Math.ceil((clientMissLimit.reset - Date.now()) / 1000));
    throw Object.assign(new ApiError(429, 'Too many requests', ''), { retryAfter });
  }

  // Shared with api/reverse-geocode.js as the exact Redis bucket
  // `rl:scope:reverse-geocode:global`. Cache hits bypass this provider budget;
  // Redis degradation fails closed so it cannot expose Nominatim to unbounded
  // aggregate traffic from the two routes.
  const providerLimit = await checkScopedRateLimit(
    PROVIDER_RATE_LIMIT_SCOPE,
    PROVIDER_RATE_LIMIT_PER_SECOND,
    PROVIDER_RATE_LIMIT_WINDOW,
    PROVIDER_RATE_LIMIT_IDENTIFIER,
  );
  if (providerLimit.degraded) {
    throw new ApiError(503, 'Rate-limit service temporarily unavailable', '');
  }
  if (!providerLimit.allowed) {
    throw new ApiError(429, 'Too many requests', '');
  }

  try {
    const resp = await fetch(
      `${NOMINATIM_BASE}?lat=${lat}&lon=${lon}&format=json&zoom=3&accept-language=en`,
      {
        headers: { 'User-Agent': CHROME_UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      },
    );

    if (!resp.ok) {
      return { country: '', code: '', displayName: '', error: 'Nominatim request failed' };
    }

    const data = (await resp.json()) as NominatimResponse;
    const country = data.address?.country || '';
    const code = (data.address?.country_code || '').toUpperCase();
    const displayName = data.display_name || country || '';

    const result: ReverseCacheEntry = { country, code, displayName, error: '' };
    await setCachedJson(cacheKey, result, 604800);

    return { country, code, displayName, error: '' };
  } catch {
    return { country: '', code: '', displayName: '', error: 'Nominatim request failed' };
  }
};

import type {
  ServerContext,
  SearchGoogleFlightsRequest,
  SearchGoogleFlightsResponse,
} from '../../../../src/generated/server/worldmonitor/aviation/v1/service_server';
import { ApiError, ValidationError } from '../../../../src/generated/server/worldmonitor/aviation/v1/service_server';
import { IATA_RE, requireLiveAviationAccess } from './_shared';
import { clientSearchError } from './_search-error';
import { searchTregFlights, TREG_MAX_HORIZON_DAYS } from './_providers/treg_flights';
// @ts-expect-error — JS module, no declaration file
import { sha256Hex } from '../../../../api/_crypto.js';
import { getRelayBaseUrl, getRelayHeaders, relayFailureMessage } from '../../../_shared/relay';
import { parseStringArray } from '../../../_shared/parse-string-array';
import { normalizePassengerCount } from '../../../_shared/passenger-count';
import { cachedFetchJsonWithMeta } from '../../../_shared/redis';

const CACHE_TTL = 600;
const RELAY_DEFAULT_TIMEOUT_MS = 20_000;
const TREG_FALLBACK_TIMEOUT_MS = 9_000;
const COMBINED_FALLBACK_BUDGET_MS = 21_000;
const MIN_FALLBACK_RELAY_TIMEOUT_MS = 5_000;

export async function searchGoogleFlights(
  _ctx: ServerContext,
  req: SearchGoogleFlightsRequest,
): Promise<SearchGoogleFlightsResponse> {
  // Fields carry the query and MCP argument names so callers see which input to fix.
  const invalid = (field: string, description: string): never => { throw new ValidationError([{ field, description }]); };
  const bounded = (field: string, value: string | undefined, max: number): string => {
    if ((value?.length ?? 0) > max) invalid(field, 'Flight-search field is too long');
    return (value ?? '').trim();
  };
  const origin = bounded('origin', req.origin, 16).toUpperCase();
  const destination = bounded('destination', req.destination, 16).toUpperCase();
  if (!IATA_RE.test(origin)) invalid('origin', 'Expected a three-letter airport code');
  if (!IATA_RE.test(destination)) invalid('destination', 'Expected a three-letter airport code');
  const parseDate = (field: string, value: string): number => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) invalid(field, 'Expected a YYYY-MM-DD date');
    const time = Date.parse(value + 'T00:00:00Z');
    if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value) invalid(field, 'Invalid calendar date');
    return time;
  };
  const departureDate = bounded('departure_date', req.departureDate, 10);
  const returnDate = bounded('return_date', req.returnDate, 10);
  const departureTime = parseDate('departure_date', departureDate);
  const returnTime = returnDate ? parseDate('return_date', returnDate) : null;
  if (returnTime !== null && returnTime < departureTime) invalid('return_date', 'Return date must not precede departure date');
  const cabinClass = bounded('cabin_class', req.cabinClass, 32).toUpperCase() || 'ECONOMY';
  if (!['ECONOMY', 'PREMIUM_ECONOMY', 'BUSINESS', 'FIRST'].includes(cabinClass)) invalid('cabin_class', 'Invalid cabin class');
  const stopValue = bounded('max_stops', req.maxStops, 32).toUpperCase() || 'ANY';
  const maxStops = ({ '0': 'NON_STOP', '1': 'ONE_STOP', '2': 'TWO_PLUS_STOPS' } as Record<string, string>)[stopValue] ?? stopValue;
  if (!['ANY', 'NON_STOP', 'ONE_STOP', 'TWO_PLUS_STOPS'].includes(maxStops)) invalid('max_stops', 'Invalid stop filter');
  let departureWindow = bounded('departure_window', req.departureWindow, 5);
  if (departureWindow) {
    if (!/^\d{1,2}-\d{1,2}$/.test(departureWindow)) invalid('departure_window', 'Invalid departure window');
    const [start, end] = departureWindow.split('-').map(Number) as [number, number];
    if (start < 0 || start > 23 || end > 24 || start >= end) invalid('departure_window', 'Invalid departure window');
    departureWindow = `${start}-${end}`;
  }
  const rawAirlines = parseStringArray(req.airlines);
  if (rawAirlines.length > 10) invalid('airlines', 'At most ten airline codes are allowed');
  const airlines = [...new Set(rawAirlines.map(value => {
    const code = bounded('airlines', value, 8).toUpperCase();
    if (!/^[A-Z0-9]{2}$/.test(code)) invalid('airlines', 'Expected two-character airline codes');
    return code;
  }))].sort();
  const sortValue = bounded('sort_by', req.sortBy, 32).toUpperCase();
  const sortBy = ({ PRICE: 'CHEAPEST', DEPARTURE: 'DEPARTURE_TIME', ARRIVAL: 'ARRIVAL_TIME' } as Record<string, string>)[sortValue] ?? sortValue;
  if (!['', 'CHEAPEST', 'DURATION', 'DEPARTURE_TIME', 'ARRIVAL_TIME'].includes(sortBy)) invalid('sort_by', 'Invalid sort order');

  const searchStartedAt = Date.now();
  const tregToken = (process.env.TREG_TOKEN ?? '').trim();
  const relayBaseUrl = getRelayBaseUrl();
  let useTreg = false;
  if (tregToken) {
    if (relayBaseUrl) {
      // Preserve public/free flight search via the relay while routing entitled
      // callers (Pro, API key, verified MCP) to the metered Treg backend.
      // 401/403 (unentitled) and 503 (verification outage) stay off Treg so
      // zero Treg spend occurs and the caller still gets relay results.
      try {
        await requireLiveAviationAccess(_ctx.request);
        useTreg = true;
      } catch (err) {
        if (
          err instanceof ApiError
          && (err.statusCode === 401 || err.statusCode === 403 || err.statusCode === 503)
        ) {
          useTreg = false;
        } else {
          throw err;
        }
      }
    } else {
      // No relay configured — fail closed before any Redis read or Treg spend.
      await requireLiveAviationAccess(_ctx.request);
      useTreg = true;
    }
  }
  if (useTreg) {
    // Bound dates to Parallel's 330-day search window to prevent cache-key churn.
    const todayUtcMs = Date.parse(new Date().toISOString().slice(0, 10) + 'T00:00:00Z');
    const minDateMs = todayUtcMs - 86_400_000;
    const maxDateMs = todayUtcMs + TREG_MAX_HORIZON_DAYS * 86_400_000;
    const outOfHorizon = departureTime < minDateMs || departureTime > maxDateMs
      || (returnTime !== null && returnTime > maxDateMs);
    if (outOfHorizon) {
      if (relayBaseUrl) {
        useTreg = false;
      } else if (departureTime < minDateMs || departureTime > maxDateMs) {
        invalid('departure_date', `Departure date must be within the next ${TREG_MAX_HORIZON_DAYS} days`);
      } else {
        invalid('return_date', `Return date must be within the next ${TREG_MAX_HORIZON_DAYS} days`);
      }
    }
  }
  if (!useTreg && !relayBaseUrl) {
    return { flights: [], degraded: true, error: 'relay unavailable' };
  }

  // Clamp once so equivalent calls (e.g. passengers=99 → 9) share a cache entry.
  const passengers = normalizePassengerCount(req.passengers);
  const params = new URLSearchParams({
    origin,
    destination,
    departure_date: departureDate,
    ...(returnDate ? { return_date: returnDate } : {}),
    cabin_class: cabinClass,
    max_stops: maxStops,
    ...(departureWindow ? { departure_window: departureWindow } : {}),
    ...(sortBy ? { sort_by: sortBy } : {}),
    passengers: String(passengers),
  });
  for (const airline of airlines) {
    params.append('airlines', airline);
  }

  const queryHash = await sha256Hex(params.toString());
  const tregCacheKey = `aviation:gf:treg:${queryHash}:v1`;
  const relayCacheKey = `aviation:gf:${queryHash}:v2`;

  let fellBackFromTreg = false;
  if (useTreg) {
    const tregTimeoutMs = relayBaseUrl ? TREG_FALLBACK_TIMEOUT_MS : RELAY_DEFAULT_TIMEOUT_MS;
    try {
      const { data } = await cachedFetchJsonWithMeta<{ flights: unknown[] }>(
        tregCacheKey,
        CACHE_TTL,
        async () => {
          const flights = await searchTregFlights({
            origin,
            destination,
            departureDate,
            returnDate,
            cabinClass,
            maxStops,
            departureWindow,
            airlines,
            sortBy,
            passengers,
          }, tregToken, tregTimeoutMs);
          return { flights };
        },
        120,
        { cacheFailures: false },
      );

      if (data) {
        return {
          flights: data.flights as SearchGoogleFlightsResponse['flights'],
          degraded: false,
          error: '',
        };
      }
      if (!relayBaseUrl) {
        return { flights: [], degraded: true, error: 'no results' };
      }
      fellBackFromTreg = true;
    } catch (err) {
      if (!relayBaseUrl) {
        return { flights: [], degraded: true, error: clientSearchError('google-flights', err) };
      }
      // Record the Treg failure, then fall through to the relay under its own
      // cache namespace so entitled callers do not lose search when Treg is
      // throttled, out of budget, or unavailable.
      clientSearchError('google-flights', err);
      fellBackFromTreg = true;
    }
  }

  const relayTimeoutMs = fellBackFromTreg
    ? Math.max(
        MIN_FALLBACK_RELAY_TIMEOUT_MS,
        Math.min(RELAY_DEFAULT_TIMEOUT_MS, COMBINED_FALLBACK_BUDGET_MS - (Date.now() - searchStartedAt)),
      )
    : RELAY_DEFAULT_TIMEOUT_MS;

  try {
    const { data } = await cachedFetchJsonWithMeta<{ flights: unknown[] }>(
      relayCacheKey,
      CACHE_TTL,
      async () => {
        const resp = await fetch(`${relayBaseUrl}/google-flights/search?${params}`, {
          headers: getRelayHeaders(),
          signal: AbortSignal.timeout(relayTimeoutMs),
        });
        if (!resp.ok) throw new Error(await relayFailureMessage(resp));
        const json = (await resp.json()) as { flights?: unknown[]; cooldown?: boolean; error?: string };
        if (!Array.isArray(json.flights)) throw new Error(json.error ?? 'no results');
        if (json.cooldown === true) throw new Error('provider cooldown');
        return { flights: json.flights };
      },
      120,
      { cacheFailures: false },
    );

    if (!data) {
      return { flights: [], degraded: true, error: 'no results' };
    }

    return {
      flights: data.flights as SearchGoogleFlightsResponse['flights'],
      degraded: false,
      error: '',
    };
  } catch (err) {
    return { flights: [], degraded: true, error: clientSearchError('google-flights', err) };
  }
}

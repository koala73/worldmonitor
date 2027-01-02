import type {
  GoogleFlightLeg,
  GoogleFlightResult,
} from '../../../../../src/generated/server/worldmonitor/aviation/v1/service_server';
import { CHROME_UA } from '../../../../_shared/constants';

export const TREG_FLIGHTS_URL = 'https://treg.to/call/parallel.travel.flights.search';
const TREG_ROUTE_MAX_COST_USD = '0.01';
const TREG_MAX_RESULTS = 20;

export interface TregFlightSearchParams {
  origin: string;
  destination: string;
  departureDate: string;
  returnDate: string;
  cabinClass: string;
  maxStops: string;
  departureWindow: string;
  airlines: string[];
  sortBy: string;
  passengers: number;
}

interface ParallelFlightSegment {
  flight_number?: string;
  departure_airport?: string;
  arrival_airport?: string;
  departure_time?: string;
  arrival_time?: string;
  duration_minutes?: number;
}

interface ParallelFlightLegGroup {
  duration_minutes?: number;
  stops?: number;
  segments?: ParallelFlightSegment[];
}

interface ParallelFlightItinerary {
  price?: number;
  outbound?: ParallelFlightLegGroup;
}

interface ParallelFlightSearchResponse {
  results?: ParallelFlightItinerary[];
}

const MAX_STOPS_MAP: Record<string, number> = {
  NON_STOP: 0,
  ONE_STOP: 1,
  TWO_PLUS_STOPS: 2,
};

const SORT_MAP: Record<string, string> = {
  CHEAPEST: 'price',
  DURATION: 'duration',
  DEPARTURE_TIME: 'departure_time',
  ARRIVAL_TIME: 'arrival_time',
};

function splitFlightNumber(raw: string | undefined): { airlineCode: string; flightNumber: string } {
  const trimmed = (raw ?? '').trim().toUpperCase();
  const match = /^([A-Z0-9]{2})\s*([A-Z0-9]+)$/.exec(trimmed);
  if (match) {
    return { airlineCode: match[1]!, flightNumber: match[2]! };
  }
  return { airlineCode: '', flightNumber: trimmed };
}

function normalizeDatetime(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  return trimmed ? trimmed.replace(' ', 'T') : '';
}

function toFiniteNonNegInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.round(value))
    : fallback;
}

export function buildTregFlightSearchBody(params: TregFlightSearchParams): Record<string, unknown> {
  const body: Record<string, unknown> = {
    origin: params.origin,
    destination: params.destination,
    departure_date: params.departureDate,
    adults: params.passengers,
    cabin: params.cabinClass.toLowerCase(),
    advanced_settings: { max_results: TREG_MAX_RESULTS },
  };
  if (params.returnDate) {
    body.return_date = params.returnDate;
  }
  if (params.maxStops in MAX_STOPS_MAP) {
    body.max_stops = MAX_STOPS_MAP[params.maxStops];
  }
  if (params.departureWindow) {
    const [start, end] = params.departureWindow.split('-').map(Number) as [number, number];
    // Existing departure_window is half-open [start, end) with end up to 24;
    // Parallel expects inclusive local hours 0..23.
    body.departure_hours = {
      earliest: Math.max(0, Math.min(23, start)),
      latest: Math.max(0, Math.min(23, end - 1)),
    };
  }
  if (params.airlines.length > 0) {
    body.include_airlines = params.airlines;
  }
  if (params.sortBy && params.sortBy in SORT_MAP) {
    body.sort = SORT_MAP[params.sortBy];
  }
  return body;
}

export function normalizeTregFlights(results: ParallelFlightItinerary[]): GoogleFlightResult[] {
  const flights: GoogleFlightResult[] = [];
  for (const item of results) {
    const outbound = item?.outbound;
    if (!outbound || !Array.isArray(outbound.segments) || outbound.segments.length === 0) {
      continue;
    }
    const legs: GoogleFlightLeg[] = outbound.segments.map((seg) => {
      const { airlineCode, flightNumber } = splitFlightNumber(seg.flight_number);
      return {
        airlineCode,
        flightNumber,
        departureAirport: (seg.departure_airport ?? '').trim().toUpperCase(),
        arrivalAirport: (seg.arrival_airport ?? '').trim().toUpperCase(),
        departureDatetime: normalizeDatetime(seg.departure_time),
        arrivalDatetime: normalizeDatetime(seg.arrival_time),
        durationMinutes: toFiniteNonNegInt(seg.duration_minutes, 0),
      };
    });
    const sumDuration = legs.reduce((acc, leg) => acc + leg.durationMinutes, 0);
    const price = typeof item.price === 'number' && Number.isFinite(item.price) && item.price >= 0
      ? item.price
      : 0;
    flights.push({
      legs,
      price,
      durationMinutes: toFiniteNonNegInt(outbound.duration_minutes, sumDuration),
      stops: toFiniteNonNegInt(outbound.stops, Math.max(0, legs.length - 1)),
    });
  }
  if (results.length > 0 && flights.length === 0) {
    throw new Error('treg flight search returned itineraries in an unrecognized shape');
  }
  return flights;
}

export async function searchTregFlights(
  params: TregFlightSearchParams,
  token: string,
): Promise<GoogleFlightResult[]> {
  const resp = await fetch(TREG_FLIGHTS_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': CHROME_UA,
      'X-Treg-Token': token,
      'X-Treg-Route-Max-Cost': TREG_ROUTE_MAX_COST_USD,
    },
    body: JSON.stringify(buildTregFlightSearchBody(params)),
    signal: AbortSignal.timeout(20_000),
  });
  if (resp.status === 429) {
    throw new Error('provider cooldown');
  }
  if (!resp.ok) {
    throw new Error(`treg flight search returned HTTP ${resp.status}`);
  }
  const json = (await resp.json()) as ParallelFlightSearchResponse;
  if (!Array.isArray(json?.results)) {
    throw new Error('no results');
  }
  return normalizeTregFlights(json.results);
}

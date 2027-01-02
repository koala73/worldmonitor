import type {
  GoogleFlightLeg,
  GoogleFlightResult,
} from '../../../../../src/generated/server/worldmonitor/aviation/v1/service_server';
import { CHROME_UA } from '../../../../_shared/constants';
import {
  getCachedJson,
  isRedisConfigured,
  runRedisPipeline,
  setCachedJson,
} from '../../../../_shared/redis';

export const TREG_FLIGHTS_URL = 'https://treg.to/call/parallel.travel.flights.search';
const TREG_ROUTE_MAX_COST_USD = '0.01';
const TREG_MAX_RESULTS = 20;
const DEFAULT_TREG_DAILY_BUDGET = 200;
const TREG_BUDGET_TTL_SECONDS = 48 * 60 * 60;
const TREG_COOLDOWN_KEY = 'aviation:gf:treg:cooldown:v1';
const TREG_429_COOLDOWN_SECONDS = 60;
const TREG_402_COOLDOWN_SECONDS = 300;
const TREG_TIMEOUT_COOLDOWN_SECONDS = 30;
export const TREG_MAX_HORIZON_DAYS = 330;

let localCooldownUntilMs = 0;
let localBudgetDay = '';
let localBudgetUsed = 0;

export function __resetTregGuardsForTest(): void {
  localCooldownUntilMs = 0;
  localBudgetDay = '';
  localBudgetUsed = 0;
}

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

interface ParallelFlightLayover {
  airport?: string;
  duration_minutes?: number;
}

interface ParallelFlightLegGroup {
  duration_minutes?: number;
  stops?: number;
  segments?: ParallelFlightSegment[];
  layovers?: ParallelFlightLayover[];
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
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : fallback;
}

function toFinitePositiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : null;
}

function resolveTotalDurationMinutes(
  outbound: ParallelFlightLegGroup,
  legs: GoogleFlightLeg[],
): number | null {
  const direct = toFinitePositiveInt(outbound.duration_minutes);
  if (direct !== null) return direct;

  if (legs.length === 1) {
    return legs[0]!.durationMinutes > 0 ? legs[0]!.durationMinutes : null;
  }

  // Connecting itinerary without a group total: only derive a total when every
  // segment duration and every intervening layover duration is present.
  const layovers = outbound.layovers;
  if (!Array.isArray(layovers) || layovers.length !== legs.length - 1) {
    return null;
  }
  let total = 0;
  for (const leg of legs) {
    if (leg.durationMinutes <= 0) return null;
    total += leg.durationMinutes;
  }
  for (const layover of layovers) {
    if (
      typeof layover?.duration_minutes !== 'number'
      || !Number.isFinite(layover.duration_minutes)
      || layover.duration_minutes < 0
    ) {
      return null;
    }
    total += Math.round(layover.duration_minutes);
  }
  return total > 0 ? total : null;
}

function resolveDailyBudget(): number {
  const raw = process.env.TREG_FLIGHTS_DAILY_BUDGET?.trim();
  if (!raw) return DEFAULT_TREG_DAILY_BUDGET;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.floor(parsed);
}

function utcDayKey(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

async function isTregCooldownActive(): Promise<boolean> {
  const nowMs = Date.now();
  if (nowMs < localCooldownUntilMs) return true;
  if (!isRedisConfigured()) return false;
  try {
    const cached = await getCachedJson(TREG_COOLDOWN_KEY) as { until?: unknown } | null;
    if (cached && typeof cached.until === 'number' && cached.until > nowMs) {
      localCooldownUntilMs = Math.max(localCooldownUntilMs, cached.until);
      return true;
    }
  } catch {
    // Cooldown read failure is handled by the fail-closed budget check below.
  }
  return false;
}

async function armTregCooldown(status: number, seconds: number): Promise<void> {
  const until = Date.now() + seconds * 1000;
  localCooldownUntilMs = Math.max(localCooldownUntilMs, until);
  if (!isRedisConfigured()) return;
  try {
    await setCachedJson(TREG_COOLDOWN_KEY, { status, until }, seconds);
  } catch {
    // Local cooldown still protects this isolate.
  }
}

async function reserveTregDailyCall(): Promise<boolean> {
  const budget = resolveDailyBudget();
  if (budget <= 0) return false;

  const day = utcDayKey();
  if (!isRedisConfigured()) {
    if (localBudgetDay !== day) {
      localBudgetDay = day;
      localBudgetUsed = 0;
    }
    if (localBudgetUsed >= budget) return false;
    localBudgetUsed += 1;
    return true;
  }

  const key = `aviation:gf:treg:calls:${day}`;
  try {
    const res = await runRedisPipeline([
      ['INCR', key],
      ['EXPIRE', key, TREG_BUDGET_TTL_SECONDS],
    ]);
    if (!Array.isArray(res) || res.length === 0) return false;
    const count = Number(res[0]?.result);
    if (!Number.isFinite(count)) return false;
    return count <= budget;
  } catch {
    // Fail closed on Redis errors so metered Treg spend cannot bypass the cap.
    return false;
  }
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
    if (typeof item.price !== 'number' || !Number.isFinite(item.price) || item.price <= 0) {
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
    const durationMinutes = resolveTotalDurationMinutes(outbound, legs);
    if (durationMinutes === null) {
      continue;
    }
    flights.push({
      legs,
      price: item.price,
      durationMinutes,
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
  timeoutMs = 20_000,
): Promise<GoogleFlightResult[]> {
  if (await isTregCooldownActive()) {
    throw new Error('provider cooldown');
  }
  if (!(await reserveTregDailyCall())) {
    throw new Error('provider cooldown');
  }

  let resp: Response;
  try {
    resp = await fetch(TREG_FLIGHTS_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': CHROME_UA,
        'X-Treg-Token': token,
        'X-Treg-Route-Max-Cost': TREG_ROUTE_MAX_COST_USD,
      },
      body: JSON.stringify(buildTregFlightSearchBody(params)),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      await armTregCooldown(504, TREG_TIMEOUT_COOLDOWN_SECONDS);
    }
    throw err;
  }
  if (resp.status === 429) {
    await armTregCooldown(429, TREG_429_COOLDOWN_SECONDS);
    throw new Error('provider cooldown');
  }
  if (resp.status === 402) {
    await armTregCooldown(402, TREG_402_COOLDOWN_SECONDS);
    throw new Error('treg flight search returned HTTP 402');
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

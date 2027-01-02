import { MONITORED_AIRPORTS } from '@/config/airports';

/** What a search query asks the flights lookup for. */
export type FlightLookup =
  | { kind: 'status'; flightNumber: string; date?: string }
  | { kind: 'route'; origin: string; destination: string; date?: string }
  | { kind: 'airport'; airports: string[] };

/**
 * `flights`: the Flights tab, where every query is about flying.
 * `all`: the All tab, where the same words are usually a news or map search,
 * so only an unambiguous flight number or airport pair counts.
 */
export type FlightLookupMode = 'flights' | 'all';

// Airports not in MONITORED_AIRPORTS but commonly searched by city name
const EXTRA_CITY_IATA: Record<string, string> = {
  newcastle: 'NCL', manchester: 'MAN', birmingham: 'BHX', edinburgh: 'EDI',
  glasgow: 'GLA', brussels: 'BRU', milan: 'MXP', rome: 'FCO',
  moscow: 'SVO', bangkok: 'BKK', osaka: 'KIX', montreal: 'YUL',
  lagos: 'LOS', nairobi: 'NBO', casablanca: 'CMN', cairo: 'CAI',
  athens: 'ATH', oslo: 'OSL', stockholm: 'ARN', copenhagen: 'CPH',
  helsinki: 'HEL', vienna: 'VIE', warsaw: 'WAW', prague: 'PRG',
  budapest: 'BUD', bucharest: 'OTP',
};

/**
 * Carriers whose flight numbers count in the All tab. Any two-character code
 * works in the Flights tab; here a bare "ww3", "co2" or "sp500" must stay an
 * ordinary search. Carriers whose code plus a number is searched as something
 * else are left out on purpose: SU (Su-57), AK (AK-47), AR (AR-15), AC
 * (AC-130), MS (MS-13), ME (Me 262) and PC (PC-12).
 */
const ALL_TAB_CARRIERS = new Set((
  'AA AF AI AM AS AV AY AZ BA BR CA CI CX CZ DL EI EK ET EY FR FZ GA GF IB JL KE KL KQ KU LA LH LO LX LY '
  + 'MH MU NH NZ OS OZ PK PR QF QR RJ SA SK SN SQ SV TG TK TP UA UL VA VN VS VY WN WS WY'
).split(' '));

const FILLER_WORDS = new Set([
  'to', 'from', 'on', 'for', 'of', 'at', 'the',
  'fly', 'flight', 'flights', 'flt', 'fare', 'fares', 'book',
  'status', 'ops', 'airport', 'airports',
  '-', '–', '—', '→', '>',
]);

const ROUTE_CUE_WORDS = new Set(['to', 'from', 'fly', 'flight', 'flights', 'fare', 'fares', 'book', '→', '>']);

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_AIRPORTS = 4;

function fold(value: string): string {
  return value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

const KNOWN_IATA = new Set([
  ...MONITORED_AIRPORTS.map((airport) => airport.iata),
  ...Object.values(EXTRA_CITY_IATA),
]);

// First airport listed for a city wins, as in the airport table ("London" is LHR).
const CITY_IATA = new Map<string, string>();
for (const airport of MONITORED_AIRPORTS) {
  const city = fold(airport.city);
  if (!CITY_IATA.has(city)) CITY_IATA.set(city, airport.iata);
}
for (const [city, iata] of Object.entries(EXTRA_CITY_IATA)) {
  if (!CITY_IATA.has(city)) CITY_IATA.set(city, iata);
}
const MAX_CITY_WORDS = Math.max(...[...CITY_IATA.keys()].map((city) => city.split(' ').length));

function resolveIata(token: string, mode: FlightLookupMode): string | undefined {
  const up = token.toUpperCase();
  if (/^[A-Z]{3}$/.test(up) && (mode === 'flights' || KNOWN_IATA.has(up))) return up;
  const low = fold(token);
  const city = CITY_IATA.get(low);
  if (city) return city;
  // Whole-word name match, only if the token uniquely identifies one airport
  const nameMatches = MONITORED_AIRPORTS.filter((airport) => (
    fold(airport.name).split(/[\s\-–./]+/).includes(low)
  ));
  if (nameMatches.length === 1) return nameMatches[0]!.iata;
  return undefined;
}

/** Airports named by the words, in order, and the words that named none. */
function extractAirports(words: string[], mode: FlightLookupMode): { airports: string[]; unresolved: string[] } {
  const airports: string[] = [];
  const unresolved: string[] = [];
  let i = 0;
  while (i < words.length) {
    let matched = false;
    for (let span = Math.min(MAX_CITY_WORDS, words.length - i); span >= 2; span--) {
      const city = CITY_IATA.get(fold(words.slice(i, i + span).join(' ')));
      if (!city) continue;
      if (!airports.includes(city)) airports.push(city);
      i += span;
      matched = true;
      break;
    }
    if (matched) continue;
    const iata = resolveIata(words[i]!, mode);
    if (!iata) unresolved.push(words[i]!);
    else if (!airports.includes(iata)) airports.push(iata);
    i++;
  }
  return { airports, unresolved };
}

function parseFlightNumber(words: string[], mode: FlightLookupMode): string | null {
  const joined = words.join(' ').toUpperCase();
  const match = joined.match(/^([A-Z0-9]{2}) ?(\d{1,4})$/);
  if (!match) return null;
  const [, carrier = '', digits = ''] = match;
  if (!/[A-Z]/.test(carrier)) return null;
  if (mode === 'all') {
    if (!ALL_TAB_CARRIERS.has(carrier)) return null;
    // "ai 2027", "ca 2026": a topic and a year, not a flight.
    if (joined.includes(' ') && /^(19|20)\d{2}$/.test(digits)) return null;
  }
  return `${carrier}${digits}`;
}

/**
 * Read a search query as flight lookups, most specific first. Returns nothing
 * when any word is left unexplained, so a sentence that happens to name two
 * cities is never read as a route.
 */
export function parseFlightLookups(raw: string, mode: FlightLookupMode): FlightLookup[] {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || tokens.length > 12) return [];
  const date = tokens.find((token) => DATE_PATTERN.test(token));
  // "FOR" (Fortaleza) and "THE" (Teresina) are airports: in the Flights tab an
  // uppercase three-letter word is a code unless it is a travel word ("FLY").
  const isFiller = (token: string): boolean => (
    FILLER_WORDS.has(token.toLowerCase())
    && !(mode === 'flights' && /^[A-Z]{3}$/.test(token) && !ROUTE_CUE_WORDS.has(token.toLowerCase()))
  );
  const words = tokens.filter((token) => !DATE_PATTERN.test(token) && !isFiller(token));
  if (words.length === 0) return [];

  const flightNumber = parseFlightNumber(words, mode);
  if (flightNumber) return [{ kind: 'status', flightNumber, ...(date ? { date } : {}) }];

  const { airports, unresolved } = extractAirports(words, mode);
  if (unresolved.length > 0 || airports.length === 0 || airports.length > MAX_AIRPORTS) return [];

  // All Intel is a news search first: "tehran tel aviv" is a story, not a trip.
  // There a route needs a travel word, a date, or two airport codes.
  const routeCue = mode === 'flights'
    || date !== undefined
    || tokens.some((token) => ROUTE_CUE_WORDS.has(token.toLowerCase()))
    || words.every((word) => /^[A-Za-z]{3}$/.test(word));

  const lookups: FlightLookup[] = [];
  if (airports.length === 2 && routeCue) {
    lookups.push({ kind: 'route', origin: airports[0]!, destination: airports[1]!, ...(date ? { date } : {}) });
  }
  if (mode === 'flights') lookups.push({ kind: 'airport', airports });
  return lookups;
}

/** Stable key for one lookup: row identity and highlight tracking. */
export function flightLookupId(lookup: FlightLookup): string {
  switch (lookup.kind) {
    case 'status': return `status:${lookup.flightNumber}:${lookup.date ?? ''}`;
    case 'route': return `route:${lookup.origin}:${lookup.destination}:${lookup.date ?? ''}`;
    case 'airport': return `airport:${lookup.airports.join(',')}`;
  }
}

export function flightLookupTitle(lookup: FlightLookup): string {
  switch (lookup.kind) {
    case 'status': return `Flight status · ${lookup.flightNumber}`;
    case 'route': return `Search flights · ${lookup.origin} → ${lookup.destination}`;
    case 'airport': return `Airport status · ${lookup.airports.join(', ')}`;
  }
}

export function flightLookupSubtitle(lookup: FlightLookup): string {
  switch (lookup.kind) {
    case 'status': return lookup.date ? `Departure, arrival, gate and delay on ${lookup.date}` : 'Departure, arrival, gate and delay';
    case 'route': return lookup.date ? `Fares and times on ${lookup.date}` : 'Fares and times from tomorrow';
    case 'airport': return 'Delays and closures now';
  }
}

/** Example queries shown in the Flights tab so nobody has to learn a syntax. */
export const FLIGHT_LOOKUP_EXAMPLES = ['EY63', 'London to Dubai', 'DXB'] as const;

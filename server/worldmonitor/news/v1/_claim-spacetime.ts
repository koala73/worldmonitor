/**
 * Deterministic spacetime resolver for VerifyClaimPhysical (#11763).
 *
 * Precedence:
 *   1. Explicit caller `(lat, lon)` -> confidence 1.0 (`source: 'explicit'`).
 *   2. Curated catalog match across watched sites, strategic chokepoints, and
 *      monitored airports -> confidence 0.85 (`source: 'cluster'`), or abstained
 *      (0.55) when multiple distinct locations conflict (> 150 km apart).
 *   3. Cached / bounded Nominatim search (`geocode:search:v2:<sha256>`), honoring
 *      the shared `reverse-geocode` 1 req/s bucket and per-caller miss cap.
 */

import {
  ApiError,
  type PlaceMatch,
} from '../../../../src/generated/server/worldmonitor/infrastructure/v1/service_server';
import {
  classifyClaimCategory,
  DEFAULT_MIN_UNSEEN_LOCATION_CONFIDENCE,
  type ClaimCategory,
  type ResolvedSpacetime,
} from '../../../../shared/physical-corroboration';

export { classifyClaimCategory };
import { composeWatchedSites, type WatchedSite } from '../../../../shared/watched-sites';
import { CHOKEPOINT_REGISTRY } from '../../../../src/config/chokepoint-registry';
import { MONITORED_AIRPORTS } from '../../../../src/config/airports';
import COUNTRY_BBOXES from '../../../../shared/country-bboxes.js';
import { normalizeCountryToIso2 } from '../../../_shared/country-normalize';
import type { checkScopedRateLimit } from '../../../_shared/rate-limit';
import { cachedFetchJsonWithMeta, readCachedJson } from '../../../_shared/redis';
import { classifyUkmtoWaterSurface } from './_ukmto-water-mask';
import {
  fetchNominatimPlaces,
  GeocoderBudgetError,
  isCallerBudgetRefusal,
  normalizePlaceQuery,
  placeSearchCacheKey,
  placeSearchCallerKey,
} from '../../infrastructure/v1/search-place';

export const EARTH_RADIUS_KM = 6371;
const HOUR_MS = 3_600_000;
export const CLAIM_LOOKBACK_MS = 24 * HOUR_MS;
export const CLAIM_LOOKAHEAD_MS = 6 * HOUR_MS;
const CLUSTER_MERGE_DISTANCE_KM = 150;
const NEARBY_WATCHED_SITE_KM = 25;
const GEOCODE_FOUND_TTL_SECONDS = 604_800;
const GEOCODE_NOT_FOUND_TTL_SECONDS = 86_400;
const GEOCODE_TIMEOUT_MS = 3_000;
const MAX_PLACE_PHRASE_CHARS = 120;

const COARSE_PLACE_KINDS = new Set([
  'country',
  'continent',
  'state',
  'province',
  'region',
  'ocean',
  'sea',
]);

const GENERIC_PLACE_STOPWORDS = new Set([
  'the', 'a', 'an', 'today', 'yesterday', 'tonight', 'now', 'breaking', 'amid', 'after',
  'during', 'before', 'reports', 'reported', 'reportedly', 'claims', 'claimed', 'alleged',
  'allegedly', 'attack', 'strike', 'strikes', 'airstrike', 'airstrikes', 'missile', 'missiles',
  'drone', 'drones', 'fire', 'blaze', 'explosion', 'outage', 'blackout', 'closure', 'disruption',
  'tanker', 'vessel', 'ship', 'shipping', 'airport', 'airspace', 'flights', 'notam', 'port',
]);

interface CompiledPhrase {
  readonly length: number;
  readonly regex: RegExp;
}

interface IataMatchers {
  readonly upperRegex: RegExp;
  readonly explicitRegex: RegExp;
  readonly qualifiedRegex: RegExp | null;
}

interface CatalogEntry {
  readonly label: string;
  readonly aliases: readonly string[];
  readonly aliasMatchers: readonly CompiledPhrase[];
  readonly cityAliasMatcher: CompiledPhrase | null;
  readonly cityNormalized: string | null;
  readonly lat: number;
  readonly lon: number;
  readonly countryCode: string | null;
  readonly countryName: string | null;
  readonly surface: 'land' | 'maritime' | 'water';
  readonly watchedSiteId: string | null;
  readonly iata: string | null;
  readonly iataMatchers: IataMatchers | null;
  readonly icao: string | null;
  readonly icaoRegex: RegExp | null;
}

export interface SpacetimeResolution {
  readonly resolvedSpacetime: ResolvedSpacetime | null;
  readonly claimCategory: ClaimCategory;
  readonly placeLabel: string;
  readonly countryCode: string | null;
  readonly countryName: string | null;
  readonly surface: 'land' | 'maritime' | 'water' | null;
  readonly nearbyWatchedSiteId: string | null;
  readonly targetAirportIata?: string | null;
  readonly targetAirportIcao?: string | null;
  readonly targetAirportConflict?: boolean;
  readonly isCountryScoped?: boolean;
  readonly claimedMagnitude?: number | null;
  readonly isPowerGridClaim?: boolean;
  readonly isExplicitClosureClaim?: boolean;
  readonly abstentionReason: string | null;
}

export interface ResolveClaimSpacetimeDeps {
  readonly nowMs?: number;
  readonly request?: Request;
  readonly allowLiveGeocode?: boolean;
  readonly deadlineMs?: number;
  readonly fetchFn?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly readCache?: typeof readCachedJson;
  readonly cachedFetch?: typeof cachedFetchJsonWithMeta;
  readonly checkRateLimit?: typeof checkScopedRateLimit;
  readonly watchedSites?: readonly WatchedSite[];
}

/** Great-circle WGS84 distance in kilometers. */
export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function extractClaimedMagnitude(claim: string, category: ClaimCategory): number | null {
  const explicitMag =
    /\b(?:magnitude|mag\.?)(?:\s*[-:]\s*|\s+)(\d+(?:\.\d+)?)\b/i.exec(claim) ??
    /\b(\d+(?:\.\d+)?)\s*-?\s*magnitude\b/i.exec(claim);
  const shortMag =
    category === 'seismic_event'
      ? /\b(?:M\s?w|Mw)(?:\s*[-:]\s*|\s*)(\d{1,2}(?:\.\d+)?)\b|\bM(?:\s*[-:]\s*|\s?)(\d{1,2}(?:\.\d+)?)\b/i.exec(
          claim,
        )
      : null;
  const raw = explicitMag?.[1] ?? shortMag?.[1] ?? shortMag?.[2];
  if (!raw) return null;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 10 ? parsed : null;
}

export function detectPowerGridClaim(claim: string): boolean {
  const explicitGridTerms =
    /\b((?:power|electric|electricity|electrical|mains|voltage|energy|utility)\s+(?:outages?|grid|grids?|supply|failures?|blackouts?|cuts?|collapse|down|disruption)|grid\s+(?:failure|outages?|blackouts?|collapse|down)s?|without\s+(?:power|electricity)|substation|load[-\s]?shed\w*|rolling\s+blackouts?)\b/i.test(
      claim,
    );
  if (explicitGridTerms) return true;
  if (!/\b(outages?|blackouts?)\b/i.test(claim)) return false;
  return !/\b(internet|bgp|telecom|telecommunications|isp|dns|routing|network|connectivity|cellular|mobile\s+data|broadband|wi-?fi|cyber|(?:fiber|fibre|subsea|undersea|submarine|internet|telecom|telecommunications|network|data|communications)\s+cables?)\b/i.test(
    claim,
  );
}

const EXPLICIT_AIRSPACE_STANDALONE_CLOSURE_RE = /\b(ground\s+stop|no[-\s]?fly\s+zone)\b/i;
const AIRSPACE_CLAUSE_SPLIT_RE =
  /[,.;]|\b(?:after|because|following|amid|due\s+to|while|when|since|causing|causes|caused|prompting|leading\s+to|triggering|sparking)\b/i;
const NON_AVIATION_INFRA_SRC =
  '(?:roads?|highways?|streets?|bridges?|tunnels?|rails?|railways?|trains?|subway|metro|lanes?|parking|checkpoints?|borders?)';
const AVIATION_SUBJECT_CORE_SRC =
  '(?:airspace|airports?|runways?|tarmacs?|airfields?|flights?|departures?|arrivals?|landings?|takeoffs?|air\\s+traffic|aviation|airlines?|aircraft|planes?|jets?)';
const CLOSURE_TERM_SRC =
  '(?:closed|closure|closures|closes|close|closing|grounded|grounds|grounding|halted|halts|halt|halting|suspended|suspends|suspend|suspending|shutdown|shutdowns|shut\\s+down|shuts\\s+down|shutting\\s+down|shut|shuts|blocked|blocks|block|blocking|out\\s+of\\s+service|unusable|inoperable|no\\s+flights?|no\\s+landings?|no\\s+takeoffs?)';
const AVIATION_NOTAM_DIRECT_CLOSURE_RE = new RegExp(
  `\\b(?:notams?|tfrs?)(?:\\s*:\\s*|\\s+)${CLOSURE_TERM_SRC}\\b`,
  'i',
);
const AVIATION_SUBJECT_BEFORE_CLOSURE_RE = new RegExp(
  `\\b${AVIATION_SUBJECT_CORE_SRC}(?:\\s*:\\s*|\\s+)(?:(?!delays?\\b|delayed\\b|disrupt\\w*\\b|${NON_AVIATION_INFRA_SRC}\\b)[\\w'/-]+(?:\\s*:\\s*|\\s+)){0,4}${CLOSURE_TERM_SRC}\\b`,
  'i',
);
const AVIATION_CLOSURE_BEFORE_SUBJECT_RE = new RegExp(
  `(?<!\\b${NON_AVIATION_INFRA_SRC}\\s+)\\b${CLOSURE_TERM_SRC}\\s+(?:(?:of|on|to|for|down|all|the|some|most|local|regional|national)\\s+){0,2}(?:(?!near\\b|around\\b|outside\\b|by\\b|as\\b|delays?\\b|delayed\\b|disrupt\\w*\\b|${NON_AVIATION_INFRA_SRC}\\b)[\\w'/-]+\\s+){0,2}${AVIATION_SUBJECT_CORE_SRC}\\b`,
  'i',
);

export function detectExplicitAirspaceClosureClaim(claim: string, category: ClaimCategory): boolean {
  if (category !== 'airspace_closure') return false;
  for (const clause of claim.split(AIRSPACE_CLAUSE_SPLIT_RE)) {
    if (
      EXPLICIT_AIRSPACE_STANDALONE_CLOSURE_RE.test(clause) ||
      AVIATION_NOTAM_DIRECT_CLOSURE_RE.test(clause) ||
      AVIATION_SUBJECT_BEFORE_CLOSURE_RE.test(clause) ||
      AVIATION_CLOSURE_BEFORE_SUBJECT_RE.test(clause)
    ) {
      return true;
    }
  }
  return false;
}

export function defaultRadiusKm(category: ClaimCategory): number {
  switch (category) {
    case 'fire_industrial':
    case 'kinetic_strike':
      return 35;
    case 'maritime_incident':
      return 75;
    case 'airspace_closure':
    case 'seismic_event':
      return 100;
    case 'infra_outage':
      return 150;
    default:
      return 50;
  }
}

export function buildClaimWindow(
  claimedAtMs: number | undefined,
  nowMs: number,
): { readonly windowStartMs: number; readonly windowEndMs: number } {
  const anchorMs = typeof claimedAtMs === 'number' && Number.isFinite(claimedAtMs) ? claimedAtMs : nowMs;
  return {
    windowStartMs: anchorMs - CLAIM_LOOKBACK_MS,
    windowEndMs: anchorMs + CLAIM_LOOKAHEAD_MS,
  };
}

function normalizeMatchText(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

let memoizedDefaultSites: readonly WatchedSite[] | null = null;
function defaultWatchedSites(): readonly WatchedSite[] {
  if (!memoizedDefaultSites) {
    memoizedDefaultSites = composeWatchedSites();
  }
  return memoizedDefaultSites;
}

const EXCLUDED_CATALOG_WATCHED_SITE_IDS = new Set([
  'hotspot:sahel',
  'hotspot:horn_africa',
  'hotspot:pak_afghan',
  'hotspot:haiti',
  'hotspot:mexico',
  'hotspot:dc',
  'hotspot:wall_street',
  'hotspot:silicon_valley',
  'reservoir:caspian',
]);

function shouldExcludeWatchedSiteFromCatalog(site: WatchedSite): boolean {
  if (EXCLUDED_CATALOG_WATCHED_SITE_IDS.has(site.id)) return true;
  if (site.origins.length > 0 && site.origins.every((origin) => origin.list === 'conflict-zone')) {
    return true;
  }
  if (site.origins.length === 0 && site.id.startsWith('conflict-zone:')) {
    return true;
  }
  return false;
}

function compilePhrase(phrase: string): CompiledPhrase {
  return {
    length: phrase.length,
    regex: new RegExp(`(?:^|\\s)${escapeRegExp(phrase)}(?:$|\\s)`),
  };
}

function compileIataMatchers(iata: string): IataMatchers {
  const escaped = escapeRegExp(iata);
  return {
    upperRegex: new RegExp(`\\b${escaped}\\b`),
    explicitRegex: new RegExp(
      `\\b(?:closes|closed|closing|shuts|shut|shutting|halts|halted|halting|suspends|suspended|suspending|grounds|grounded|grounding|at|for)\\s+${escaped}\\s+(?:airport|runway|runways|airfield|tarmac|terminal|notam|notams|ground\\s+stop)\\b|\\b(?:(?:airport|airfield|terminal|runway|runways|tarmac|notam|notams|ground\\s+stop)\\s+(?:at|for)|notam\\s+(?:closes|closed|closing))\\s+${escaped}\\b`,
      'i',
    ),
    qualifiedRegex: AMBIGUOUS_LOWERCASE_IATA.has(iata.toLowerCase())
      ? null
      : new RegExp(
          `\\b${escaped}\\s+(?:airport|runway|runways|airspace|airfield|tarmac|terminal|notam|notams|hub|ground\\s+stop)\\b|\\b(?:airport|airfield|terminal|runway|runways)\\s+${escaped}\\b`,
          'i',
        ),
  };
}

function buildCatalog(watchedSites: readonly WatchedSite[]): CatalogEntry[] {
  const entries: CatalogEntry[] = [];

  for (const site of watchedSites) {
    if (shouldExcludeWatchedSiteFromCatalog(site)) continue;
    const rawNames = [site.name, site.name.replace(/\([^)]*\)/g, '').trim()];
    const aliases = [...new Set(rawNames.map(normalizeMatchText).filter((name) => name.length >= 4))];
    entries.push({
      label: site.name,
      aliases,
      aliasMatchers: aliases.map(compilePhrase),
      cityAliasMatcher: null,
      cityNormalized: null,
      lat: site.lat,
      lon: site.lon,
      countryCode: site.countryCode,
      countryName: null,
      surface: site.surface,
      watchedSiteId: site.id,
      iata: null,
      iataMatchers: null,
      icao: null,
      icaoRegex: null,
    });
  }

  for (const cp of CHOKEPOINT_REGISTRY) {
    const rawNames = [cp.displayName, cp.relayName, cp.portwatchName];
    const aliases = [...new Set(rawNames.map(normalizeMatchText).filter((name) => name.length >= 4))];
    entries.push({
      label: cp.displayName,
      aliases,
      aliasMatchers: aliases.map(compilePhrase),
      cityAliasMatcher: null,
      cityNormalized: null,
      lat: cp.lat,
      lon: cp.lon,
      countryCode: null,
      countryName: null,
      surface: 'maritime',
      watchedSiteId: null,
      iata: null,
      iataMatchers: null,
      icao: null,
      icaoRegex: null,
    });
  }

  for (const airport of MONITORED_AIRPORTS) {
    const aliases = [...new Set([normalizeMatchText(airport.name)].filter((name) => name.length >= 4))];
    const cityNormalized = normalizeMatchText(airport.city);
    const normalizedCityAirport = cityNormalized ? normalizeMatchText(`${cityNormalized} airport`) : '';
    entries.push({
      label: `${airport.name} (${airport.iata})`,
      aliases,
      aliasMatchers: aliases.map(compilePhrase),
      cityAliasMatcher: normalizedCityAirport.length >= 4 ? compilePhrase(normalizedCityAirport) : null,
      cityNormalized: cityNormalized || null,
      lat: airport.lat,
      lon: airport.lon,
      countryCode: null,
      countryName: airport.country,
      surface: 'land',
      watchedSiteId: null,
      iata: airport.iata,
      iataMatchers: compileIataMatchers(airport.iata),
      icao: airport.icao,
      icaoRegex: new RegExp(`\\b${escapeRegExp(airport.icao)}\\b`, 'i'),
    });
  }

  return entries;
}

let memoizedDefaultCatalog: CatalogEntry[] | null = null;
function getCatalog(watchedSites: readonly WatchedSite[] | undefined): CatalogEntry[] {
  if (watchedSites) return buildCatalog(watchedSites);
  if (!memoizedDefaultCatalog) memoizedDefaultCatalog = buildCatalog(defaultWatchedSites());
  return memoizedDefaultCatalog;
}

export function findNearestWatchedSite(
  lat: number,
  lon: number,
  maxKm = NEARBY_WATCHED_SITE_KM,
  watchedSites: readonly WatchedSite[] = defaultWatchedSites(),
): { readonly site: WatchedSite; readonly distanceKm: number } | null {
  let best: { site: WatchedSite; distanceKm: number } | null = null;
  for (const site of watchedSites) {
    const distanceKm = haversineKm(lat, lon, site.lat, site.lon);
    if (distanceKm <= maxKm && (!best || distanceKm < best.distanceKm)) {
      best = { site, distanceKm };
    }
  }
  return best;
}

function findUniqueAirportCountry(lat: number, lon: number, maxKm = 50): string | null {
  const countries = new Set<string>();
  for (const airport of MONITORED_AIRPORTS) {
    if (haversineKm(lat, lon, airport.lat, airport.lon) <= maxKm) {
      const iso2 = normalizeCountryToIso2(airport.country);
      if (iso2) countries.add(iso2);
    }
  }
  return countries.size === 1 ? ([...countries][0] ?? null) : null;
}

function resolveUniqueCountryIso2FromCoords(lat: number, lon: number): string | null {
  const matches: string[] = [];
  for (const [iso2, bbox] of Object.entries(COUNTRY_BBOXES)) {
    const [south, west, north, east] = bbox;
    const inLat = lat >= south && lat <= north;
    const inLon = west <= east ? lon >= west && lon <= east : lon >= west || lon <= east;
    if (inLat && inLon) {
      matches.push(iso2);
    }
  }
  return matches.length === 1 ? (normalizeCountryToIso2(matches[0]) ?? null) : null;
}

interface CatalogMatch {
  readonly entry: CatalogEntry;
  readonly matchedLength: number;
}

const AMBIGUOUS_LOWERCASE_IATA = new Set([
  'add', 'ade', 'alp', 'amm', 'bah', 'ben', 'bog', 'bom', 'bos', 'can', 'dam', 'dar',
  'del', 'den', 'doh', 'dub', 'fra', 'hel', 'ist', 'las', 'lax', 'lim', 'lis', 'los',
  'mad', 'med', 'mel', 'mex', 'mia', 'ord', 'sah', 'saw', 'sea', 'sin', 'syd', 'tun', 'vie',
]);

function hasAviationContext(claim: string, category: ClaimCategory): boolean {
  return (
    category === 'airspace_closure' ||
    /\b(airport|airspace|notam|flight|flights|runway|tarmac)\b/i.test(claim)
  );
}

function matchesCompiledIata(claim: string, matchers: IataMatchers, aviationContext: boolean): boolean {
  if (!aviationContext) return false;
  if (matchers.upperRegex.test(claim)) return true;
  if (matchers.explicitRegex.test(claim)) return true;
  if (!matchers.qualifiedRegex) return false;
  return matchers.qualifiedRegex.test(claim);
}

interface CompiledAirport {
  readonly airport: (typeof MONITORED_AIRPORTS)[number];
  readonly nameMatcher: CompiledPhrase | null;
  readonly cityAirportMatcher: CompiledPhrase | null;
  readonly iataMatchers: IataMatchers;
  readonly icaoRegex: RegExp;
}

const COMPILED_AIRPORTS: readonly CompiledAirport[] = MONITORED_AIRPORTS.map((airport) => {
  const normalizedName = normalizeMatchText(airport.name);
  const normalizedCityAirport = airport.city.trim()
    ? normalizeMatchText(`${airport.city} airport`)
    : '';
  return {
    airport,
    nameMatcher: normalizedName.length >= 4 ? compilePhrase(normalizedName) : null,
    cityAirportMatcher: normalizedCityAirport.length >= 4 ? compilePhrase(normalizedCityAirport) : null,
    iataMatchers: compileIataMatchers(airport.iata),
    icaoRegex: new RegExp(`\\b${escapeRegExp(airport.icao)}\\b`, 'i'),
  };
});

function matchNamedAirports(claim: string, category: ClaimCategory): readonly (typeof MONITORED_AIRPORTS)[number][] {
  const normalizedClaim = normalizeMatchText(claim);
  const aviationContext = hasAviationContext(claim, category);
  const specificMatches: (typeof MONITORED_AIRPORTS)[number][] = [];
  const specificCities = new Set<string>();
  for (const compiled of COMPILED_AIRPORTS) {
    const matchedName = compiled.nameMatcher?.regex.test(normalizedClaim) ?? false;
    const matchedIata = matchesCompiledIata(claim, compiled.iataMatchers, aviationContext);
    const matchedIcao = compiled.icaoRegex.test(claim);
    if (matchedName || matchedIata || matchedIcao) {
      specificMatches.push(compiled.airport);
      const cityNorm = normalizeMatchText(compiled.airport.city);
      if (cityNorm) specificCities.add(cityNorm);
    }
  }

  const cityMatches: (typeof MONITORED_AIRPORTS)[number][] = [];
  for (const compiled of COMPILED_AIRPORTS) {
    const cityNorm = normalizeMatchText(compiled.airport.city);
    if (cityNorm && specificCities.has(cityNorm)) continue;
    if (compiled.cityAirportMatcher?.regex.test(normalizedClaim)) {
      cityMatches.push(compiled.airport);
    }
  }
  return [...specificMatches, ...cityMatches];
}

function matchCatalogEntries(claim: string, category: ClaimCategory, catalog: readonly CatalogEntry[]): CatalogMatch[] {
  const normalizedClaim = normalizeMatchText(claim);
  const aviationContext = hasAviationContext(claim, category);

  const matches: Array<CatalogMatch & { readonly isCityOnlyAirport: boolean }> = [];
  for (const entry of catalog) {
    let specificLen = 0;
    for (const matcher of entry.aliasMatchers) {
      if (matcher.regex.test(normalizedClaim) && matcher.length > specificLen) {
        specificLen = matcher.length;
      }
    }
    if (
      entry.iata &&
      entry.iataMatchers &&
      matchesCompiledIata(claim, entry.iataMatchers, aviationContext)
    ) {
      if (specificLen < entry.iata.length) {
        specificLen = entry.iata.length;
      }
    }
    if (entry.icao && entry.icaoRegex?.test(claim)) {
      if (specificLen < entry.icao.length) {
        specificLen = entry.icao.length;
      }
    }
    if (specificLen > 0) {
      matches.push({ entry, matchedLength: specificLen, isCityOnlyAirport: false });
      continue;
    }
    if (entry.cityAliasMatcher?.regex.test(normalizedClaim)) {
      matches.push({ entry, matchedLength: entry.cityAliasMatcher.length, isCityOnlyAirport: true });
    }
  }

  const specificAirportCities = new Set<string>();
  for (const m of matches) {
    if (m.entry.iata !== null && !m.isCityOnlyAirport && m.entry.cityNormalized) {
      specificAirportCities.add(m.entry.cityNormalized);
    }
  }
  const filtered =
    specificAirportCities.size > 0
      ? matches.filter(
          (m) =>
            !m.isCityOnlyAirport ||
            !m.entry.cityNormalized ||
            !specificAirportCities.has(m.entry.cityNormalized),
        )
      : matches;

  filtered.sort(
    (a, b) =>
      Number(b.entry.iata !== null && !b.isCityOnlyAirport) -
        Number(a.entry.iata !== null && !a.isCityOnlyAirport) ||
      b.matchedLength - a.matchedLength ||
      a.entry.label.localeCompare(b.entry.label),
  );
  return filtered.map(({ entry, matchedLength }) => ({ entry, matchedLength }));
}

function cleanCandidatePhrase(raw: string): string {
  const tokens = raw
    .replace(/[,.;:!?()[\]"“”]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  while (tokens.length > 0 && GENERIC_PLACE_STOPWORDS.has(tokens[0]!.toLowerCase())) {
    tokens.shift();
  }
  while (tokens.length > 0 && GENERIC_PLACE_STOPWORDS.has(tokens[tokens.length - 1]!.toLowerCase())) {
    tokens.pop();
  }
  return tokens.slice(0, 4).join(' ').slice(0, MAX_PLACE_PHRASE_CHARS).trim();
}

/** Extracts the strongest candidate geographic phrase from a claim for bounded geocoder lookup. */
export function extractCandidatePlacePhrase(claim: string): string | null {
  const normalizedClaim = claim.normalize('NFC');
  const prepRe = /(?<![\p{L}\p{N}])(?:in|near|at|off|around|over|across|outside|beside|towards)\s+([\p{L}\p{N}'’-]+(?:\s+(?:of|the|el|al|[\p{L}\p{N}'’-]+)){0,4})/giu;
  for (const match of normalizedClaim.matchAll(prepRe)) {
    const cleaned = cleanCandidatePhrase(match[1] ?? '');
    if (cleaned.length >= 2) return cleaned;
  }

  const properSeqRe = /(?<![\p{L}\p{N}])(\p{Lu}[\p{L}\p{N}'’-]+(?:\s+(?:of|the|el|al|\p{Lu}[\p{L}\p{N}'’-]+)){0,3})(?![\p{L}\p{N}])/gu;
  for (const match of normalizedClaim.matchAll(properSeqRe)) {
    const cleaned = cleanCandidatePhrase(match[1] ?? '');
    if (cleaned.length >= 3) return cleaned;
  }

  return null;
}

async function resolveGeocoderCandidates(
  phrase: string,
  deps: ResolveClaimSpacetimeDeps,
): Promise<{ readonly places: PlaceMatch[]; readonly abstentionReason: string | null }> {
  const query = normalizePlaceQuery(phrase);
  if (query.length < 2) {
    return { places: [], abstentionReason: 'location_unresolved' };
  }

  const readCache = deps.readCache ?? readCachedJson;
  const cachedFetch = deps.cachedFetch ?? cachedFetchJsonWithMeta;

  const cacheKey = await placeSearchCacheKey(query);
  const cached = await readCache(cacheKey, false);
  if (cached.status === 'hit') {
    if (Array.isArray(cached.value)) {
      const valid = cached.value.filter(
        (p): p is PlaceMatch =>
          Boolean(p) &&
          typeof p === 'object' &&
          Number.isFinite((p as PlaceMatch).lat) &&
          Number.isFinite((p as PlaceMatch).lon) &&
          typeof (p as PlaceMatch).name === 'string',
      );
      return { places: valid, abstentionReason: valid.length > 0 ? null : 'location_unresolved' };
    }
    return { places: [], abstentionReason: 'location_unresolved' };
  }

  if (deps.allowLiveGeocode === false || !deps.request) {
    return {
      places: [],
      abstentionReason: cached.status === 'error' ? 'geocoder_unavailable' : 'geocoder_cache_miss',
    };
  }

  const remainingMs = deps.deadlineMs !== undefined ? deps.deadlineMs - Date.now() : GEOCODE_TIMEOUT_MS;
  if (remainingMs <= 400) {
    return { places: [], abstentionReason: 'geocoder_budget_exhausted' };
  }

  try {
    const callerKey = placeSearchCallerKey(deps.request);
    const timeoutMs = Math.max(250, Math.min(GEOCODE_TIMEOUT_MS, remainingMs));
    const result = await cachedFetch<PlaceMatch[]>(
      cacheKey,
      GEOCODE_FOUND_TTL_SECONDS,
      () =>
        fetchNominatimPlaces(query, callerKey, {
          timeoutMs,
          deadlineMs: deps.deadlineMs,
          fetchFn: deps.fetchFn,
          checkRateLimit: deps.checkRateLimit,
        }),
      GEOCODE_NOT_FOUND_TTL_SECONDS,
      {
        cacheFetcherErrors: false,
        isCallerLocalError: isCallerBudgetRefusal,
      },
    );

    const places = result.data ?? [];
    return { places, abstentionReason: places.length > 0 ? null : 'location_unresolved' };
  } catch (error) {
    if (error instanceof GeocoderBudgetError) {
      return { places: [], abstentionReason: 'geocoder_budget_exhausted' };
    }
    if (error instanceof ApiError) {
      return {
        places: [],
        abstentionReason: error.statusCode === 429 ? 'geocoder_rate_limited' : 'geocoder_unavailable',
      };
    }
    return { places: [], abstentionReason: 'geocoder_unavailable' };
  }
}

/** Resolves claim spacetime using explicit coordinates, local catalogs, or bounded Nominatim lookup. */
export async function resolveClaimSpacetime(
  input: {
    readonly claim: string;
    readonly lat?: number;
    readonly lon?: number;
    readonly claimedAtMs?: number;
  },
  deps: ResolveClaimSpacetimeDeps = {},
): Promise<SpacetimeResolution> {
  const nowMs = deps.nowMs ?? Date.now();
  const claimCategory = classifyClaimCategory(input.claim);
  const radiusKm = defaultRadiusKm(claimCategory);
  const { windowStartMs, windowEndMs } = buildClaimWindow(input.claimedAtMs, nowMs);
  const watchedSites = deps.watchedSites ?? defaultWatchedSites();
  const claimedMagnitude = extractClaimedMagnitude(input.claim, claimCategory);
  const isPowerGridClaim = detectPowerGridClaim(input.claim);
  const isExplicitClosureClaim = detectExplicitAirspaceClosureClaim(input.claim, claimCategory);

  // Reject claims with no physically observable phenomenon before coordinate pinning or resolution.
  if (claimCategory === 'general') {
    return {
      resolvedSpacetime: null,
      claimCategory,
      placeLabel: '',
      countryCode: null,
      countryName: null,
      surface: null,
      nearbyWatchedSiteId: null,
      targetAirportIata: null,
      targetAirportIcao: null,
      targetAirportConflict: false,
      isCountryScoped: false,
      claimedMagnitude,
      isPowerGridClaim,
      isExplicitClosureClaim,
      abstentionReason: 'claim_not_physically_observable',
    };
  }

  // Priority 1: Explicit valid coordinates supplied by caller.
  if (
    typeof input.lat === 'number' &&
    Number.isFinite(input.lat) &&
    typeof input.lon === 'number' &&
    Number.isFinite(input.lon)
  ) {
    const nearest = findNearestWatchedSite(input.lat, input.lon, NEARBY_WATCHED_SITE_KM, watchedSites);
    const derivedSurface =
      nearest?.site.surface === 'land'
        ? 'land'
        : nearest?.site.surface === 'maritime'
          ? 'maritime'
          : classifyUkmtoWaterSurface(input.lat, input.lon);
    const namedAirports = matchNamedAirports(input.claim, claimCategory);
    const targetAirportIata = namedAirports.length === 1 ? namedAirports[0]!.iata : null;
    const targetAirportIcao = namedAirports.length === 1 ? namedAirports[0]!.icao : null;
    const targetAirportConflict = namedAirports.length > 1;
    const countryCode =
      normalizeCountryToIso2(nearest?.site.countryCode) ??
      findUniqueAirportCountry(input.lat, input.lon) ??
      resolveUniqueCountryIso2FromCoords(input.lat, input.lon);
    return {
      resolvedSpacetime: {
        lat: input.lat,
        lon: input.lon,
        radiusKm,
        windowStartMs,
        windowEndMs,
        source: 'explicit',
        locationConfidence: 1.0,
      },
      claimCategory,
      placeLabel: nearest?.site.name ?? '',
      countryCode,
      countryName: null,
      surface: derivedSurface,
      nearbyWatchedSiteId: nearest?.site.id ?? null,
      targetAirportIata,
      targetAirportIcao,
      targetAirportConflict,
      isCountryScoped: false,
      claimedMagnitude,
      isPowerGridClaim,
      isExplicitClosureClaim,
      abstentionReason: null,
    };
  }

  // Priority 2: Curated local catalogs (zero external network cost).
  const catalogMatches = matchCatalogEntries(input.claim, claimCategory, getCatalog(deps.watchedSites));
  if (catalogMatches.length > 0) {
    const clusters: CatalogMatch[] = [];
    for (const match of catalogMatches) {
      const merges = clusters.some(
        (existing) =>
          haversineKm(existing.entry.lat, existing.entry.lon, match.entry.lat, match.entry.lon) <=
          CLUSTER_MERGE_DISTANCE_KM,
      );
      if (!merges) {
        clusters.push(match);
      }
    }

    const primary = clusters[0]!.entry;
    if (clusters.length === 1) {
      const namedAirports = matchNamedAirports(input.claim, claimCategory);
      const targetAirportIata = namedAirports.length === 1 ? namedAirports[0]!.iata : null;
      const targetAirportIcao = namedAirports.length === 1 ? namedAirports[0]!.icao : null;
      const targetAirportConflict = namedAirports.length > 1;
      const nearest =
        primary.watchedSiteId !== null
          ? null
          : findNearestWatchedSite(primary.lat, primary.lon, NEARBY_WATCHED_SITE_KM, watchedSites);
      const countryCode =
        normalizeCountryToIso2(primary.countryCode) ??
        normalizeCountryToIso2(primary.countryName) ??
        normalizeCountryToIso2(nearest?.site.countryCode) ??
        findUniqueAirportCountry(primary.lat, primary.lon) ??
        resolveUniqueCountryIso2FromCoords(primary.lat, primary.lon);
      return {
        resolvedSpacetime: {
          lat: primary.lat,
          lon: primary.lon,
          radiusKm,
          windowStartMs,
          windowEndMs,
          source: 'cluster',
          locationConfidence: 0.85,
        },
        claimCategory,
        placeLabel: primary.label,
        countryCode,
        countryName: primary.countryName,
        surface: primary.surface,
        nearbyWatchedSiteId: primary.watchedSiteId ?? nearest?.site.id ?? null,
        targetAirportIata,
        targetAirportIcao,
        targetAirportConflict,
        isCountryScoped: false,
        claimedMagnitude,
        isPowerGridClaim,
        isExplicitClosureClaim,
        abstentionReason: null,
      };
    }

    return {
      resolvedSpacetime: {
        lat: primary.lat,
        lon: primary.lon,
        radiusKm,
        windowStartMs,
        windowEndMs,
        source: 'abstained',
        locationConfidence: 0.55,
      },
      claimCategory,
      placeLabel: primary.label,
      countryCode: null,
      countryName: null,
      surface: null,
      nearbyWatchedSiteId: null,
      targetAirportIata: null,
      targetAirportIcao: null,
      isCountryScoped: false,
      claimedMagnitude,
      isPowerGridClaim,
      isExplicitClosureClaim,
      abstentionReason: 'ambiguous_multiple_locations',
    };
  }

  // Priority 3: Bounded Nominatim search (shared cache + rate-limit bucket with search-place.ts).
  const phrase = extractCandidatePlacePhrase(input.claim);
  if (!phrase) {
    return {
      resolvedSpacetime: null,
      claimCategory,
      placeLabel: '',
      countryCode: null,
      countryName: null,
      surface: null,
      nearbyWatchedSiteId: null,
      isCountryScoped: false,
      claimedMagnitude,
      isPowerGridClaim,
      isExplicitClosureClaim,
      abstentionReason: 'location_unresolved',
    };
  }

  const { places, abstentionReason } = await resolveGeocoderCandidates(phrase, deps);
  if (places.length === 0) {
    return {
      resolvedSpacetime: null,
      claimCategory,
      placeLabel: '',
      countryCode: null,
      countryName: null,
      surface: null,
      nearbyWatchedSiteId: null,
      isCountryScoped: false,
      claimedMagnitude,
      isPowerGridClaim,
      isExplicitClosureClaim,
      abstentionReason: abstentionReason ?? 'location_unresolved',
    };
  }

  const primary = places[0]!;
  const conflictingCandidate = places.slice(1).find(
    (other) => haversineKm(primary.lat, primary.lon, other.lat, other.lon) > CLUSTER_MERGE_DISTANCE_KM,
  );
  if (conflictingCandidate) {
    return {
      resolvedSpacetime: {
        lat: primary.lat,
        lon: primary.lon,
        radiusKm,
        windowStartMs,
        windowEndMs,
        source: 'abstained',
        locationConfidence: 0.55,
      },
      claimCategory,
      placeLabel: primary.name,
      countryCode: null,
      countryName: null,
      surface: null,
      nearbyWatchedSiteId: null,
      isCountryScoped: false,
      claimedMagnitude,
      isPowerGridClaim,
      isExplicitClosureClaim,
      abstentionReason: 'ambiguous_geocoder_candidates',
    };
  }

  const kind = primary.kind.toLowerCase();
  const isCoarsePlace = COARSE_PLACE_KINDS.has(kind);
  const coarseAllowed = isCoarsePlace && claimCategory === 'infra_outage' && kind === 'country';
  if (isCoarsePlace && !coarseAllowed) {
    return {
      resolvedSpacetime: {
        lat: primary.lat,
        lon: primary.lon,
        radiusKm,
        windowStartMs,
        windowEndMs,
        source: 'abstained',
        locationConfidence: 0.60,
      },
      claimCategory,
      placeLabel: primary.name,
      countryCode: null,
      countryName: null,
      surface: null,
      nearbyWatchedSiteId: null,
      isCountryScoped: false,
      claimedMagnitude,
      isPowerGridClaim,
      isExplicitClosureClaim,
      abstentionReason: 'coarse_region_below_pin_threshold',
    };
  }

  const nearest = findNearestWatchedSite(primary.lat, primary.lon, NEARBY_WATCHED_SITE_KM, watchedSites);
  const derivedSurface =
    nearest?.site.surface === 'land'
      ? 'land'
      : nearest?.site.surface === 'maritime'
        ? 'maritime'
        : classifyUkmtoWaterSurface(primary.lat, primary.lon);
  const resolvedCountryName = coarseAllowed ? phrase : null;
  const nameParts = primary.name.split(',');
  const geocoderCountry = nameParts[nameParts.length - 1]?.trim() ?? null;
  const countryCode =
    normalizeCountryToIso2(nearest?.site.countryCode) ??
    normalizeCountryToIso2(resolvedCountryName) ??
    normalizeCountryToIso2(geocoderCountry) ??
    findUniqueAirportCountry(primary.lat, primary.lon) ??
    resolveUniqueCountryIso2FromCoords(primary.lat, primary.lon);
  return {
    resolvedSpacetime: {
      lat: primary.lat,
      lon: primary.lon,
      radiusKm,
      windowStartMs,
      windowEndMs,
      source: 'geocoder',
      locationConfidence: Math.max(0.80, DEFAULT_MIN_UNSEEN_LOCATION_CONFIDENCE),
    },
    claimCategory,
    placeLabel: primary.name,
    countryCode,
    countryName: resolvedCountryName,
    surface: derivedSurface,
    nearbyWatchedSiteId: nearest?.site.id ?? null,
    targetAirportIata: null,
    targetAirportIcao: null,
    isCountryScoped: Boolean(coarseAllowed && isCoarsePlace),
    claimedMagnitude,
    isPowerGridClaim,
    isExplicitClosureClaim,
    abstentionReason: null,
  };
}

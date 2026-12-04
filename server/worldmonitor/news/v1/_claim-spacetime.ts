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
  DEFAULT_MIN_UNSEEN_LOCATION_CONFIDENCE,
  type ClaimCategory,
  type ResolvedSpacetime,
} from '../../../../shared/physical-corroboration';
import { composeWatchedSites, type WatchedSite } from '../../../../shared/watched-sites';
import { CHOKEPOINT_REGISTRY } from '../../../../src/config/chokepoint-registry';
import { MONITORED_AIRPORTS } from '../../../../src/config/airports';
import COUNTRY_BBOXES from '../../../../shared/country-bboxes.js';
import { normalizeCountryToIso2 } from '../../../_shared/country-normalize';
import type { checkScopedRateLimit } from '../../../_shared/rate-limit';
import { cachedFetchJsonWithMeta, readCachedJson } from '../../../_shared/redis';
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

interface CatalogEntry {
  readonly label: string;
  readonly aliases: readonly string[];
  readonly lat: number;
  readonly lon: number;
  readonly countryCode: string | null;
  readonly countryName: string | null;
  readonly surface: 'land' | 'maritime' | 'water';
  readonly watchedSiteId: string | null;
  readonly iata: string | null;
  readonly icao: string | null;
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

/** Deterministic physical claim category classification ordered from specific to general. */
export function classifyClaimCategory(claim: string): ClaimCategory {
  if (
    /\b(airspace|notam|airport|runway|ground stop|flight|flights|tarmac|airfield)\b/i.test(claim) &&
    /\b(notam|ground stop|tfr|closed|closure|closes|closing|grounded|halted|suspended|diverted|restricted|restriction|shutdown|blocked|delays?|delayed|cancelled|canceled|disrupted|disruption)\b/i.test(claim)
  ) {
    return 'airspace_closure';
  }
  if (/\b(tanker|vessel|ship|shipping|ukmto|maritime|strait|hormuz|bab el-?mandeb|suez|malacca|bosporus|bosphorus|harbour|harbor|cargo|frigate|navy|red sea)\b/i.test(claim)) {
    return 'maritime_incident';
  }
  if (/\b(internet|outage|blackout|telecom|fiber|fibre|submarine cable|undersea cable|bgp|connectivity|power outage|grid failure)\b/i.test(claim)) {
    return 'infra_outage';
  }
  if (/\b(strike|strikes|airstrike|airstrikes|missile|missiles|drone|drones|bombing|bombed|shelling|artillery|explosion|blast|attack|hit)\b/i.test(claim)) {
    return 'kinetic_strike';
  }
  if (/\b(wildfire|blaze|fire|arson|burning|conflagration|factory fire)\b/i.test(claim)) {
    return 'fire_industrial';
  }
  return 'general';
}

export function defaultRadiusKm(category: ClaimCategory): number {
  switch (category) {
    case 'fire_industrial':
    case 'kinetic_strike':
      return 35;
    case 'maritime_incident':
      return 75;
    case 'airspace_closure':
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

function containsWholePhrase(haystack: string, phrase: string): boolean {
  if (!haystack || phrase.length < 4) return false;
  const re = new RegExp(`(?:^|\\s)${escapeRegExp(phrase)}(?:$|\\s)`);
  return re.test(haystack);
}

let memoizedDefaultSites: readonly WatchedSite[] | null = null;
function defaultWatchedSites(): readonly WatchedSite[] {
  if (!memoizedDefaultSites) {
    memoizedDefaultSites = composeWatchedSites();
  }
  return memoizedDefaultSites;
}

function buildCatalog(watchedSites: readonly WatchedSite[]): CatalogEntry[] {
  const entries: CatalogEntry[] = [];

  for (const site of watchedSites) {
    const rawNames = [site.name, site.name.replace(/\([^)]*\)/g, '').trim()];
    const aliases = [...new Set(rawNames.map(normalizeMatchText).filter((name) => name.length >= 4))];
    entries.push({
      label: site.name,
      aliases,
      lat: site.lat,
      lon: site.lon,
      countryCode: site.countryCode,
      countryName: null,
      surface: site.surface,
      watchedSiteId: site.id,
      iata: null,
      icao: null,
    });
  }

  for (const cp of CHOKEPOINT_REGISTRY) {
    const rawNames = [cp.displayName, cp.relayName, cp.portwatchName];
    const aliases = [...new Set(rawNames.map(normalizeMatchText).filter((name) => name.length >= 4))];
    entries.push({
      label: cp.displayName,
      aliases,
      lat: cp.lat,
      lon: cp.lon,
      countryCode: null,
      countryName: null,
      surface: 'maritime',
      watchedSiteId: null,
      iata: null,
      icao: null,
    });
  }

  for (const airport of MONITORED_AIRPORTS) {
    const rawNames = [airport.name, `${airport.city} airport`, airport.city];
    const aliases = [...new Set(rawNames.map(normalizeMatchText).filter((name) => name.length >= 4))];
    entries.push({
      label: `${airport.name} (${airport.iata})`,
      aliases,
      lat: airport.lat,
      lon: airport.lon,
      countryCode: null,
      countryName: airport.country,
      surface: 'land',
      watchedSiteId: null,
      iata: airport.iata,
      icao: airport.icao,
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

const MONITORED_AIRPORT_CITY_COUNTS = (() => {
  const counts = new Map<string, number>();
  for (const airport of MONITORED_AIRPORTS) {
    const cityKey = normalizeMatchText(airport.city);
    if (cityKey) counts.set(cityKey, (counts.get(cityKey) ?? 0) + 1);
  }
  return counts;
})();

function matchesAirportIata(claim: string, iata: string, aviationContext: boolean): boolean {
  if (!aviationContext) return false;
  const escaped = escapeRegExp(iata);
  if (new RegExp(`\\b${escaped}\\b`).test(claim)) return true;
  const explicitCodeConstruction =
    new RegExp(
      `\\b(?:closes|closed|closing|shuts|shut|shutting|halts|halted|halting|suspends|suspended|suspending|grounds|grounded|grounding|at|for)\\s+${escaped}\\s+(?:airport|runway|runways|airfield|tarmac|terminal|notam|notams|ground\\s+stop)\\b`,
      'i',
    ).test(claim) ||
    new RegExp(
      `\\b(?:(?:airport|airfield|terminal|runway|runways|tarmac|notam|notams|ground\\s+stop)\\s+(?:at|for)|notam\\s+(?:closes|closed|closing))\\s+${escaped}\\b`,
      'i',
    ).test(claim);
  if (explicitCodeConstruction) return true;
  if (AMBIGUOUS_LOWERCASE_IATA.has(iata.toLowerCase())) return false;
  return (
    new RegExp(
      `\\b${escaped}\\s+(?:airport|runway|runways|airspace|airfield|tarmac|terminal|notam|notams|hub|ground\\s+stop)\\b`,
      'i',
    ).test(claim) ||
    new RegExp(
      `\\b(?:airport|airfield|terminal|runway|runways)\\s+${escaped}\\b`,
      'i',
    ).test(claim)
  );
}

function matchNamedAirports(claim: string, category: ClaimCategory): readonly (typeof MONITORED_AIRPORTS)[number][] {
  const normalizedClaim = normalizeMatchText(claim);
  const aviationContext = hasAviationContext(claim, category);
  const matches: (typeof MONITORED_AIRPORTS)[number][] = [];
  for (const airport of MONITORED_AIRPORTS) {
    const cityKey = normalizeMatchText(airport.city);
    const explicitAliases = [
      normalizeMatchText(airport.name),
      ...(MONITORED_AIRPORT_CITY_COUNTS.get(cityKey) === 1
        ? [normalizeMatchText(`${airport.city} airport`)]
        : []),
    ];
    const matchedName = explicitAliases.some((alias) => alias.length >= 4 && containsWholePhrase(normalizedClaim, alias));
    const matchedIata = matchesAirportIata(claim, airport.iata, aviationContext);
    const matchedIcao = new RegExp(`\\b${escapeRegExp(airport.icao)}\\b`, 'i').test(claim);
    if (matchedName || matchedIata || matchedIcao) {
      matches.push(airport);
    }
  }
  return matches;
}

function matchCatalogEntries(claim: string, category: ClaimCategory, catalog: readonly CatalogEntry[]): CatalogMatch[] {
  const normalizedClaim = normalizeMatchText(claim);
  const aviationContext = hasAviationContext(claim, category);

  const matches: CatalogMatch[] = [];
  for (const entry of catalog) {
    let bestLen = 0;
    for (const alias of entry.aliases) {
      if (containsWholePhrase(normalizedClaim, alias) && alias.length > bestLen) {
        bestLen = alias.length;
      }
    }
    if (entry.iata && matchesAirportIata(claim, entry.iata, aviationContext)) {
      if (bestLen < entry.iata.length) {
        bestLen = entry.iata.length;
      }
    }
    if (entry.icao) {
      const icaoMatch = new RegExp(`\\b${escapeRegExp(entry.icao)}\\b`, 'i').test(claim);
      if (icaoMatch && bestLen < entry.icao.length) {
        bestLen = entry.icao.length;
      }
    }
    if (bestLen > 0) {
      matches.push({ entry, matchedLength: bestLen });
    }
  }

  matches.sort((a, b) => b.matchedLength - a.matchedLength || a.entry.label.localeCompare(b.entry.label));
  return matches;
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

  // Priority 1: Explicit valid coordinates supplied by caller.
  if (
    typeof input.lat === 'number' &&
    Number.isFinite(input.lat) &&
    typeof input.lon === 'number' &&
    Number.isFinite(input.lon)
  ) {
    const nearest = findNearestWatchedSite(input.lat, input.lon, NEARBY_WATCHED_SITE_KM, watchedSites);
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
      surface: nearest?.site.surface ?? null,
      nearbyWatchedSiteId: nearest?.site.id ?? null,
      targetAirportIata,
      targetAirportIcao,
      targetAirportConflict,
      isCountryScoped: false,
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
      abstentionReason: 'coarse_region_below_pin_threshold',
    };
  }

  const nearest = findNearestWatchedSite(primary.lat, primary.lon, NEARBY_WATCHED_SITE_KM, watchedSites);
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
    surface: nearest?.site.surface ?? null,
    nearbyWatchedSiteId: nearest?.site.id ?? null,
    targetAirportIata: null,
    targetAirportIcao: null,
    isCountryScoped: Boolean(coarseAllowed && isCoarsePlace),
    abstentionReason: null,
  };
}

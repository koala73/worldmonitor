/**
 * The places a chat-analyst question names, and which digest headlines cover
 * them (#10863).
 *
 * Retrieval used to match raw question words against titles, so "Latin
 * America" became the keywords `latin` and `america`: the digest's `latam`
 * bucket never matched, "Americans" did, and "brazil" missed "Brazilian".
 * A region phrase now selects its digest category plus headlines that mention
 * a member country; a country name matches through `shared/country-mention.js`
 * (names, aliases, demonyms, exclusions).
 *
 * #12012 added two more ways to name a place. A headline covers a country
 * when it names one of its cities or regions ("Beirut clashes" is Lebanon),
 * through the gazetteer `geo-extract.mjs` already uses for headlines. And a
 * question may name its country in any of the dashboard's languages
 * (`chat-analyst-localized-places.ts`).
 */
import {
  CODE_TOKEN_ALLOWLIST,
  countryDisplayName,
  countryMentionTerms,
  mentionsCountry,
  normalizeMentionText,
  type CountryMentionTerms,
} from '../../../../shared/country-mention.js';
import { resolveCountryCode } from '../../../../shared/country-code-resolve';
import OUTBREAK_PLACES from '../../../../scripts/data/outbreak-places.json';
import OUTBREAK_PLACES_ADMIN1 from '../../../../scripts/data/outbreak-places-admin1.json';
import NEWS_PLACES from '../../../../scripts/shared/news-places.json';
import { extractLocalizedCountries } from './chat-analyst-localized-places';
import {
  getCountryForecastMacroRegion,
  getForecastMacroRegionMembers,
  type ForecastMacroRegionId,
} from '../../../../shared/forecast-macro-regions.js';

interface RegionDefinition {
  label: string;
  /** Digest category key (`news:digest:v1:*` → `categories.<key>`). */
  category: string;
  macroRegions: ForecastMacroRegionId[];
  /**
   * Corrections to the forecast taxonomy, which files countries by strategic
   * theatre: Mexico sits in north-america, North Africa in mena, Malta in
   * mena, Central Asia in europe. A reader asking about "Latin America" or
   * "Africa" means the continent.
   */
  extraMembers?: string[];
  excludedMembers?: string[];
  /**
   * Explicit member list, replacing the taxonomy (a sub-region the taxonomy
   * does not model, such as South America).
   */
  members?: string[];
  /**
   * Whether the digest bucket alone is evidence. Off for sub-regions: the
   * `asia` bucket carries China and Japan stories, which say nothing about
   * South Asia.
   */
  bucketCounts?: boolean;
  /** Lowercase, space-separated, matched as whole tokens. */
  phrases: string[];
}

const REGIONS: RegionDefinition[] = [
  {
    label: 'Latin America',
    category: 'latam',
    macroRegions: ['latam'],
    extraMembers: ['MX'],
    phrases: ['latin america', 'latin american', 'latam'],
  },
  {
    label: 'Central America',
    category: 'latam',
    macroRegions: [],
    members: ['BZ', 'CR', 'GT', 'HN', 'NI', 'PA', 'SV'],
    bucketCounts: false,
    phrases: ['central america', 'central american'],
  },
  {
    label: 'the Caribbean',
    category: 'latam',
    macroRegions: [],
    members: [
      'AG', 'AI', 'AW', 'BB', 'BL', 'BQ', 'BS', 'CU', 'CW', 'DM', 'DO', 'GD', 'GP', 'HT', 'JM',
      'KN', 'KY', 'LC', 'MF', 'MQ', 'MS', 'PR', 'SX', 'TC', 'TT', 'VC', 'VG', 'VI',
    ],
    bucketCounts: false,
    phrases: ['caribbean'],
  },
  {
    label: 'South America',
    category: 'latam',
    macroRegions: [],
    members: ['AR', 'BO', 'BR', 'CL', 'CO', 'EC', 'FK', 'GF', 'GY', 'PE', 'PY', 'SR', 'UY', 'VE'],
    bucketCounts: false,
    phrases: ['south america', 'south american'],
  },
  {
    label: 'the Middle East',
    category: 'middleeast',
    macroRegions: ['mena'],
    excludedMembers: ['MT'],
    phrases: ['middle east', 'middle eastern', 'mena', 'persian gulf', 'gulf states'],
  },
  { label: 'South Asia', category: 'asia', macroRegions: ['south-asia'], bucketCounts: false, phrases: ['south asia', 'south asian'] },
  { label: 'East Asia', category: 'asia', macroRegions: ['east-asia'], bucketCounts: false, phrases: ['east asia', 'east asian'] },
  {
    label: 'Asia',
    category: 'asia',
    macroRegions: ['east-asia', 'south-asia'],
    extraMembers: ['KG', 'KZ', 'TJ', 'TM', 'UZ'],
    phrases: ['asia pacific', 'asia', 'asian', 'apac'],
  },
  {
    label: 'Sub-Saharan Africa',
    category: 'africa',
    macroRegions: ['sub-saharan-africa'],
    bucketCounts: false,
    phrases: ['sub saharan africa', 'sub saharan african'],
  },
  {
    label: 'Africa',
    category: 'africa',
    macroRegions: ['sub-saharan-africa'],
    extraMembers: ['DJ', 'DZ', 'EG', 'LY', 'MA', 'TN'],
    phrases: ['africa', 'african'],
  },
  {
    label: 'Europe',
    category: 'europe',
    macroRegions: ['europe'],
    extraMembers: ['MT'],
    excludedMembers: ['KG', 'KZ', 'TJ', 'TM', 'UZ'],
    phrases: ['europe', 'european'],
  },
];

const REGION_BY_PHRASE = new Map<string, RegionDefinition>(
  REGIONS.flatMap((region) => region.phrases.map((phrase) => [phrase, region] as const)),
);

/**
 * Tokens of three letters or fewer that name a country. Everything else that
 * short is left alone: `resolveCountryCode` accepts any alpha-2/alpha-3 shape,
 * so "can", "per" and "are" would resolve to Canada, Peru and the UAE.
 * Lowercase "us" stays a keyword ("tell us …"); uppercase "US" is the country.
 */
const SHORT_COUNTRY_TOKENS: Record<string, string> = { usa: 'US', uk: 'GB', uae: 'AE', drc: 'CD' };
const UPPERCASE_ONLY_COUNTRY_TOKENS: Record<string, string> = { US: 'US' };

const MAX_PHRASE_TOKENS = 5;
const MAX_SCOPE_COUNTRIES = 4;
const MAX_SCOPE_REGIONS = 3;

export interface GeoCountry {
  code: string;
  label: string;
  terms: CountryMentionTerms;
}

export interface GeoRegion {
  label: string;
  category: string;
  /** The region's own phrases, normalized, for a headline that names it. */
  phrases: string[];
  bucketCounts: boolean;
  members: CountryMentionTerms[];
  /** Forecast macro regions the region spans, for rows filed by theatre. */
  macroRegions: ForecastMacroRegionId[];
}

export interface GeoScope {
  countries: GeoCountry[];
  regions: GeoRegion[];
  /** The question with every place phrase removed, for keyword extraction. */
  residualQuery: string;
}

const termsCache = new Map<string, CountryMentionTerms>();

function termsFor(code: string): CountryMentionTerms {
  let terms = termsCache.get(code);
  if (!terms) {
    terms = countryMentionTerms(code);
    termsCache.set(code, terms);
  }
  return terms;
}

function regionMembers(region: RegionDefinition): string[] {
  const excluded = new Set(region.excludedMembers ?? []);
  const codes = new Set([
    ...(region.members ?? []),
    ...region.macroRegions.flatMap((id) => getForecastMacroRegionMembers(id)),
    ...(region.extraMembers ?? []),
  ]);
  return [...codes].filter((code) => !excluded.has(code));
}

/** A sub-region the taxonomy does not model spans its members' macro regions. */
function regionMacroRegions(region: RegionDefinition, members: string[]): ForecastMacroRegionId[] {
  if (region.macroRegions.length > 0) return region.macroRegions;
  return [...new Set(members.map(getCountryForecastMacroRegion).filter((id) => id !== null))];
}

function resolveCountryPhrase(raw: string[], lower: string): string | null {
  if (raw.length === 1 && lower.length <= 3) {
    return SHORT_COUNTRY_TOKENS[lower] ?? UPPERCASE_ONLY_COUNTRY_TOKENS[raw[0]!] ?? null;
  }
  return resolveCountryCode(lower);
}

export function resolveGeoScope(query: string): GeoScope {
  // Names in another language come out first; what is left is read as English.
  const localized = extractLocalizedCountries(query);
  const wordsOf = (text: string) => text.normalize('NFKD').replace(/\p{Diacritic}/gu, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const tokens = wordsOf(localized.text);
  const countries: GeoCountry[] = [];
  const regions: GeoRegion[] = [];
  const residual: string[] = [];

  for (let i = 0; i < tokens.length;) {
    let consumed = 0;
    for (let n = Math.min(MAX_PHRASE_TOKENS, tokens.length - i); n >= 1 && consumed === 0; n -= 1) {
      const raw = tokens.slice(i, i + n);
      const lower = raw.join(' ').toLowerCase();
      const region = REGION_BY_PHRASE.get(lower);
      if (region) {
        if (regions.length < MAX_SCOPE_REGIONS && !regions.some((r) => r.label === region.label)) {
          const members = regionMembers(region);
          regions.push({
            label: region.label,
            category: region.category,
            phrases: region.phrases,
            bucketCounts: region.bucketCounts ?? true,
            members: members.map(termsFor),
            macroRegions: regionMacroRegions(region, members),
          });
        } else if (regions.length >= MAX_SCOPE_REGIONS) {
          residual.push(...raw);
        }
        consumed = n;
        continue;
      }
      const code = resolveCountryPhrase(raw, lower);
      if (code) {
        const label = countryDisplayName(code);
        if (!label) continue;
        if (countries.length < MAX_SCOPE_COUNTRIES && !countries.some((c) => c.code === code)) {
          countries.push({ code, label, terms: termsFor(code) });
        } else if (countries.length >= MAX_SCOPE_COUNTRIES) {
          // Past the cap the place still narrows retrieval as a plain keyword.
          residual.push(...raw);
        }
        consumed = n;
      }
    }
    if (consumed === 0) {
      residual.push(tokens[i]!);
      consumed = 1;
    }
    i += consumed;
  }

  for (const code of localized.codes) {
    const label = countryDisplayName(code);
    if (!label || countries.some((c) => c.code === code)) continue;
    if (countries.length < MAX_SCOPE_COUNTRIES) countries.push({ code, label, terms: termsFor(code) });
    // Past the cap the country is a plain keyword, as above: its English
    // name, the one a digest headline uses.
    else residual.push(...wordsOf(label));
  }

  return { countries, regions, residualQuery: residual.join(' ') };
}

export function hasGeoScope(scope: GeoScope): boolean {
  return scope.countries.length > 0 || scope.regions.length > 0;
}

/**
 * `mentionsCountry` compiles a regex per term; a substring pre-check skips it
 * for the near-every headline that cannot match.
 */
function mentions(rawTitle: string, normalizedTitle: string, terms: CountryMentionTerms): boolean {
  const candidate = terms.names.some((name) => name && normalizedTitle.includes(name))
    || terms.demonyms.some((demonym) => demonym && rawTitle.includes(demonym))
    // "US tariffs on steel": the shared matcher accepts allowlisted codes.
    || (CODE_TOKEN_ALLOWLIST.has(terms.code) && rawTitle.includes(terms.code));
  return candidate && mentionsCountry(rawTitle, terms);
}

const PLACE_COUNTRY: Record<string, string> = Object.assign(Object.create(null), NEWS_PLACES);
/** Longest gazetteer name, in words ("ho chi minh city"). */
const MAX_PLACE_WORDS = 4;

/**
 * Countries whose cities or regions a headline names. The gazetteer
 * (`scripts/build-news-places.mjs`) already leaves out names that are English
 * words, given names or shared by two countries. The name must also start
 * with a capital here: "Minister tours factories" is not Tours, France.
 */
function placeCountries(title: string): Set<string> {
  const codes = new Set<string>();
  const words = title.normalize('NFKD').replace(/\p{Diacritic}/gu, '').split(/[^A-Za-z]+/).filter(Boolean);
  for (let i = 0; i < words.length;) {
    let consumed = 1;
    if (/^[A-Z]/.test(words[i]!)) {
      for (let n = Math.min(MAX_PLACE_WORDS, words.length - i); n >= 1; n -= 1) {
        const code = PLACE_COUNTRY[words.slice(i, i + n).join(' ').toLowerCase()];
        if (code) {
          codes.add(code);
          consumed = n;
          break;
        }
      }
    }
    i += consumed;
  }
  return codes;
}

interface HeadlinePlace {
  /** The name as the headline writes it, lowercase ("south korea", "kharkiv"). */
  name: string;
  code: string;
  /** A country by name, not a city or region inside one. */
  country: boolean;
}

/** The countries and gazetteer places a headline names. A name starts with a capital, as in `placeCountries`. */
function headlinePlaces(title: string): HeadlinePlace[] {
  const found = new Map<string, HeadlinePlace>();
  const words = title.normalize('NFKD').replace(/\p{Diacritic}/gu, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  for (let i = 0; i < words.length;) {
    let consumed = 1;
    if (/^\p{Lu}/u.test(words[i]!)) {
      for (let n = Math.min(MAX_PHRASE_TOKENS, words.length - i); n >= 1; n -= 1) {
        const raw = words.slice(i, i + n);
        const name = raw.join(' ').toLowerCase();
        const countryCode = resolveCountryPhrase(raw, name);
        const code = countryCode ?? PLACE_COUNTRY[name];
        if (code) {
          found.set(name, { name, code, country: countryCode !== null });
          consumed = n;
          break;
        }
      }
    }
    i += consumed;
  }
  return [...found.values()];
}

/** The places of one headline that the other does not name. A demonym names its country. */
function placesMissingFrom(places: HeadlinePlace[], other: string, otherPlaces: HeadlinePlace[]): HeadlinePlace[] {
  const normalized = normalizeMentionText(other);
  return places.filter((place) => (place.country
    ? !mentions(other, normalized, termsFor(place.code))
    : !otherPlaces.some((p) => p.name === place.name)));
}

/** Letters Unicode does not split into a base letter and a mark. */
const BASE_LETTERS: Record<string, string> = { ı: 'i', ə: 'a', ǝ: 'a', ø: 'o', ł: 'l', đ: 'd', ð: 'd', ħ: 'h' };

/**
 * A place name with the differences between two romanizations of it removed:
 * spaces, apostrophes and marks ("Xi'an", "Xi an"; "Balıkesir", "Balikesir"),
 * an umlaut written out ("Zuerich", "Zurich"), and "i" against "y"
 * ("Zaporizhzhia", "Zaporizhzhya"; "Mykolaiv", "Mykolayiv"). These are the
 * ways the gazetteer itself spells one place twice: within a country they
 * pair 184 sets of its names, each one place. Nothing looser: one vowel apart
 * is another place (Hebei and Hubei, Henan and Hunan).
 */
function spellingKey(name: string): string {
  return name
    .replace(/[ıəǝøłđðħ]/g, (letter) => BASE_LETTERS[letter]!)
    .normalize('NFKD')
    .replace(/[^a-z0-9]/g, '')
    .replace(/([aou])e/g, '$1')
    .replace(/iy|yi/g, 'i')
    .replace(/y/g, 'i');
}

/** Whether a country is the only place its headline gives there: "Ukraine", not "Ukraine's Odesa". */
function standsAlone(country: HeadlinePlace, itsHeadline: readonly HeadlinePlace[]): boolean {
  return !itsHeadline.some((p) => !p.country && p.code === country.code);
}

/**
 * Whether two names from two headlines are one place: a city and its country
 * where the other headline names no city of its own ("Hokkaido", "northern
 * Japan"), or two spellings of one city ("Zaporizhzhia", "Zaporizhzhya").
 * Kharkiv and "Ukraine's Odesa" are two places.
 */
function samePlace(a: HeadlinePlace, placesA: readonly HeadlinePlace[], b: HeadlinePlace, placesB: readonly HeadlinePlace[]): boolean {
  if (a.code !== b.code) return false;
  if (a.country) return b.country || standsAlone(a, placesA);
  if (b.country) return standsAlone(b, placesB);
  return spellingKey(a.name) === spellingKey(b.name);
}

/**
 * The place names each of two headlines has and the other lacks, when they
 * name different places: "Japan" and "Taiwan", or "Kharkiv" and "Odesa". Null
 * when, once the names for one place are paired off, only one headline has a
 * place left over.
 */
export function differingPlaces(a: string, b: string): { onlyA: string[]; onlyB: string[] } | null {
  const placesA = headlinePlaces(a);
  const placesB = placesA.length > 0 ? headlinePlaces(b) : [];
  if (placesB.length === 0) return null;
  const onlyA = placesMissingFrom(placesA, b, placesB);
  if (onlyA.length === 0) return null;
  const onlyB = placesMissingFrom(placesB, a, placesA);
  const unpairedA = onlyA.some((p) => !onlyB.some((q) => samePlace(p, placesA, q, placesB)));
  const unpairedB = onlyB.some((q) => !onlyA.some((p) => samePlace(p, placesA, q, placesB)));
  return unpairedA && unpairedB ? { onlyA: onlyA.map((p) => p.name), onlyB: onlyB.map((p) => p.name) } : null;
}

export interface PlaceMatch {
  countries: Set<string>;
  regions: Set<string>;
  /**
   * How strongly the headline covers the scope: one per place it names, half
   * for a region it reaches only through its digest bucket (an outlet's
   * bucket also carries that outlet's off-region stories).
   */
  score: number;
}

const REGION_PHRASE_RE_CACHE = new Map<string, RegExp>();

function regionPhraseRegex(phrase: string): RegExp {
  let re = REGION_PHRASE_RE_CACHE.get(phrase);
  if (!re) {
    re = new RegExp(`(^|[^a-z0-9])${phrase}(?=$|[^a-z0-9])`);
    if (REGION_PHRASE_RE_CACHE.size < 256) REGION_PHRASE_RE_CACHE.set(phrase, re);
  }
  return re;
}

/** Which of the scope's places a headline covers, by text or by digest category. */
export function matchPlaces(scope: GeoScope, title: string, category: string | undefined): PlaceMatch {
  const normalized = normalizeMentionText(title);
  const countries = new Set<string>();
  const regions = new Set<string>();
  let score = 0;
  let places: Set<string> | null = null;
  const covers = (terms: CountryMentionTerms): boolean => {
    if (mentions(title, normalized, terms)) return true;
    places ??= placeCountries(title);
    return places.has(terms.code);
  };
  for (const country of scope.countries) {
    if (covers(country.terms)) {
      countries.add(country.code);
      score += 1;
    }
  }
  for (const region of scope.regions) {
    const namesRegion = region.phrases.some((phrase) => regionPhraseRegex(phrase).test(normalized));
    if (namesRegion || region.members.some(covers)) {
      regions.add(region.label);
      score += 1;
    } else if (region.bucketCounts && category && category === region.category) {
      regions.add(region.label);
      score += 0.5;
    }
  }
  return { countries, regions, score };
}

export interface GeoCity {
  name: string;
  countryCode: string;
  lat: number;
  lng: number;
}

const MAX_SCOPE_CITIES = 4;

/**
 * Plain English words that survive in `outbreak-places.json` (for example
 * Metro, Indonesia or accented Salé, Morocco) and would falsely match
 * ordinary questions.
 */
const CITY_LOOKUP_EXCLUDED = new Set([
  'acre', 'afar', 'bade', 'bong', 'brent', 'bush', 'chin', 'colon', 'erode',
  'falcon', 'ganja', 'honcho', 'jingling', 'lira', 'mage', 'mascara', 'meta',
  'metro', 'mono', 'pare', 'pest', 'ruse', 'saga', 'sale', 'samba', 'shaping',
  'tamale', 'tanga', 'tartar', 'tyre', 'warder',
]);

export function normalizeCityKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[ıəǝøłđðħ]/g, (letter) => BASE_LETTERS[letter]!)
    .normalize('NFKD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/['’‘`]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

interface IndexedGeoCity extends GeoCity {
  /** Row index inside `OUTBREAK_PLACES[countryCode]`, used for index-aligned admin1 lookups. */
  rowIdx: number;
}

let cachedCityIndex: Map<string, readonly IndexedGeoCity[]> | null = null;

function cityIndex(): Map<string, readonly IndexedGeoCity[]> {
  if (cachedCityIndex) return cachedCityIndex;
  const index = new Map<string, IndexedGeoCity[]>();
  const seenByKey = new Map<string, Map<string, number>>();
  for (const [countryCode, entries] of Object.entries(OUTBREAK_PLACES)) {
    for (let rowIdx = 0; rowIdx < entries.length; rowIdx += 1) {
      const [name, lat, lng] = entries[rowIdx]!;
      if (typeof name !== 'string' || typeof lat !== 'number' || typeof lng !== 'number') continue;
      const key = normalizeCityKey(name);
      if (key.length < 4 || CITY_LOOKUP_EXCLUDED.has(key)) continue;
      let seen = seenByKey.get(key);
      if (!seen) {
        seen = new Map();
        seenByKey.set(key, seen);
      }
      let bucket = index.get(key);
      if (!bucket) {
        bucket = [];
        index.set(key, bucket);
      }
      const dedupeKey = `${countryCode}:${lat}:${lng}`;
      const place: IndexedGeoCity = { name, countryCode, lat, lng, rowIdx };
      const existingIdx = seen.get(dedupeKey);
      if (existingIdx !== undefined) {
        // When accented and ASCII spellings share coordinates (e.g. canton "Zurich" and
        // city "Zürich"), keep the city spelling so comparisons do not treat it as a region qualifier.
        if (isAdmin1Region(bucket[existingIdx]!) && !isAdmin1Region(place)) {
          bucket[existingIdx] = place;
        }
        continue;
      }
      seen.set(dedupeKey, bucket.length);
      bucket.push(place);
    }
  }
  cachedCityIndex = index;
  return index;
}

const PLACE_ADMIN1 = OUTBREAK_PLACES_ADMIN1 as Record<string, {
  c: string[];
  r: Record<string, string>;
  cr: number[];
}>;

/** The first-level region (state, province) a gazetteer row lies in, when the gazetteer records it. */
function admin1Of(place: IndexedGeoCity): string | undefined {
  return PLACE_ADMIN1[place.countryCode]?.c[place.rowIdx] || undefined;
}

/** The admin1 code of a gazetteer row that is a state or province itself, placed at its capital. */
function regionCodeOf(place: IndexedGeoCity): string | undefined {
  return PLACE_ADMIN1[place.countryCode]?.r[String(place.rowIdx)];
}

function isAdmin1Region(place: IndexedGeoCity): boolean {
  return regionCodeOf(place) !== undefined;
}

/**
 * Cities and subnational places a question names, resolved to coordinates from
 * the GeoNames gazetteer (`scripts/data/outbreak-places.json`). Country and
 * region phrases are consumed first so multi-word country names ("New Zealand")
 * and countries that share a city name ("Armenia", "Georgia") are never read as
 * cities. When `scope` narrows the question to countries, multi-country city
 * names keep only candidates inside those countries.
 */
export function resolveGeoCities(query: string, scope?: GeoScope | null): GeoCity[] {
  const tokens = normalizeCityKey(query).split(' ').filter(Boolean);
  if (tokens.length === 0) return [];
  const scopedCodes = scope && hasGeoScope(scope)
    ? new Set([
      ...scope.countries.map((c) => c.code),
      ...scope.regions.flatMap((r) => r.members.map((m) => m.code)),
    ])
    : null;
  const index = cityIndex();
  const matches: Array<{ start: number; end: number; candidates: readonly IndexedGeoCity[] }> = [];

  for (let i = 0; i < tokens.length && matches.length < MAX_SCOPE_CITIES * 2;) {
    let consumed = 0;
    for (let n = Math.min(MAX_PHRASE_TOKENS, tokens.length - i); n >= 1; n -= 1) {
      const raw = tokens.slice(i, i + n);
      const phrase = raw.join(' ');
      if (REGION_BY_PHRASE.has(phrase) || resolveCountryPhrase(raw, phrase) !== null) {
        consumed = n;
        break;
      }
      let candidates = index.get(phrase);
      if (!candidates && phrase.endsWith('s') && phrase.length >= 5) {
        // `normalizePhrase` strips apostrophes before calling us, turning "Almaty's" into "almatys".
        const stem = phrase.slice(0, -1);
        const stemTokens = stem.split(' ');
        if (REGION_BY_PHRASE.has(stem) || resolveCountryPhrase(stemTokens, stem) !== null) {
          consumed = n;
          break;
        }
        candidates = index.get(stem);
      }
      if (!candidates) continue;
      const filtered = scopedCodes ? candidates.filter((c) => scopedCodes.has(c.countryCode)) : candidates;
      // A city with no candidate in scope stays as an empty match, so a state after it
      // ("Paris, Texas, USA") is still read as its qualifier rather than a place of its own.
      matches.push({ start: i, end: i + n, candidates: filtered });
      consumed = n;
      break;
    }
    i += consumed || 1;
  }

  // A state or province right after a city ("Paris, Texas", "London, Ontario") qualifies it:
  // only the city's candidates inside that region stay, none at all when the gazetteer has
  // no such city there, and the region's capital is never kept as a place of its own. With no
  // candidate inside, a next name that is also a city leaves the pair a list: a state on its
  // city's row ("Paris, New York"), or a city in a country the first one shares ("London,
  // Manchester", not Jamaica's Manchester parish).
  for (let k = 0; k + 1 < matches.length; k += 1) {
    const cur = matches[k]!;
    const next = matches[k + 1]!;
    if (cur.end !== next.start) continue;
    if (cur.candidates.length > 0 && cur.candidates.every(isAdmin1Region)) continue;
    const regions = next.candidates.filter(isAdmin1Region);
    if (regions.length === 0) continue;
    const inside = cur.candidates.filter((c) => !isAdmin1Region(c)
      && regions.some((r) => r.countryCode === c.countryCode && admin1Of(c) === regionCodeOf(r)));
    if (inside.length > 0) {
      matches.splice(k, 2, { start: cur.start, end: next.end, candidates: inside });
      continue;
    }
    const nextIsCity = next.candidates.some((n) => (isAdmin1Region(n)
      ? PLACE_ADMIN1[n.countryCode]!.cr.includes(n.rowIdx)
      : cur.candidates.some((c) => c.countryCode === n.countryCode)));
    if (nextIsCity) continue;
    matches.splice(k, 2);
    k -= 1;
  }

  // Adjacent places that share a country ("London, Manchester") narrow each other to their
  // shared countries without dropping either place from a list.
  for (let k = 0; k + 1 < matches.length; k += 1) {
    const cur = matches[k]!;
    const next = matches[k + 1]!;
    if (cur.end !== next.start) continue;
    const nextCountries = new Set(next.candidates.map((c) => c.countryCode));
    const shared = new Set(cur.candidates.map((c) => c.countryCode).filter((cc) => nextCountries.has(cc)));
    if (shared.size === 0) continue;
    const narrowedCur = cur.candidates.filter((c) => shared.has(c.countryCode));
    const narrowedNext = next.candidates.filter((c) => shared.has(c.countryCode));
    if (narrowedCur.length > 0) matches[k] = { ...cur, candidates: narrowedCur };
    if (narrowedNext.length > 0) matches[k + 1] = { ...next, candidates: narrowedNext };
  }

  const named = matches.filter((m) => m.candidates.length > 0);
  const out: GeoCity[] = [];
  const seen = new Set<string>();
  let matchedPhrases = 0;
  for (let k = 0; k < named.length && matchedPhrases < MAX_SCOPE_CITIES; k += 1) {
    for (const place of named[k]!.candidates) {
      const key = `${place.countryCode}:${place.lat}:${place.lng}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ name: place.name, countryCode: place.countryCode, lat: place.lat, lng: place.lng });
      }
    }
    matchedPhrases += 1;
  }
  return out;
}

/**
 * The forecast macro regions a scope covers: each named country's own, and
 * each named region's.
 */
export function scopeMacroRegions(scope: GeoScope): Set<ForecastMacroRegionId> {
  const ids = new Set<ForecastMacroRegionId>();
  for (const country of scope.countries) {
    const id = getCountryForecastMacroRegion(country.code);
    if (id) ids.add(id);
  }
  for (const region of scope.regions) for (const id of region.macroRegions) ids.add(id);
  return ids;
}

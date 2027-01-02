import countryCentroids from '../../../scripts/data/country-centroids.json';
import { resolveCountryCode } from '../../../shared/country-code-resolve';
import { haversineKm } from '../../../shared/geo-distance.js';
import { normalizeIncidentText } from './classify';
import type {
  AdminCodes,
  GeoPoint,
  IncidentArea,
  IncidentLocation,
  LocationPrecision,
  ProviderGeometryInput,
  RawIncidentReport,
} from './schema';

interface GazetteerEntry {
  readonly id: string;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly countryCode: string;
  readonly precision: 'locality' | 'region';
  readonly coordinates: GeoPoint;
  readonly uncertaintyRadiusKm: number;
  readonly adminCodes: AdminCodes;
  readonly contextTokens: readonly string[];
  readonly prominence?: number;
}

const GAZETTEER: readonly GazetteerEntry[] = [
  {
    id: 'fr:75056',
    name: 'Paris',
    aliases: ['paris'],
    countryCode: 'FR',
    precision: 'locality',
    coordinates: { latitude: 48.8566, longitude: 2.3522 },
    uncertaintyRadiusKm: 8,
    adminCodes: {
      countryCode: 'FR',
      nuts1: 'FR1',
      nuts2: 'FR10',
      nuts3: 'FR101',
      inseeCode: '75056',
      admin1: 'Ile-de-France',
      admin2: 'Paris',
    },
    contextTokens: ['france', 'french', 'ile-de-france', 'seine', 'ratp', 'sncf', 'tgv', 'gare du nord', 'gare de lyon', 'prefecture de police', 'arrondissement'],
    prominence: 1,
  },
  {
    id: 'us:tx:paris',
    name: 'Paris, Texas',
    aliases: ['paris'],
    countryCode: 'US',
    precision: 'locality',
    coordinates: { latitude: 33.6609, longitude: -95.5555 },
    uncertaintyRadiusKm: 6,
    adminCodes: {
      countryCode: 'US',
      admin1: 'Texas',
      admin2: 'Lamar County',
    },
    contextTokens: ['texas', 'tx', 'lamar county', 'united states', 'u.s.', 'usa', 'us highway', 'northeast texas'],
  },
  {
    id: 'fr:69123',
    name: 'Lyon',
    aliases: ['lyon'],
    countryCode: 'FR',
    precision: 'locality',
    coordinates: { latitude: 45.764, longitude: 4.8357 },
    uncertaintyRadiusKm: 6,
    adminCodes: {
      countryCode: 'FR',
      nuts1: 'FRK',
      nuts2: 'FRK2',
      nuts3: 'FRK26',
      inseeCode: '69123',
      admin1: 'Auvergne-Rhone-Alpes',
      admin2: 'Rhone',
    },
    contextTokens: ['france', 'rhone', 'auvergne-rhone-alpes', 'part-dieu', 'perrache'],
  },
  {
    id: 'fr:13055',
    name: 'Marseille',
    aliases: ['marseille', 'marseilles'],
    countryCode: 'FR',
    precision: 'locality',
    coordinates: { latitude: 43.2965, longitude: 5.3698 },
    uncertaintyRadiusKm: 8,
    adminCodes: {
      countryCode: 'FR',
      nuts1: 'FRL',
      nuts2: 'FRL0',
      nuts3: 'FRL04',
      inseeCode: '13055',
      admin1: 'Provence-Alpes-Cote d Azur',
      admin2: 'Bouches-du-Rhone',
    },
    contextTokens: ['france', 'bouches-du-rhone', 'provence', 'paca', 'saint-charles'],
  },
  {
    id: 'fr:31555',
    name: 'Toulouse',
    aliases: ['toulouse'],
    countryCode: 'FR',
    precision: 'locality',
    coordinates: { latitude: 43.6047, longitude: 1.4442 },
    uncertaintyRadiusKm: 6,
    adminCodes: {
      countryCode: 'FR',
      nuts1: 'FRJ',
      nuts2: 'FRJ2',
      nuts3: 'FRJ23',
      inseeCode: '31555',
      admin1: 'Occitanie',
      admin2: 'Haute-Garonne',
    },
    contextTokens: ['france', 'occitanie', 'haute-garonne', 'blagnac'],
  },
  {
    id: 'fr:59350',
    name: 'Lille',
    aliases: ['lille'],
    countryCode: 'FR',
    precision: 'locality',
    coordinates: { latitude: 50.6292, longitude: 3.0573 },
    uncertaintyRadiusKm: 5,
    adminCodes: {
      countryCode: 'FR',
      nuts1: 'FRE',
      nuts2: 'FRE1',
      nuts3: 'FRE11',
      inseeCode: '59350',
      admin1: 'Hauts-de-France',
      admin2: 'Nord',
    },
    contextTokens: ['france', 'hauts-de-france', 'nord', 'lille-flandres', 'lille-europe'],
  },
  {
    id: 'fr:33063',
    name: 'Bordeaux',
    aliases: ['bordeaux'],
    countryCode: 'FR',
    precision: 'locality',
    coordinates: { latitude: 44.8378, longitude: -0.5792 },
    uncertaintyRadiusKm: 6,
    adminCodes: {
      countryCode: 'FR',
      nuts1: 'FRI',
      nuts2: 'FRI1',
      nuts3: 'FRI12',
      inseeCode: '33063',
      admin1: 'Nouvelle-Aquitaine',
      admin2: 'Gironde',
    },
    contextTokens: ['france', 'gironde', 'nouvelle-aquitaine'],
  },
  {
    id: 'fr:67482',
    name: 'Strasbourg',
    aliases: ['strasbourg'],
    countryCode: 'FR',
    precision: 'locality',
    coordinates: { latitude: 48.5734, longitude: 7.7521 },
    uncertaintyRadiusKm: 5,
    adminCodes: {
      countryCode: 'FR',
      nuts1: 'FRF',
      nuts2: 'FRF1',
      nuts3: 'FRF11',
      inseeCode: '67482',
      admin1: 'Grand Est',
      admin2: 'Bas-Rhin',
    },
    contextTokens: ['france', 'alsace', 'bas-rhin', 'grand est'],
  },
  {
    id: 'fr:44109',
    name: 'Nantes',
    aliases: ['nantes'],
    countryCode: 'FR',
    precision: 'locality',
    coordinates: { latitude: 47.2184, longitude: -1.5536 },
    uncertaintyRadiusKm: 6,
    adminCodes: {
      countryCode: 'FR',
      nuts1: 'FRG',
      nuts2: 'FRG0',
      nuts3: 'FRG01',
      inseeCode: '44109',
      admin1: 'Pays de la Loire',
      admin2: 'Loire-Atlantique',
    },
    contextTokens: ['france', 'loire-atlantique', 'pays de la loire'],
  },
  {
    id: 'fr:06088',
    name: 'Nice',
    aliases: ['nice'],
    countryCode: 'FR',
    precision: 'locality',
    coordinates: { latitude: 43.7102, longitude: 7.262 },
    uncertaintyRadiusKm: 5,
    adminCodes: {
      countryCode: 'FR',
      nuts1: 'FRL',
      nuts2: 'FRL0',
      nuts3: 'FRL03',
      inseeCode: '06088',
      admin1: 'Provence-Alpes-Cote d Azur',
      admin2: 'Alpes-Maritimes',
    },
    contextTokens: ['france', 'alpes-maritimes', 'cote d azur', 'promenade des anglais'],
  },
  {
    id: 'fr:76540',
    name: 'Rouen',
    aliases: ['rouen'],
    countryCode: 'FR',
    precision: 'locality',
    coordinates: { latitude: 49.4432, longitude: 1.0999 },
    uncertaintyRadiusKm: 5,
    adminCodes: {
      countryCode: 'FR',
      nuts1: 'FRD',
      nuts2: 'FRD2',
      nuts3: 'FRD22',
      inseeCode: '76540',
      admin1: 'Normandie',
      admin2: 'Seine-Maritime',
    },
    contextTokens: ['france', 'normandie', 'normandy', 'seine-maritime'],
  },
  {
    id: 'fr:62193',
    name: 'Calais',
    aliases: ['calais'],
    countryCode: 'FR',
    precision: 'locality',
    coordinates: { latitude: 50.9513, longitude: 1.8587 },
    uncertaintyRadiusKm: 4,
    adminCodes: {
      countryCode: 'FR',
      nuts1: 'FRE',
      nuts2: 'FRE1',
      nuts3: 'FRE12',
      inseeCode: '62193',
      admin1: 'Hauts-de-France',
      admin2: 'Pas-de-Calais',
    },
    contextTokens: ['france', 'pas-de-calais', 'hauts-de-france', 'channel tunnel', 'eurotunnel'],
  },
  {
    id: 'be:100',
    name: 'Brussels',
    aliases: ['brussels', 'bruxelles'],
    countryCode: 'BE',
    precision: 'locality',
    coordinates: { latitude: 50.8503, longitude: 4.3517 },
    uncertaintyRadiusKm: 6,
    adminCodes: {
      countryCode: 'BE',
      nuts1: 'BE1',
      nuts2: 'BE10',
      nuts3: 'BE100',
      admin1: 'Brussels-Capital Region',
    },
    contextTokens: ['belgium', 'belgique', 'belgian', 'sncb', 'midi', 'zaventem'],
  },
  {
    id: 'de:kehl',
    name: 'Kehl',
    aliases: ['kehl'],
    countryCode: 'DE',
    precision: 'locality',
    coordinates: { latitude: 48.5712, longitude: 7.8089 },
    uncertaintyRadiusKm: 3,
    adminCodes: {
      countryCode: 'DE',
      nuts1: 'DE1',
      nuts2: 'DE13',
      nuts3: 'DE134',
      admin1: 'Baden-Wurttemberg',
    },
    contextTokens: ['germany', 'deutschland', 'allemagne', 'baden-wurttemberg', 'rhine'],
  },
  {
    id: 'gb:dover',
    name: 'Dover',
    aliases: ['dover', 'douvres'],
    countryCode: 'GB',
    precision: 'locality',
    coordinates: { latitude: 51.1279, longitude: 1.3134 },
    uncertaintyRadiusKm: 4,
    adminCodes: {
      countryCode: 'GB',
      nuts1: 'UKJ',
      nuts2: 'UKJ4',
      nuts3: 'UKJ44',
      admin1: 'Kent',
    },
    contextTokens: ['uk', 'britain', 'england', 'kent', 'royaume-uni', 'channel'],
  },
  {
    id: 'ch:geneva',
    name: 'Geneva',
    aliases: ['geneva', 'geneve'],
    countryCode: 'CH',
    precision: 'locality',
    coordinates: { latitude: 46.2044, longitude: 6.1432 },
    uncertaintyRadiusKm: 5,
    adminCodes: {
      countryCode: 'CH',
      admin1: 'Geneva',
    },
    contextTokens: ['switzerland', 'suisse', 'swiss'],
  },
  {
    id: 'fr:reg:idf',
    name: 'Ile-de-France',
    aliases: ['ile-de-france', 'ile de france'],
    countryCode: 'FR',
    precision: 'region',
    coordinates: { latitude: 48.8499, longitude: 2.637 },
    uncertaintyRadiusKm: 55,
    adminCodes: { countryCode: 'FR', nuts1: 'FR1', nuts2: 'FR10', admin1: 'Ile-de-France' },
    contextTokens: ['france', 'paris region'],
  },
  {
    id: 'fr:reg:hdf',
    name: 'Hauts-de-France',
    aliases: ['hauts-de-france', 'hauts de france'],
    countryCode: 'FR',
    precision: 'region',
    coordinates: { latitude: 50.4801, longitude: 2.7937 },
    uncertaintyRadiusKm: 80,
    adminCodes: { countryCode: 'FR', nuts1: 'FRE', nuts2: 'FRE1', admin1: 'Hauts-de-France' },
    contextTokens: ['france', 'nord', 'pas-de-calais'],
  },
  {
    id: 'fr:reg:occitanie',
    name: 'Occitanie',
    aliases: ['occitanie'],
    countryCode: 'FR',
    precision: 'region',
    coordinates: { latitude: 43.8927, longitude: 3.2828 },
    uncertaintyRadiusKm: 120,
    adminCodes: { countryCode: 'FR', nuts1: 'FRJ', nuts2: 'FRJ2', admin1: 'Occitanie' },
    contextTokens: ['france'],
  },
  {
    id: 'fr:reg:bretagne',
    name: 'Bretagne',
    aliases: ['bretagne', 'brittany'],
    countryCode: 'FR',
    precision: 'region',
    coordinates: { latitude: 48.202, longitude: -2.9326 },
    uncertaintyRadiusKm: 90,
    adminCodes: { countryCode: 'FR', nuts1: 'FRH', nuts2: 'FRH0', admin1: 'Bretagne' },
    contextTokens: ['france'],
  },
  {
    id: 'fr:reg:normandie',
    name: 'Normandie',
    aliases: ['normandie', 'normandy'],
    countryCode: 'FR',
    precision: 'region',
    coordinates: { latitude: 49.1829, longitude: -0.3707 },
    uncertaintyRadiusKm: 85,
    adminCodes: { countryCode: 'FR', nuts1: 'FRD', nuts2: 'FRD2', admin1: 'Normandie' },
    contextTokens: ['france'],
  },
  {
    id: 'fr:reg:paca',
    name: 'Provence-Alpes-Cote d Azur',
    aliases: ['provence-alpes-cote d azur', 'paca'],
    countryCode: 'FR',
    precision: 'region',
    coordinates: { latitude: 43.9352, longitude: 6.0679 },
    uncertaintyRadiusKm: 95,
    adminCodes: { countryCode: 'FR', nuts1: 'FRL', nuts2: 'FRL0', admin1: 'Provence-Alpes-Cote d Azur' },
    contextTokens: ['france'],
  },
];

// Leading wire dateline: "BRUSSELS (Reuters) — ...", "BRUXELLES, 14 oct (AFP) - ..."
// Requires an explicit wire agency credit so city headings like "PARIS : Coupure de courant" stay intact.
const WIRE_DATELINE_RE =
  /^\s*[A-ZÀ-ÖØ-Þ][A-ZÀ-ÖØ-Þ\s'-]{1,28}(?:,\s*[A-Za-z0-9.\s]{1,18})?\s*\((?:Reuters|AFP|AP|Associated Press|Bloomberg|DPA|Belga)\)\s*(?:—|--|-|:)\s+/i;

const REGIONAL_SCOPE_RE =
  /\b(?:across|throughout|region-wide|regional warning|regional alert|vigilance (?:rouge|orange|jaune)|alerte regionale|toute la region|dans toute|ensemble de la region)\b/;

const FRENCH_ADDRESS_RE =
  /\b\d{1,5}(?: ?(?:bis|ter))? ?(?:, ?)?(?:de la )?(?:calle|rue|avenue|av\.?|boulevard|bd\.?|impasse|allee|allée|chemin|place|square|passage)\s+[^,.;\n]{2,50}/gi;

const ENGLISH_ADDRESS_RE =
  /\b\d{1,5}[A-Za-z]?\s+(?:(?:[NS]\.?[EW]|[NSEW])\.? )?[A-Za-z][A-Za-z'-]+(?:\s+[A-Za-z][A-Za-z'-]+){0,3}\s+(?:Street|St\.?|Avenue|Ave\.?|Road|Rd\.?|Lane|Ln\.?|Drive|Dr\.?|Boulevard|Blvd\.?|Court|Ct\.?|Way)\b(?:\s*,?\s*(?:Apt\.?|Suite|Unit|#)\s*\w+)?/gi;

// Street-first names, including compound street types such as Hauptstraße.
// Middle words exclude clause/locative prepositions so headline phrases like
// "Street protests in Paris on 14 July" or "place de la République à 14h" do not match,
// while European street particles (de, du, des, la, l', d', van, der, den, del, della) stay allowed.
const STREET_FIRST_RE =
  /(?<![\p{L}\d'’-])(?:[\p{L}'’-]{1,64}(?:straße|strasse|straat|weg|gasse|platz|laan)|rue|avenue|boulevard|impasse|allée|allee|chemin|place|square|passage|calle|avenida|plaza|via|straße|strasse|straat|street|road|lane)(?: (?!(?:in|on|at|near|for|during|after|before|with|from|until|to|à|au|en|dans|sur|pour|pendant|depuis|vers)(?![\p{L}\d'’-]))[\p{L}'’-]+){0,6} ?(?:, ?)?\d{1,5}[a-z]?\b/giu;

const STREET_FIRST_CLAUSE_PREP_RE =
  /(?<![\p{L}\d'’-])(?:in|on|at|near|for|during|after|before|with|from|until|to|à|au|en|dans|sur|pour|pendant|depuis|vers)(?![\p{L}\d'’-])/iu;

const STREET_FIRST_DATE_PREP_BEFORE_NUM_RE =
  /(?:^|\s)(?:on|le|du|au|since|depuis)$/iu;

const STREET_FIRST_FRENCH_TIME_NUM_RE =
  /^\d{1,2}h(?:\d{2})?$/i;

const STREET_FIRST_TIME_OR_DURATION_AFTER_RE =
  /^(?::\d{2}\b|\s*(?:a\.?m\.?|p\.?m\.?|h(?:\d{2})?|hrs?|hours?|heures?|minutes?|mins?|days?|jours?|weeks?|semaines?|months?|mois)(?![\p{L}\d]))/iu;

const STREET_FIRST_MONTH_AFTER_RE =
  /^\s+(?:january|february|march|april|may|june|july|august|september|october|november|december|janvier|f[eé]vrier|mars|avril|mai|juin|juillet|ao[uû]t|septembre|octobre|novembre|d[eé]cembre|januar|februar|m[aä]rz|maerz|juni|juli|oktober|dezember|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|janv|f[eé]vr|avr|juil|d[eé]c|okt|dez)\.?(?![\p{L}\d])/iu;

const UNIT_ADDRESS_RE =
  /\b(?:apt\.?|appartement|suite|unit|etage|étage)\s*#?\s*[a-z0-9-]+\b|\bporte\s*#?\s*\d+[a-z]?\b/gi;

// Compound landmarks whose name contains another city (e.g. Paris's Gare de Lyon).
const LANDMARK_FALSE_CITY_RE = /\bgare de lyon\b/gi;

const COUNTRY_CONTEXT_SIGNALS: ReadonlyArray<{ readonly code: string; readonly pattern: RegExp }> = [
  { code: 'FR', pattern: /\b(?:france|french|francais|francaise|sncf|ratp|prefecture|meteo-france|enedis)\b/ },
  { code: 'US', pattern: /\b(?:united states|usa|u\.s\.|texas|tx|lamar county|american)\b/ },
  { code: 'BE', pattern: /\b(?:belgium|belgique|belgian|sncb|nmbs)\b/ },
  { code: 'DE', pattern: /\b(?:germany|deutschland|allemagne|german|deutsche bahn|baden-wurttemberg)\b/ },
  { code: 'GB', pattern: /\b(?:united kingdom|uk|britain|england|kent|royaume-uni)\b/ },
  { code: 'CH', pattern: /\b(?:switzerland|suisse|swiss)\b/ },
];

export function isValidCoordinate(point: GeoPoint | undefined | null): point is GeoPoint {
  if (!point || typeof point !== 'object') return false;
  const { latitude, longitude } = point;
  if (typeof latitude !== 'number' || typeof longitude !== 'number') return false;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return false;
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return false;
  // Reject (0, 0) Null Island fallback.
  if (Math.abs(latitude) < 1e-6 && Math.abs(longitude) < 1e-6) return false;
  return true;
}

export function stripWireDateline(text: string): { readonly body: string; readonly dateline: string | null } {
  const match = text.match(WIRE_DATELINE_RE);
  if (!match) return { body: text, dateline: null };
  return {
    body: text.slice(match[0].length),
    dateline: match[0].trim(),
  };
}

function isNonAddressStreetFirstMatch(match: string, after: string): boolean {
  const numMatch = match.match(/(\d{1,5}[a-z]?)$/i);
  if (!numMatch?.[1]) return false;
  const trailingNum = numMatch[1];
  if (STREET_FIRST_FRENCH_TIME_NUM_RE.test(trailingNum)) return true;
  if (STREET_FIRST_TIME_OR_DURATION_AFTER_RE.test(after)) return true;
  if (STREET_FIRST_MONTH_AFTER_RE.test(after)) return true;

  // Strip the leading street/place noun and trailing number to inspect intervening words.
  const withoutTrailingNum = match.slice(0, match.length - trailingNum.length).replace(/[\s,]+$/, '');
  const firstSpace = withoutTrailingNum.indexOf(' ');
  const middle = firstSpace === -1 ? '' : withoutTrailingNum.slice(firstSpace + 1);
  if (middle) {
    if (STREET_FIRST_DATE_PREP_BEFORE_NUM_RE.test(middle)) return true;
    if (STREET_FIRST_CLAUSE_PREP_RE.test(middle)) return true;
  }

  if (/\b(?:affects?|affected|displaces?|impacts?|touche|affecte) \d+$/i.test(match) &&
    /^ (?:residents?|people|households?|customers?|homes?|habitants?|personnes?|foyers?)\b/i.test(after)) {
    return true;
  }
  if (/\b(?:closed|blocked|fermée?|bloquée?)\b/iu.test(match) &&
    /^ (?:hours?|minutes?|days?|heures?|jours?)\b/i.test(after)) {
    return true;
  }
  return false;
}

export function redactPersonalAddress(label: string): { readonly sanitized: string; readonly redacted: boolean } {
  let redacted = false;
  let out = label.replace(/\s+/g, ' ');
  for (const re of [FRENCH_ADDRESS_RE, ENGLISH_ADDRESS_RE, STREET_FIRST_RE, UNIT_ADDRESS_RE]) {
    out = out.replace(re, (match: string, offset: number, input: string) => {
      if (re === STREET_FIRST_RE && isNonAddressStreetFirstMatch(match, input.slice(offset + match.length))) {
        return match;
      }
      redacted = true;
      return '[redacted address]';
    });
  }
  out = out
    .replace(/\[redacted address\](?:\s*,?\s*\[redacted address\])+/g, '[redacted address]')
    .replace(/\s*,\s*\[redacted address\]/g, '')
    .replace(/\[redacted address\]\s*,?\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return { sanitized: out, redacted };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface CompiledGazetteerAlias {
  readonly alias: string;
  readonly re: RegExp;
  readonly unicodeRe: RegExp;
}

interface CompiledGazetteerEntry {
  readonly entry: GazetteerEntry;
  readonly aliases: readonly CompiledGazetteerAlias[];
  readonly contextPatterns: readonly RegExp[];
}

const COMPILED_GAZETTEER: readonly CompiledGazetteerEntry[] = GAZETTEER.map((entry) => ({
  entry,
  aliases: entry.aliases.map((alias) => ({
    alias,
    re: new RegExp(`\\b${escapeRegExp(alias)}\\b`, 'gi'),
    unicodeRe: new RegExp(`\\b${escapeRegExp(alias)}\\b`, 'gu'),
  })),
  // Match context tokens on alphanumeric boundaries so short codes like "usa",
  // "tx", or "uk" do not match substrings inside French words (e.g. "causant").
  contextPatterns: entry.contextTokens.map(
    (token) => new RegExp(`(?<![a-z0-9])${escapeRegExp(token)}(?![a-z0-9])`),
  ),
}));

const COMPILED_GAZETTEER_BY_ID = new Map<string, CompiledGazetteerEntry>(
  COMPILED_GAZETTEER.map((compiled) => [compiled.entry.id, compiled]),
);

function resolveCountryHint(raw?: string): string | undefined {
  if (!raw) return undefined;
  const code = resolveCountryCode(raw);
  return code ?? undefined;
}

function detectContextCountries(normBody: string, report: RawIncidentReport): Set<string> {
  const found = new Set<string>();
  const hint = resolveCountryHint(report.countryHint);
  if (hint) found.add(hint);
  if (report.providerGeometry?.countryCode && isValidCoordinate(report.providerGeometry)) {
    const geomCode = resolveCountryHint(report.providerGeometry.countryCode);
    if (geomCode) found.add(geomCode);
  }
  for (const { code, pattern } of COUNTRY_CONTEXT_SIGNALS) {
    if (pattern.test(normBody)) found.add(code);
  }
  return found;
}

interface DisambiguatedPlaces {
  readonly entries: readonly GazetteerEntry[];
  readonly conflictNote?: string;
}

const NEGATED_PLACE_PREFIX = /\b(?:not|pas|non|ni) (?:(?:in|at|a|en) )?(?:[\p{L}'-]+(?:, | (?:or|and|ou|et|ni) )(?:(?:in|at|a|en) )?)*$/u;
// A person's residence ("un jeune homme résidant à Genève", "originaire d'Île-de-France") is biographical context, not the incident site,
// unless the text explicitly places the incident at that residence ("poignardé à son domicile").
const RESIDENCE_PLACE_PREFIX = /\b(?:residant|domiciliee?s?|originaires?) (?:(?:a|au|aux|de|du|des|en) |d')$/;
const INCIDENT_AT_RESIDENCE_RE = /\b(?:a (?:son|leur) domicile|chez (?:lui|elle|eux|elles)|dans (?:son|leur) (?:appartement|logement|maison))\b/;

function findPlacesInEvidence(report: RawIncidentReport, normBody: string): DisambiguatedPlaces {
  const contextCountries = detectContextCountries(normBody, report);
  const regionNorm = report.regionHint ? normalizeIncidentText(report.regionHint) : '';
  const hintNorms = (report.placeHints ?? []).map((h) => normalizeIncidentText(h)).filter(Boolean);
  const searchCorpus = [normBody, regionNorm, ...hintNorms].filter(Boolean).join(' | ');
  // Strasbourg–Saint-Denis is a Paris neighbourhood, not a second affected city.
  const aliasSearchCorpus = searchCorpus.replace(LANDMARK_FALSE_CITY_RE, 'gare_paris')
    .replace(/\bheure de paris\b/g, 'heure_fr')
    // A retained excerpt can end halfway through the neighbourhood name.
    .replace(/\bquartier de (strasbourg-[a-z-]*)$/g, (phrase, district: string) =>
      /\bparis\b/.test(searchCorpus) && 'strasbourg-saint-denis'.startsWith(district) ? 'quartier_paris' : phrase)
    .replace(/\bstrasbourg[-– ]saint[-– ]denis\b/g, 'quartier_paris');

  // Group matched gazetteer entries by alias so same-name places disambiguate cleanly.
  const byAlias = new Map<string, GazetteerEntry[]>();
  for (const { entry, aliases } of COMPILED_GAZETTEER) {
    const matched = aliases.find(({ alias, re }) => {
      re.lastIndex = 0;
      for (const match of aliasSearchCorpus.matchAll(re)) {
        const prefix = aliasSearchCorpus.slice(Math.max(0, match.index - 160), match.index);
        if (/\b(?:crews|responders|firefighters) (?:arrive |arrived )?from $/.test(prefix)) continue;
        if (NEGATED_PLACE_PREFIX.test(prefix)) continue;
        if (RESIDENCE_PLACE_PREFIX.test(prefix) && !INCIDENT_AT_RESIDENCE_RE.test(aliasSearchCorpus.slice(match.index))) continue;
        if (alias === 'nice' && report.language.toLowerCase().startsWith('en') &&
          !hintNorms.includes(alias) && regionNorm !== alias &&
          !/^nice (?:cote d'azur )?airport\b/.test(aliasSearchCorpus.slice(match.index)) &&
          !/\b(?:in|at|near|around|outside|to|from|across|of) $/.test(prefix) &&
          !(match.index === 0 && /^nice\s*[:,]/.test(aliasSearchCorpus))) continue;
        return true;
      }
      return false;
    });
    if (!matched) continue;
    const list = byAlias.get(matched.alias) ?? [];
    list.push(entry);
    byAlias.set(matched.alias, list);
  }

  const chosen: GazetteerEntry[] = [];
  let conflictNote: string | undefined;

  for (const [alias, candidates] of byAlias) {
    if (candidates.length === 1) {
      chosen.push(candidates[0]!);
      continue;
    }

    const scored = candidates.map((entry) => {
      let score = 0;
      const explicitCountry = resolveCountryHint(report.countryHint);
      if (explicitCountry && explicitCountry === entry.countryCode) score += 10;
      if (explicitCountry && explicitCountry !== entry.countryCode) score -= 5;
      if (contextCountries.has(entry.countryCode)) score += 4;
      const compiledEntry = COMPILED_GAZETTEER_BY_ID.get(entry.id);
      for (const pattern of compiledEntry?.contextPatterns ?? []) {
        if (pattern.test(searchCorpus)) score += 3;
      }
      if (regionNorm && entry.adminCodes.admin1 && normalizeIncidentText(entry.adminCodes.admin1) === regionNorm) {
        score += 8;
      }
      // Language and prominence priors apply only when no explicit competing country signal exists.
      if (report.language.toLowerCase().startsWith('fr') && entry.countryCode === 'FR' && contextCountries.size === 0) {
        score += 1;
      }
      if (entry.prominence && contextCountries.size === 0) {
        score += entry.prominence;
      }
      return { entry, score };
    });

    scored.sort((a, b) => b.score - a.score);
    const best = scored[0]!;
    const second = scored[1]!;
    if (best.score > second.score && best.score > 0) {
      chosen.push(best.entry);
    } else {
      conflictNote = `Ambiguous place name "${alias}" across ${candidates.map((c) => `${c.name} (${c.countryCode})`).join(' vs ')}.`;
    }
  }

  // Drop redundant region entry when a locality inside that same region was already found,
  // unless the report explicitly describes a regional-scope alert (in which case keep regions
  // and any localities outside those regions).
  const localities = chosen.filter((e) => e.precision === 'locality');
  const regions = chosen.filter((e) => e.precision === 'region');
  if (localities.length > 0 && regions.length > 0 && REGIONAL_SCOPE_RE.test(normBody)) {
    const regionNuts2 = new Set(regions.map((r) => r.adminCodes.nuts2).filter(Boolean));
    const outsideLocalities = localities.filter(
      (l) => !l.adminCodes.nuts2 || !regionNuts2.has(l.adminCodes.nuts2),
    );
    return { entries: [...regions, ...outsideLocalities], ...(conflictNote ? { conflictNote } : {}) };
  }
  if (localities.length > 0) {
    const localityRegions = new Set(localities.map((l) => l.adminCodes.nuts2).filter(Boolean));
    const filtered = chosen.filter(
      (e) => e.precision === 'locality' || !e.adminCodes.nuts2 || !localityRegions.has(e.adminCodes.nuts2),
    );
    return { entries: filtered, ...(conflictNote ? { conflictNote } : {}) };
  }

  return { entries: chosen, ...(conflictNote ? { conflictNote } : {}) };
}

export const LOCALITY_RADIUS_KM = 30;

function nearestGazetteerEntry(point: GeoPoint, country?: string): GazetteerEntry | undefined {
  let best: GazetteerEntry | undefined;
  let bestDist = Infinity;
  for (const entry of GAZETTEER) {
    if (entry.precision !== 'locality' || (country && entry.countryCode !== country)) continue;
    const dist = haversineKm(point.latitude, point.longitude, entry.coordinates.latitude, entry.coordinates.longitude);
    if (dist < bestDist && dist <= LOCALITY_RADIUS_KM) {
      best = entry;
      bestDist = dist;
    }
  }
  return best;
}

export function explicitlyRejectsPoint(report: RawIncidentReport, point: Extract<IncidentLocation, { precision: 'point' }>): boolean {
  const locality = nearestGazetteerEntry(point.coordinates, point.countryCode);
  if (!locality) return false;
  const text = normalizeIncidentText([report.title, report.summary, report.translatedTitle, report.translatedSummary].join(' '));
  const compiled = COMPILED_GAZETTEER_BY_ID.get(locality.id);
  for (const { alias, unicodeRe } of compiled?.aliases ?? []) {
    unicodeRe.lastIndex = 0;
    for (const match of text.matchAll(unicodeRe)) {
      if (!NEGATED_PLACE_PREFIX.test(text.slice(Math.max(0, match.index - 160), match.index))) continue;
      // Bind an adjacent qualifier to this mention only, not to every namesake in the sentence.
      const end = match.index + alias.length;
      const qualifier = text.slice(end, end + 48).match(/^(?:, | \(| )([\p{L}.-]+(?: [\p{L}.-]+)?)/u)?.[1];
      const country = qualifier && (COUNTRY_CONTEXT_SIGNALS.find(({ pattern }) => pattern.test(qualifier))?.code
        ?? resolveCountryHint(qualifier));
      if (!country || country === locality.countryCode) return true;
    }
  }
  return false;
}

function isPublisherHqFallback(
  point: GeoPoint,
  geom: ProviderGeometryInput,
  report: RawIncidentReport,
  matchedPlaces: readonly GazetteerEntry[],
): boolean {
  const hq = report.publisherHqCoordinates;
  if (!isValidCoordinate(hq)) return false;
  const distToHq = haversineKm(point.latitude, point.longitude, hq.latitude, hq.longitude);
  if (distToHq > 0.25) return false;
  if (geom.provenance === 'official_notice') return false;
  // If text names a place far from the publisher HQ, the geometry is an HQ fallback.
  if (matchedPlaces.length === 0) return true;
  return matchedPlaces.every(
    (p) => haversineKm(point.latitude, point.longitude, p.coordinates.latitude, p.coordinates.longitude) > 25,
  );
}

function toArea(entry: GazetteerEntry): IncidentArea {
  return {
    name: entry.name,
    countryCode: entry.countryCode,
    precision: entry.precision,
    coordinates: entry.coordinates,
    uncertaintyRadiusKm: entry.uncertaintyRadiusKm,
    adminCodes: entry.adminCodes,
  };
}

export function buildMultiAreaLocation(
  areas: readonly IncidentArea[],
  redactedPersonalAddress: boolean,
  conflictNote?: string,
): IncidentLocation {
  const uniqueAreas: IncidentArea[] = [];
  for (const area of areas) {
    const code = area.adminCodes?.inseeCode;
    if (!uniqueAreas.some(u => u.countryCode === area.countryCode &&
        (code && u.adminCodes?.inseeCode ? code === u.adminCodes.inseeCode : u.name === area.name))) {
      uniqueAreas.push(area);
    }
  }
  const countryCodes = [...new Set(uniqueAreas.map((a) => a.countryCode))].sort();
  return {
    precision: 'multi_area',
    areas: uniqueAreas,
    countryCodes,
    label: uniqueAreas.map((a) => `${a.name} (${a.countryCode})`).join(', '),
    provenance: 'multi_place_evidence',
    approximate: true,
    eligibleForPreciseMapQuery: false,
    redactedPersonalAddress,
    ...(conflictNote ? { conflictNote } : {}),
  };
}

function validateProviderGeometry(
  geom: ProviderGeometryInput | undefined,
  report: RawIncidentReport,
  matchedPlaces: readonly GazetteerEntry[],
): { readonly valid: ProviderGeometryInput | null; readonly rejectedReason?: string } {
  if (!geom) return { valid: null };
  if (!isValidCoordinate({ latitude: geom.latitude, longitude: geom.longitude })) {
    return { valid: null, rejectedReason: 'Rejected invalid or zero coordinates from provider geometry.' };
  }
  if (isPublisherHqFallback({ latitude: geom.latitude, longitude: geom.longitude }, geom, report, matchedPlaces)) {
    return { valid: null, rejectedReason: 'Rejected coordinates matching publisher headquarters fallback.' };
  }
  const labelCountry = resolveCountryHint(geom.label);
  if (geom.precision !== 'region' && (!geom.label?.trim() || labelCountry)) {
    const code = resolveCountryHint(geom.countryCode ?? report.countryHint) ?? labelCountry;
    const centroid = code && countryCentroids[code as keyof typeof countryCentroids];
    // Providers also use the Google country center for France.
    if ((centroid && haversineKm(geom.latitude, geom.longitude, centroid[0]!, centroid[1]!) < 1) ||
        (code === 'FR' && haversineKm(geom.latitude, geom.longitude, 46.227638, 2.213749) < 1)) {
      return { valid: null, rejectedReason: 'Rejected country centroid without site evidence.' };
    }
  }
  return { valid: geom };
}

export function geolocateReport(report: RawIncidentReport): IncidentLocation {
  const titleStripped = stripWireDateline(report.title);
  const summaryStripped = report.summary ? stripWireDateline(report.summary) : { body: '', dateline: null };
  const translatedTitleStripped = report.translatedTitle
    ? stripWireDateline(report.translatedTitle)
    : { body: '', dateline: null };
  const translatedSummaryStripped = report.translatedSummary
    ? stripWireDateline(report.translatedSummary)
    : { body: '', dateline: null };

  const rawBody = [
    titleStripped.body,
    summaryStripped.body,
    translatedTitleStripped.body,
    translatedSummaryStripped.body,
  ]
    .filter(Boolean)
    .join(' ');

  const bodyRedaction = redactPersonalAddress(rawBody);
  const labelRedaction = report.providerGeometry?.label
    ? redactPersonalAddress(report.providerGeometry.label)
    : { sanitized: '', redacted: false };
  // A standalone house number in a geometry label can lack a street type.
  const hasHouseNumber = (g: ProviderGeometryInput) =>
    /\b\d{1,5}[a-z]?\b/i.test((g.label ?? '').replace(/\b(?:terminal|platform|quai|runway|piste|gate)\s+\d{1,3}[a-z]?\b/gi, ''));
  const secondaryLabelRedacted = (report.secondaryGeometries ?? []).some(
    (g) => hasHouseNumber(g) || Boolean(g.label && redactPersonalAddress(g.label).redacted),
  );
  const redactedPersonalAddress = bodyRedaction.redacted || labelRedaction.redacted || secondaryLabelRedacted ||
    Boolean(report.providerGeometry && hasHouseNumber(report.providerGeometry));

  const normBody = normalizeIncidentText(bodyRedaction.sanitized);
  const { entries: matchedPlaces, conflictNote: disambiguationConflict } = findPlacesInEvidence(report, normBody);

  // Collect valid structured provider geometries (primary + secondary).
  const primaryCheck = validateProviderGeometry(report.providerGeometry, report, matchedPlaces);
  const validSecondary: ProviderGeometryInput[] = [];
  for (const sec of report.secondaryGeometries ?? []) {
    const check = validateProviderGeometry(sec, report, matchedPlaces);
    if (check.valid) validSecondary.push(check.valid);
  }

  const allValidGeoms: ProviderGeometryInput[] = [
    ...(primaryCheck.valid ? [primaryCheck.valid] : []),
    ...validSecondary,
  ];

  if (allValidGeoms.length >= 2) {
    const areas: IncidentArea[] = allValidGeoms.map((g, idx) => {
      const nearest = nearestGazetteerEntry(g, resolveCountryHint(g.countryCode));
      const countryCode =
        nearest?.countryCode ??
        resolveCountryHint(g.countryCode) ??
        resolveCountryHint(report.countryHint) ??
        'XX';
      const cleanedLabel = redactedPersonalAddress ? '' : g.label;
      const safeCoords = redactedPersonalAddress
        ? nearest?.coordinates
        : { latitude: g.latitude, longitude: g.longitude };
      return {
        name: cleanedLabel || nearest?.name || `Area ${idx + 1}`,
        countryCode,
        precision: g.precision ?? 'locality',
        ...(safeCoords ? { coordinates: safeCoords } : {}),
        uncertaintyRadiusKm: g.uncertaintyRadiusKm ?? nearest?.uncertaintyRadiusKm ?? 5,
        adminCodes: {
          ...(g.adminCodes ?? {}),
          ...(nearest?.adminCodes ?? {}),
          countryCode,
        },
      };
    });
    return buildMultiAreaLocation(areas, redactedPersonalAddress);
  }

  if (allValidGeoms.length === 1) {
    const geom = allValidGeoms[0]!;
    const point: GeoPoint = { latitude: geom.latitude, longitude: geom.longitude };
    const nearest = nearestGazetteerEntry(point, resolveCountryHint(geom.countryCode));

    // Preserve explicit multi-area / cross-border evidence rather than collapsing to one pin,
    // without letting incidental city mentions override an official notice pin.
    const matchedLocalities = matchedPlaces.filter((p) => p.precision === 'locality');
    if (geom.provenance !== 'official_notice' && matchedLocalities.length >= 2) {
      const conflicts = matchedLocalities.every(({ coordinates }) =>
        haversineKm(point.latitude, point.longitude, coordinates.latitude, coordinates.longitude) > 50);
      return buildMultiAreaLocation(matchedLocalities.map(toArea), redactedPersonalAddress,
        conflicts ? 'Provider coordinates conflict with all reported localities.' : undefined);
    }

    // Check for conflicting single-locality evidence > 50 km away.
    const singleMatchedLocality =
      matchedPlaces.length === 1 && matchedPlaces[0]!.precision === 'locality' ? matchedPlaces[0]! : undefined;
    if (
      singleMatchedLocality &&
      geom.provenance !== 'official_notice' &&
      haversineKm(
        point.latitude,
        point.longitude,
        singleMatchedLocality.coordinates.latitude,
        singleMatchedLocality.coordinates.longitude,
      ) > 50
    ) {
      const conflictNote = redactedPersonalAddress
        ? `Redacted provider coordinates conflict with reported locality ${singleMatchedLocality.name}.`
        : `Provider coordinates (${point.latitude.toFixed(2)}, ${point.longitude.toFixed(2)}) conflict with reported locality ${singleMatchedLocality.name}.`;
      return {
        precision: 'unknown',
        label: `Conflicting location evidence (${singleMatchedLocality.name} vs provider coordinates)`,
        countryCode: singleMatchedLocality.countryCode,
        provenance: 'conflicting_evidence',
        approximate: true,
        eligibleForPreciseMapQuery: false,
        redactedPersonalAddress,
        conflictNote,
      };
    }

    const countryCode =
      nearest?.countryCode ??
      resolveCountryHint(geom.countryCode) ??
      resolveCountryHint(report.countryHint) ??
      'XX';
    const adminCodes: AdminCodes = {
      ...(geom.adminCodes ?? {}),
      ...(nearest?.adminCodes ?? {}),
      countryCode,
    };
    const precision = geom.precision ?? (redactedPersonalAddress ? 'locality' : 'point');
    const safeLabel =
      labelRedaction.sanitized ||
      nearest?.name ||
      `${countryCode} (${point.latitude.toFixed(2)}, ${point.longitude.toFixed(2)})`;
    const provenance = geom.provenance ?? 'provider_geometry';

    if (redactedPersonalAddress) {
      if (precision === 'region') {
        return {
          precision, countryCode, adminCodes, provenance, approximate: true,
          label: 'Redacted region', uncertaintyRadiusKm: Math.max(geom.uncertaintyRadiusKm ?? 50, 20),
          eligibleForPreciseMapQuery: false, redactedPersonalAddress: true,
        };
      }
      const explicitCountry = resolveCountryHint(geom.countryCode) ?? resolveCountryHint(report.countryHint);
      const safeNearest =
        nearest && (!explicitCountry || nearest.countryCode === explicitCountry) ? nearest : undefined;
      if (!safeNearest) {
        const fallbackCountry = explicitCountry ?? (countryCode !== 'XX' ? countryCode : undefined);
        return {
          precision: 'unknown',
          label: fallbackCountry ? `Redacted address in ${fallbackCountry}` : 'Redacted address',
          ...(fallbackCountry ? { countryCode: fallbackCountry } : {}),
          provenance: 'missing',
          approximate: true,
          eligibleForPreciseMapQuery: false,
          redactedPersonalAddress: true,
        };
      }
      return {
        precision: 'locality',
        coordinates: safeNearest.coordinates,
        uncertaintyRadiusKm: Math.max(
          geom.uncertaintyRadiusKm ?? safeNearest.uncertaintyRadiusKm,
          safeNearest.uncertaintyRadiusKm,
          3,
        ),
        label: safeNearest.name,
        countryCode: safeNearest.countryCode,
        adminCodes: { ...safeNearest.adminCodes, countryCode: safeNearest.countryCode },
        provenance,
        approximate: true,
        eligibleForPreciseMapQuery: true,
        redactedPersonalAddress: true,
      };
    }

    if (precision === 'region') {
      return {
        precision: 'region',
        coordinates: point,
        uncertaintyRadiusKm: Math.max(geom.uncertaintyRadiusKm ?? 50, 20),
        label: safeLabel,
        countryCode,
        adminCodes,
        provenance,
        approximate: true,
        eligibleForPreciseMapQuery: false,
        redactedPersonalAddress,
      };
    }

    if (precision === 'locality') {
      return {
        precision: 'locality',
        coordinates: point,
        uncertaintyRadiusKm: Math.max(geom.uncertaintyRadiusKm ?? nearest?.uncertaintyRadiusKm ?? 3, 0.5),
        label: safeLabel,
        countryCode,
        adminCodes,
        provenance,
        approximate: true,
        eligibleForPreciseMapQuery: true,
        redactedPersonalAddress,
      };
    }

    return {
      precision: 'point',
      coordinates: point,
      uncertaintyRadiusKm: geom.uncertaintyRadiusKm ?? 0.25,
      label: safeLabel,
      countryCode,
      adminCodes,
      provenance,
      approximate: false,
      eligibleForPreciseMapQuery: true,
      redactedPersonalAddress,
    };
  }

  // No valid provider geometry — resolve from supported place evidence.
  if (matchedPlaces.length >= 2) {
    const distinctAreas = matchedPlaces.map(toArea);
    return buildMultiAreaLocation(distinctAreas, redactedPersonalAddress, primaryCheck.rejectedReason);
  }

  if (matchedPlaces.length === 1) {
    const place = matchedPlaces[0]!;
    if (place.precision === 'region') {
      return {
        precision: 'region',
        coordinates: place.coordinates,
        uncertaintyRadiusKm: place.uncertaintyRadiusKm,
        label: place.name,
        countryCode: place.countryCode,
        adminCodes: place.adminCodes,
        provenance: 'gazetteer_disambiguated',
        approximate: true,
        eligibleForPreciseMapQuery: false,
        redactedPersonalAddress,
        ...(primaryCheck.rejectedReason ? { conflictNote: primaryCheck.rejectedReason } : {}),
      };
    }

    return {
      precision: 'locality',
      coordinates: place.coordinates,
      uncertaintyRadiusKm: place.uncertaintyRadiusKm,
      label: place.name,
      countryCode: place.countryCode,
      adminCodes: place.adminCodes,
      provenance: 'gazetteer_disambiguated',
      approximate: true,
      eligibleForPreciseMapQuery: true,
      redactedPersonalAddress,
      ...(primaryCheck.rejectedReason ? { conflictNote: primaryCheck.rejectedReason } : {}),
    };
  }

  // Never fall back to an unlabeled country centroid or (0, 0).
  const countryCode = resolveCountryHint(report.countryHint);
  const note = disambiguationConflict ?? primaryCheck.rejectedReason;
  return {
    precision: 'unknown',
    label: countryCode ? `Unspecified location in ${countryCode}` : 'Unknown location',
    ...(countryCode ? { countryCode } : {}),
    provenance: disambiguationConflict ? 'conflicting_evidence' : 'missing',
    approximate: true,
    eligibleForPreciseMapQuery: false,
    redactedPersonalAddress,
    ...(note ? { conflictNote: note } : {}),
  };
}

export interface GeolocationFixture {
  readonly report: RawIncidentReport;
  readonly expectedPrecision: LocationPrecision;
  readonly expectedCountryCode?: string;
  readonly expectedLabelContains?: string;
}

export interface GeolocationEvaluation {
  readonly total: number;
  readonly localityAccuracy: number;
  readonly missingLocationCount: number;
  readonly falsePrecisePinCount: number;
}

export function evaluateGeolocationFixtures(
  fixtures: readonly GeolocationFixture[],
): GeolocationEvaluation {
  let localityTotal = 0;
  let localityMatched = 0;
  let missingLocationCount = 0;
  let falsePrecisePinCount = 0;

  for (const fixture of fixtures) {
    const loc = geolocateReport(fixture.report);
    if (loc.precision === 'unknown') missingLocationCount += 1;

    const expectsPrecise = fixture.expectedPrecision === 'point' || fixture.expectedPrecision === 'locality';
    if (!expectsPrecise && loc.eligibleForPreciseMapQuery) {
      falsePrecisePinCount += 1;
    }

    if (expectsPrecise) {
      localityTotal += 1;
      const precisionOk = loc.precision === fixture.expectedPrecision;
      const countryOk =
        !fixture.expectedCountryCode ||
        ('countryCode' in loc && loc.countryCode === fixture.expectedCountryCode);
      const labelOk =
        !fixture.expectedLabelContains ||
        normalizeIncidentText(loc.label).includes(normalizeIncidentText(fixture.expectedLabelContains));
      if (loc.eligibleForPreciseMapQuery && precisionOk && countryOk && labelOk) {
        localityMatched += 1;
      } else if (loc.eligibleForPreciseMapQuery && (!precisionOk || !countryOk || !labelOk)) {
        falsePrecisePinCount += 1;
      }
    }
  }

  return {
    total: fixtures.length,
    localityAccuracy: localityTotal === 0 ? 0 : localityMatched / localityTotal,
    missingLocationCount,
    falsePrecisePinCount,
  };
}

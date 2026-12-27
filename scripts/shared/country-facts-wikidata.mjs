// Shared Wikidata country-facts contract used by both the scheduled seeder
// (scripts/seed-country-facts.mjs) and the RPC handler
// (server/worldmonitor/intelligence/v1/get-country-facts.ts).
//
// Keep this module free of imports outside standard built-ins so both
// Railway's scripts-root containers and Vercel Edge can load it directly.

export const COUNTRY_FACTS_CANONICAL_KEY = 'intelligence:country-facts:wikidata:v1';
export const COUNTRY_FACTS_SEED_KEY_PREFIX = 'intel:country-facts:wikidata:seed:v1:';
export const COUNTRY_FACTS_LAST_GOOD_KEY_PREFIX = 'intel:country-facts:wikidata:last-good:v1:';
export const COUNTRY_FACTS_ACTIVATION_KEY = 'seed-activated:intelligence:country-facts';
export const COUNTRY_FACTS_TTL_SECONDS = 30 * 24 * 60 * 60;
export const COUNTRY_FACTS_MAX_STALE_MIN = 4320;
export const COUNTRY_FACTS_SOURCE_VERSION = 'wikidata-country-facts-v1';
export const MIN_COUNTRY_FACTS_COUNT = 150;
export const WIKIDATA_SPARQL_URL = 'https://query.wikidata.org/sparql';
export const WIKIMEDIA_UA = 'WorldMonitorCountryFacts/1.0 (https://worldmonitor.app; monitor@worldmonitor.app)';

export function countryFactsSeedKey(code) {
  return `${COUNTRY_FACTS_SEED_KEY_PREFIX}${code}`;
}

export function countryFactsLastGoodKey(code) {
  return `${COUNTRY_FACTS_LAST_GOOD_KEY_PREFIX}${code}`;
}

export function buildIso2ToM49(unToIso2) {
  return Object.fromEntries(
    Object.entries(unToIso2).map(([m49, iso2]) => [iso2, m49]),
  );
}

export function wikidataIdentityQuery(code) {
  return `SELECT ?country ?countryLabel ?m49 WHERE { ?country wdt:P297 "${code}". OPTIONAL { ?country wdt:P2082 ?m49 } FILTER NOT EXISTS { ?country wdt:P576 ?dissolved } SERVICE wikibase:label { bd:serviceParam wikibase:language "en,mul" } } LIMIT 10`;
}

export function wikidataIdentityBatchQuery(codes) {
  const values = codes.map((code) => `"${code}"`).join(' ');
  return `SELECT ?country ?code ?countryLabel ?m49 WHERE { VALUES ?code { ${values} } ?country wdt:P297 ?code. OPTIONAL { ?country wdt:P2082 ?m49 } FILTER NOT EXISTS { ?country wdt:P576 ?dissolved } SERVICE wikibase:label { bd:serviceParam wikibase:language "en,mul" } }`;
}

export function wikidataFactsQuery(entityId, code) {
  return `SELECT ?countryLabel ?headLabel ?officeLabel ?population ?area ?capitalLabel ?languageLabel ?currencyLabel WHERE { BIND(wd:${entityId} AS ?country) OPTIONAL { ?country p:P35 ?headStatement. ?headStatement ps:P35 ?head. FILTER NOT EXISTS { ?headStatement pq:P582 ?headEnd } OPTIONAL { ?headStatement pq:P39 ?office } } OPTIONAL { ?country wdt:P1082 ?population } OPTIONAL { ?country wdt:P2046 ?area } OPTIONAL { ?country wdt:P36 ?capital } OPTIONAL { ?country p:P37 ?languageStatement. ?languageStatement ps:P37 ?language. FILTER NOT EXISTS { ?languageStatement pq:P518 ?languageRegion } FILTER NOT EXISTS { ?languageStatement pq:P582 ?languageEnd } } OPTIONAL { ?country p:P38 ?currencyStatement. ?currencyStatement ps:P38 ?currency. FILTER NOT EXISTS { ?currencyStatement pq:P582 ?currencyEnd } FILTER NOT EXISTS { ?currencyStatement pq:P518 ?currencyRegion. ?currencyRegion wdt:P297 ?currencyRegionCode. FILTER(?currencyRegionCode != "${code}") } } SERVICE wikibase:label { bd:serviceParam wikibase:language "en,mul" } } ORDER BY ?capitalLabel ?languageLabel ?currencyLabel`;
}

export function wikidataFactsBatchQuery(entries) {
  const values = entries.map(({ entityId, code }) => `(wd:${entityId} "${code}")`).join(' ');
  return `SELECT ?country ?countryLabel ?headLabel ?officeLabel ?population ?area ?capitalLabel ?languageLabel ?currencyLabel WHERE { VALUES (?country ?iso2) { ${values} } OPTIONAL { ?country p:P35 ?headStatement. ?headStatement ps:P35 ?head. FILTER NOT EXISTS { ?headStatement pq:P582 ?headEnd } OPTIONAL { ?headStatement pq:P39 ?office } } OPTIONAL { ?country wdt:P1082 ?population } OPTIONAL { ?country wdt:P2046 ?area } OPTIONAL { ?country wdt:P36 ?capital } OPTIONAL { ?country p:P37 ?languageStatement. ?languageStatement ps:P37 ?language. FILTER NOT EXISTS { ?languageStatement pq:P518 ?languageRegion } FILTER NOT EXISTS { ?languageStatement pq:P582 ?languageEnd } } OPTIONAL { ?country p:P38 ?currencyStatement. ?currencyStatement ps:P38 ?currency. FILTER NOT EXISTS { ?currencyStatement pq:P582 ?currencyEnd } FILTER NOT EXISTS { ?currencyStatement pq:P518 ?currencyRegion. ?currencyRegion wdt:P297 ?currencyRegionCode. FILTER(?currencyRegionCode != ?iso2) } } SERVICE wikibase:label { bd:serviceParam wikibase:language "en,mul" } } ORDER BY ?country ?capitalLabel ?languageLabel ?currencyLabel`;
}

export function extractWikidataEntityId(uri) {
  return typeof uri === 'string' ? (uri.match(/\/entity\/(Q\d+)$/)?.[1] ?? null) : null;
}

export function selectWikidataEntityIdForM49(expectedM49, bindings) {
  if (!expectedM49 || !Array.isArray(bindings)) return null;

  const candidates = new Map();
  for (const binding of bindings) {
    const id = extractWikidataEntityId(binding?.country?.value);
    if (!id) continue;
    const codes = candidates.get(id) ?? new Set();
    const m49 = binding?.m49?.value;
    if (m49) codes.add(m49);
    candidates.set(id, codes);
  }

  const m49Matches = [...candidates.entries()]
    .filter(([, codes]) => codes.has(expectedM49))
    .map(([id]) => id);
  if (m49Matches.length === 1) return m49Matches[0] ?? null;
  if (m49Matches.length === 0 && candidates.size === 1) {
    return candidates.keys().next().value ?? null;
  }
  return null;
}

function cleanLabel(value) {
  const label = typeof value === 'string' ? value.trim() : '';
  return /^Q\d+$/.test(label) ? '' : label;
}

function uniqueLabels(values) {
  const seen = new Set();
  const labels = [];
  for (const value of values) {
    const label = cleanLabel(value);
    const key = label.toLocaleLowerCase('en');
    if (!label || seen.has(key)) continue;
    seen.add(key);
    labels.push(label);
  }
  return labels;
}

const LABEL_FIELDS = ['countryLabel', 'headLabel', 'officeLabel', 'capitalLabel', 'languageLabel', 'currencyLabel'];

export function parseWikidataFacts(bindings) {
  if (!Array.isArray(bindings) || bindings.length === 0) return null;

  // Without its label service, Wikidata answers with Q-IDs and valid numbers.
  // Such a response must not replace readable facts.
  const labels = bindings.flatMap((binding) => LABEL_FIELDS.map((field) => binding?.[field]?.value)).filter(Boolean);
  if (labels.length > 0 && !labels.some(cleanLabel)) return null;

  const firstLabel = (field) => {
    for (const binding of bindings) {
      const label = cleanLabel(binding?.[field]?.value);
      if (label) return label;
    }
    return '';
  };
  const firstNumber = (field) => {
    for (const binding of bindings) {
      const value = Number(binding?.[field]?.value);
      if (Number.isFinite(value) && value > 0) return value;
    }
    return 0;
  };

  return {
    headOfState: firstLabel('headLabel'),
    headOfStateTitle: firstLabel('officeLabel'),
    population: Math.trunc(firstNumber('population')),
    areaSqKm: firstNumber('area'),
    capital: firstLabel('capitalLabel'),
    languages: uniqueLabels(bindings.map((binding) => binding?.languageLabel?.value)),
    currencies: uniqueLabels(bindings.map((binding) => binding?.currencyLabel?.value)),
    countryName: firstLabel('countryLabel'),
  };
}

export function displayCountryName(code) {
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' }).of(code) ?? '';
  } catch {
    return '';
  }
}

export function normalizeWikiResult(code, result) {
  return {
    ...result,
    countryName: displayCountryName(code) || result.countryName,
  };
}

function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

export function isUsableWikiResult(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return typeof value.headOfState === 'string'
    && typeof value.headOfStateTitle === 'string'
    && typeof value.population === 'number'
    && Number.isFinite(value.population)
    && typeof value.areaSqKm === 'number'
    && Number.isFinite(value.areaSqKm)
    && typeof value.capital === 'string'
    && isStringArray(value.languages)
    && isStringArray(value.currencies)
    && typeof value.countryName === 'string';
}

export function hasWikidataFacts(value) {
  if (!isUsableWikiResult(value)) return false;
  return value.population > 0
    || value.areaSqKm > 0
    || value.capital.length > 0
    || value.headOfState.length > 0
    || value.languages.length > 0
    || value.currencies.length > 0;
}

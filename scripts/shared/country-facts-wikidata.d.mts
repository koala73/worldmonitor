// Types for scripts/shared/country-facts-wikidata.mjs so server/ consumers
// stay covered by `npm run typecheck:api`.

export interface WikidataBinding {
  country?: { value?: string };
  code?: { value?: string };
  countryLabel?: { value?: string };
  m49?: { value?: string };
  headLabel?: { value?: string };
  officeLabel?: { value?: string };
  population?: { value?: string };
  area?: { value?: string };
  capitalLabel?: { value?: string };
  languageLabel?: { value?: string };
  currencyLabel?: { value?: string };
}

export interface WikiResult {
  headOfState: string;
  headOfStateTitle: string;
  population: number;
  areaSqKm: number;
  capital: string;
  languages: string[];
  currencies: string[];
  countryName: string;
}

export declare const COUNTRY_FACTS_CANONICAL_KEY: 'intelligence:country-facts:wikidata:v1';
export declare const COUNTRY_FACTS_SEED_KEY_PREFIX: 'intel:country-facts:wikidata:seed:v1:';
export declare const COUNTRY_FACTS_LAST_GOOD_KEY_PREFIX: 'intel:country-facts:wikidata:last-good:v1:';
export declare const COUNTRY_FACTS_ACTIVATION_KEY: 'seed-activated:intelligence:country-facts';
export declare const COUNTRY_FACTS_TTL_SECONDS: number;
export declare const COUNTRY_FACTS_MAX_STALE_MIN: number;
export declare const COUNTRY_FACTS_SOURCE_VERSION: string;
export declare const MIN_COUNTRY_FACTS_COUNT: number;
export declare const WIKIDATA_SPARQL_URL: 'https://query.wikidata.org/sparql';
export declare const WIKIMEDIA_UA: string;

export declare function countryFactsSeedKey(code: string): string;
export declare function countryFactsLastGoodKey(code: string): string;
export declare function buildIso2ToM49(unToIso2: Record<string, string>): Record<string, string>;
export declare function wikidataIdentityQuery(code: string): string;
export declare function wikidataIdentityBatchQuery(codes: string[]): string;
export declare function wikidataFactsQuery(entityId: string, code: string): string;
export declare function wikidataFactsBatchQuery(entries: Array<{ code: string; entityId: string }>): string;
export declare function extractWikidataEntityId(uri: string | undefined): string | null;
export declare function selectWikidataEntityIdForM49(expectedM49: string | undefined, bindings: WikidataBinding[]): string | null;
export declare function parseWikidataFacts(bindings: WikidataBinding[]): WikiResult | null;
export declare function displayCountryName(code: string): string;
export declare function normalizeWikiResult(code: string, result: WikiResult): WikiResult;
export declare function emptyWikiResult(code: string): WikiResult;
export declare function isUsableWikiResult(value: unknown): value is WikiResult;
export declare function hasWikidataFacts(value: unknown): value is WikiResult;

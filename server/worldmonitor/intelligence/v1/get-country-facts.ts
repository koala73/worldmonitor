import type {
  ServerContext,
  GetCountryFactsRequest,
  GetCountryFactsResponse,
} from '../../../../src/generated/server/worldmonitor/intelligence/v1/service_server';
import { ValidationError } from '../../../../src/generated/server/worldmonitor/intelligence/v1/service_server';

import { isAssignedCountryCode } from '../../../../shared/country-code-resolve';
import { cachedFetchJson } from '../../../_shared/redis';
import { markNoCacheResponse } from '../../../_shared/response-headers';
import unToIso2Json from '../../../../scripts/shared/un-to-iso2.json';
import { anyAbortSignal } from '../../../../api/_abort-signal.js';

const FACTS_TTL = 86400;
const NEGATIVE_TTL = 120;
const UPSTREAM_TIMEOUT = 10_000;
const WIKIDATA_ATTEMPTS = 2;
// Edge functions must start responding within 25s. Both Wikidata queries and
// their retries share this one deadline, and the Wikipedia summary runs
// beside them, so a hung Wikidata cannot hold the response past it.
const WIKIDATA_BUDGET_MS = 12_000;
// A retry with less time than this left cannot finish, so it is not started.
const WIKIDATA_MIN_ATTEMPT_MS = 2_000;
const WIKIMEDIA_UA = 'WorldMonitorCountryFacts/1.0 (https://worldmonitor.app; monitor@worldmonitor.app)';
const ISO2_TO_M49 = Object.fromEntries(
  Object.entries(unToIso2Json as Record<string, string>).map(([m49, iso2]) => [iso2, m49]),
) as Record<string, string>;

interface WikidataBinding {
  country?: { value?: string };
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

interface WikidataResponse {
  results?: { bindings?: WikidataBinding[] };
}

interface WikipediaSummary {
  extract?: string;
  thumbnail?: { source?: string };
}

export async function getCountryFacts(
  ctx: ServerContext,
  req: GetCountryFactsRequest,
): Promise<GetCountryFactsResponse> {
  const code = req.countryCode?.toUpperCase() ?? '';
  // The proto checks shape only. Intl names an unassigned code such as ZZ
  // "Unknown Region", which this handler would otherwise look up on Wikipedia
  // and return as the country's facts.
  if (!isAssignedCountryCode(code)) {
    throw new ValidationError([{
      field: 'country_code',
      description: 'country_code must be an assigned ISO 3166-1 alpha-2 code, e.g. "IQ".',
    }]);
  }
  // The summary title is the Intl name; Wikidata's label only fills in when
  // Intl has none, and only that case waits for Wikidata.
  const intlName = displayCountryName(code);
  const wikidataPromise = fetchWikidata(code);
  const [wikidata, wikiSummary] = await Promise.all([
    wikidataPromise,
    intlName
      ? fetchWikipediaSummary(code, intlName)
      : wikidataPromise.then(({ data }) => (data?.countryName ? fetchWikipediaSummary(code, data.countryName) : null)),
  ]);
  const countryData = wikidata.data;
  // A failed or timed-out Wikidata phase answers with empty facts. Keep that
  // answer out of the CDN so the next request tries again; a legitimately
  // empty result (Antarctica) is still cached.
  if (wikidata.failed && ctx?.request) markNoCacheResponse(ctx.request);
  const countryName = countryData?.countryName || intlName;

  return {
    headOfState: countryData?.headOfState ?? '',
    headOfStateTitle: countryData?.headOfStateTitle ?? '',
    wikipediaSummary: wikiSummary?.extract ?? '',
    wikipediaThumbnailUrl: wikiSummary?.thumbnailUrl ?? '',
    population: countryData?.population ?? 0,
    capital: countryData?.capital ?? '',
    languages: countryData?.languages ?? [],
    currencies: countryData?.currencies ?? [],
    areaSqKm: countryData?.areaSqKm ?? 0,
    countryName,
  };
}

interface WikiResult {
  headOfState: string;
  headOfStateTitle: string;
  population: number;
  areaSqKm: number;
  capital: string;
  languages: string[];
  currencies: string[];
  countryName: string;
}

async function fetchWikidata(code: string): Promise<{ data: WikiResult | null; failed: boolean }> {
  if (!/^[A-Z]{2}$/.test(code)) return { data: null, failed: false };
  if (!ISO2_TO_M49[code]) return { data: null, failed: false };
  try {
    const data = await cachedFetchJson<WikiResult>(
      `intel:country-facts:wikidata:v7:${code}`,
      FACTS_TTL,
      async (signal) => {
        const deadline = Date.now() + WIKIDATA_BUDGET_MS;
        const entityId = await resolveWikidataEntityId(code, signal, deadline);
        if (!entityId) return null;
        const result = parseWikidataFacts(await queryWikidata(wikidataFactsQuery(entityId, code), signal, deadline));
        if (!result) return null;
        return { ...result, countryName: displayCountryName(code) || result.countryName };
      },
      NEGATIVE_TTL,
      { cacheFetcherErrors: false, timeoutMs: WIKIDATA_BUDGET_MS },
    );
    return { data, failed: false };
  } catch {
    return { data: null, failed: true };
  }
}

async function resolveWikidataEntityId(code: string, signal: AbortSignal, deadline: number): Promise<string | null> {
  return selectWikidataEntityId(
    code,
    await queryWikidata(
      `SELECT ?country ?countryLabel ?m49 WHERE { ?country wdt:P297 "${code}". OPTIONAL { ?country wdt:P2082 ?m49 } FILTER NOT EXISTS { ?country wdt:P576 ?dissolved } SERVICE wikibase:label { bd:serviceParam wikibase:language "en,mul" } } LIMIT 10`,
      signal,
      deadline,
    ),
  );
}

export function selectWikidataEntityId(code: string, bindings: WikidataBinding[]): string | null {
  const expectedM49 = ISO2_TO_M49[code];
  if (!expectedM49) return null;

  const candidates = new Map<string, Set<string>>();
  for (const binding of bindings) {
    const id = binding.country?.value?.match(/\/entity\/(Q\d+)$/)?.[1];
    if (!id) continue;
    const codes = candidates.get(id) ?? new Set<string>();
    const m49 = binding.m49?.value;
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

function wikidataFactsQuery(entityId: string, code: string): string {
  return `SELECT ?countryLabel ?headLabel ?officeLabel ?population ?area ?capitalLabel ?languageLabel ?currencyLabel WHERE { BIND(wd:${entityId} AS ?country) OPTIONAL { ?country p:P35 ?headStatement. ?headStatement ps:P35 ?head. FILTER NOT EXISTS { ?headStatement pq:P582 ?headEnd } OPTIONAL { ?headStatement pq:P39 ?office } } OPTIONAL { ?country wdt:P1082 ?population } OPTIONAL { ?country wdt:P2046 ?area } OPTIONAL { ?country wdt:P36 ?capital } OPTIONAL { ?country p:P37 ?languageStatement. ?languageStatement ps:P37 ?language. FILTER NOT EXISTS { ?languageStatement pq:P518 ?languageRegion } FILTER NOT EXISTS { ?languageStatement pq:P582 ?languageEnd } } OPTIONAL { ?country p:P38 ?currencyStatement. ?currencyStatement ps:P38 ?currency. FILTER NOT EXISTS { ?currencyStatement pq:P582 ?currencyEnd } FILTER NOT EXISTS { ?currencyStatement pq:P518 ?currencyRegion. ?currencyRegion wdt:P297 ?currencyRegionCode. FILTER(?currencyRegionCode != "${code}") } } SERVICE wikibase:label { bd:serviceParam wikibase:language "en,mul" } } ORDER BY ?capitalLabel ?languageLabel ?currencyLabel`;
}

async function queryWikidata(sparql: string, signal: AbortSignal, deadline: number): Promise<WikidataBinding[]> {
  const url = `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`;

  for (let attempt = 0; attempt < WIKIDATA_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await new Promise(resolve => setTimeout(resolve, Math.min(1_000, 250 * 2 ** (attempt - 1)) * (0.5 + Math.random() * 0.5)));
    signal.throwIfAborted();
    const remaining = deadline - Date.now();
    if (attempt > 0 && remaining < WIKIDATA_MIN_ATTEMPT_MS) throw new Error('Wikidata budget exhausted before retry');
    let response: Response;
    try {
      response = await fetch(url, {
        headers: { 'User-Agent': WIKIMEDIA_UA, Accept: 'application/json' },
        signal: anyAbortSignal([signal, AbortSignal.timeout(Math.max(1, Math.min(UPSTREAM_TIMEOUT, remaining)))]),
      });
    } catch (error) {
      if (signal.aborted || attempt === WIKIDATA_ATTEMPTS - 1) throw error;
      continue;
    }
    if (!response.ok) {
      const retryable = response.status === 429 || response.status >= 500;
      if (retryable && attempt < WIKIDATA_ATTEMPTS - 1) {
        await response.body?.cancel().catch(() => {});
        continue;
      }
      throw new Error(`Wikidata request failed with status ${response.status}`);
    }

    try {
      const data = (await response.json()) as WikidataResponse;
      return data.results?.bindings ?? [];
    } catch (error) {
      if (attempt === WIKIDATA_ATTEMPTS - 1) throw error;
    }
  }

  throw new Error('Wikidata request failed');
}

function parseWikidataFacts(bindings: WikidataBinding[]): WikiResult | null {
  if (bindings.length === 0) return null;

  const firstLabel = (field: keyof WikidataBinding): string => {
    for (const binding of bindings) {
      const label = cleanLabel(binding[field]?.value);
      if (label) return label;
    }
    return '';
  };
  const firstNumber = (field: 'population' | 'area'): number => {
    for (const binding of bindings) {
      const value = Number(binding[field]?.value);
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
    languages: uniqueLabels(bindings.map(binding => binding.languageLabel?.value)),
    currencies: uniqueLabels(bindings.map(binding => binding.currencyLabel?.value)),
    countryName: firstLabel('countryLabel'),
  };
}

function cleanLabel(value: string | undefined): string {
  const label = value?.trim() ?? '';
  return /^Q\d+$/.test(label) ? '' : label;
}

function uniqueLabels(values: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const value of values) {
    const label = cleanLabel(value);
    const key = label.toLocaleLowerCase('en');
    if (!label || seen.has(key)) continue;
    seen.add(key);
    labels.push(label);
  }
  return labels;
}

let enRegionDisplayNames: Intl.DisplayNames | null | undefined;

function displayCountryName(code: string): string {
  try {
    if (enRegionDisplayNames === undefined) {
      enRegionDisplayNames = new Intl.DisplayNames(['en'], { type: 'region' });
    }
    return enRegionDisplayNames?.of(code) ?? '';
  } catch {
    enRegionDisplayNames = null;
    return '';
  }
}

interface WikiSummaryResult {
  extract: string;
  thumbnailUrl: string;
}

async function fetchWikipediaSummary(code: string, countryName: string): Promise<WikiSummaryResult | null> {
  try {
    return await cachedFetchJson<WikiSummaryResult>(
      `intel:country-facts:wikisummary:${code}`,
      FACTS_TTL,
      async () => {
        try {
          const encoded = encodeURIComponent(countryName);
          const resp = await fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${encoded}`, {
            headers: { 'User-Agent': WIKIMEDIA_UA },
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT),
          });
          if (!resp.ok) return null;
          const data = (await resp.json()) as WikipediaSummary;
          return {
            extract: data.extract ?? '',
            thumbnailUrl: data.thumbnail?.source ?? '',
          };
        } catch {
          return null;
        }
      },
      NEGATIVE_TTL,
    );
  } catch {
    return null;
  }
}

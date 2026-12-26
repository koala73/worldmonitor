import type {
  ServerContext,
  GetCountryFactsRequest,
  GetCountryFactsResponse,
} from '../../../../src/generated/server/worldmonitor/intelligence/v1/service_server';
import { ValidationError } from '../../../../src/generated/server/worldmonitor/intelligence/v1/service_server';

import { isAssignedCountryCode } from '../../../../shared/country-code-resolve';
import { cachedFetchJson, cachedFetchJsonWithMeta, getCachedJson, setCachedJson } from '../../../_shared/redis';
import { markNoCacheResponse } from '../../../_shared/response-headers';
import unToIso2Json from '../../../../scripts/shared/un-to-iso2.json';
import { anyAbortSignal } from '../../../../api/_abort-signal.js';
import {
  COUNTRY_FACTS_TTL_SECONDS,
  WIKIDATA_SPARQL_URL,
  WIKIMEDIA_UA,
  type WikidataBinding,
  type WikiResult,
  buildIso2ToM49,
  countryFactsLastGoodKey,
  countryFactsSeedKey,
  displayCountryName,
  hasWikidataFacts,
  isUsableWikiResult,
  normalizeWikiResult,
  parseWikidataFacts,
  selectWikidataEntityIdForM49,
  wikidataFactsQuery,
  wikidataIdentityQuery,
} from '../../../../scripts/shared/country-facts-wikidata.mjs';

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
const ISO2_TO_M49 = buildIso2ToM49(unToIso2Json as Record<string, string>);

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

async function readSeededWikidata(code: string): Promise<WikiResult | null> {
  const cached = await getCachedJson(countryFactsSeedKey(code), true);
  if (!isUsableWikiResult(cached)) return null;
  const normalized = normalizeWikiResult(code, cached);
  if (hasWikidataFacts(normalized)) return normalized;
  return (await readLastGoodWikidata(code)) ?? normalized;
}

async function readLastGoodWikidata(code: string): Promise<WikiResult | null> {
  const cached = await getCachedJson(countryFactsLastGoodKey(code));
  if (!isUsableWikiResult(cached)) return null;
  const normalized = normalizeWikiResult(code, cached);
  return hasWikidataFacts(normalized) ? normalized : null;
}

async function fetchWikidata(code: string): Promise<{ data: WikiResult | null; failed: boolean }> {
  if (!/^[A-Z]{2}$/.test(code)) return { data: null, failed: false };
  if (!ISO2_TO_M49[code]) return { data: null, failed: false };

  const seeded = await readSeededWikidata(code);
  if (seeded) return { data: seeded, failed: false };

  const cacheKey = `intel:country-facts:wikidata:v7:${code}`;
  try {
    const { data, source, leader } = await cachedFetchJsonWithMeta<WikiResult>(
      cacheKey,
      FACTS_TTL,
      async (signal) => {
        const deadline = Date.now() + WIKIDATA_BUDGET_MS;
        const entityId = await resolveWikidataEntityId(code, signal, deadline);
        if (!entityId) return null;
        const result = parseWikidataFacts(await queryWikidata(wikidataFactsQuery(entityId, code), signal, deadline));
        if (!result) return null;
        return normalizeWikiResult(code, result);
      },
      NEGATIVE_TTL,
      { cacheFetcherErrors: false, timeoutMs: WIKIDATA_BUDGET_MS },
    );
    if (hasWikidataFacts(data)) {
      if (source === 'fresh' && leader) {
        await setCachedJson(countryFactsLastGoodKey(code), data, COUNTRY_FACTS_TTL_SECONDS);
      } else {
        const existingLastGood = await readLastGoodWikidata(code);
        if (!existingLastGood) {
          await setCachedJson(countryFactsLastGoodKey(code), data, COUNTRY_FACTS_TTL_SECONDS);
        }
      }
      return { data, failed: false };
    }
    const lastGood = await readLastGoodWikidata(code);
    if (lastGood) return { data: lastGood, failed: true };
    return { data, failed: false };
  } catch {
    const lastGood = await readLastGoodWikidata(code);
    return { data: lastGood, failed: true };
  }
}

async function resolveWikidataEntityId(code: string, signal: AbortSignal, deadline: number): Promise<string | null> {
  return selectWikidataEntityId(
    code,
    await queryWikidata(wikidataIdentityQuery(code), signal, deadline),
  );
}

export function selectWikidataEntityId(code: string, bindings: WikidataBinding[]): string | null {
  return selectWikidataEntityIdForM49(ISO2_TO_M49[code], bindings);
}

async function queryWikidata(sparql: string, signal: AbortSignal, deadline: number): Promise<WikidataBinding[]> {
  const url = `${WIKIDATA_SPARQL_URL}?format=json&query=${encodeURIComponent(sparql)}`;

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

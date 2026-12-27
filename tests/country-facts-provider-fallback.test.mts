import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';

import {
  COUNTRY_FACTS_SEED_KEY_PREFIX,
  countryFactsSeedKey,
} from '../scripts/shared/country-facts-wikidata.mjs';
import { __clearLocalUnavailableBackoffForTests } from '../server/_shared/redis.ts';
import { drainResponseHeaders } from '../server/_shared/response-headers.ts';
import {
  getCountryFacts,
  selectWikidataEntityId,
} from '../server/worldmonitor/intelligence/v1/get-country-facts.ts';

const originalFetch = globalThis.fetch;
const originalRedisUrl = process.env.UPSTASH_REDIS_REST_URL;
const originalRedisToken = process.env.UPSTASH_REDIS_REST_TOKEN;
const REDIS_URL = 'https://redis.country-facts.test';
const NEG_SENTINEL = '__WM_NEG__';

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  __clearLocalUnavailableBackoffForTests();
  restoreEnv('UPSTASH_REDIS_REST_URL', originalRedisUrl);
  restoreEnv('UPSTASH_REDIS_REST_TOKEN', originalRedisToken);
});

function configureRemoteRedis(): void {
  process.env.UPSTASH_REDIS_REST_URL = REDIS_URL;
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
}

// Calls the handler with a real request and reports whether it asked the
// gateway to keep the response out of the CDN.
async function getCountryFactsWithCacheMarker(countryCode: string) {
  const request = new Request(`https://worldmonitor.test/api/intelligence/v1/get-country-facts?country_code=${countryCode}`);
  const result = await getCountryFacts({ request } as never, { countryCode });
  return { result, noCache: drainResponseHeaders(request)?.['X-No-Cache'] === '1' };
}

function wikidataCacheWrites(writes: string[]): string[] {
  return writes.filter(body => body.includes('intel:country-facts:wikidata:v7:'));
}

function wikidataWritesContainNegSentinel(writes: string[]): boolean {
  return wikidataCacheWrites(writes).some(body => body.includes(NEG_SENTINEL));
}

function wikidataValue(value: string): { value: string } {
  return { value };
}

function wikidataEntity(qid: string, label: string, m49?: string): {
  country: { value: string };
  countryLabel: { value: string };
  m49?: { value: string };
} {
  return {
    country: { value: `http://www.wikidata.org/entity/${qid}` },
    countryLabel: { value: label },
    ...(m49 ? { m49: { value: m49 } } : {}),
  };
}

function isWikidataIdentityQuery(query: string): boolean {
  return query.includes('wdt:P297') && !/\bwd:Q\d+\b/.test(query);
}

const ISO_ENTITIES = {
  US: { qid: 'Q30', label: 'United States', m49: '840' },
  BR: { qid: 'Q155', label: 'Brazil', m49: '076' },
  FR: { qid: 'Q142', label: 'France', m49: '250' },
  JP: { qid: 'Q17', label: 'Japan', m49: '392' },
  ZA: { qid: 'Q258', label: 'South Africa', m49: '710' },
  AQ: { qid: 'Q51', label: 'Antarctica', m49: '010' },
  IN: { qid: 'Q668', label: 'India', m49: '356' },
  NL: { qid: 'Q55', label: 'Netherlands', m49: '528' },
} as const;

function identityBindingsForQuery(
  query: string,
  extra: Array<ReturnType<typeof wikidataEntity>> = [],
): Response | null {
  if (!isWikidataIdentityQuery(query)) return null;
  const code = query.match(/wdt:P297 "([A-Z]{2})"/)?.[1] as keyof typeof ISO_ENTITIES | undefined;
  const entity = code ? ISO_ENTITIES[code] : undefined;
  if (!entity) return null;
  return new Response(JSON.stringify({
    results: { bindings: [...extra, wikidataEntity(entity.qid, entity.label, entity.m49)] },
  }));
}

describe('getCountryFacts provider contract', () => {
  it('returns usable U.S. facts after the REST Countries v3 retirement', async () => {
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;

    const requestedHosts: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      requestedHosts.push(url.hostname);

      if (url.hostname === 'restcountries.com') {
        return new Response(JSON.stringify({
          success: false,
          data: null,
          errors: [{ message: 'This API version has been deprecated.' }],
        }));
      }

      if (url.hostname === 'query.wikidata.org') {
        assert.match(
          new Headers(init?.headers).get('User-Agent') ?? '',
          /^WorldMonitorCountryFacts\/\d/,
          'automated Wikimedia requests must identify the application',
        );
        const query = url.searchParams.get('query') ?? '';
        const identity = identityBindingsForQuery(query);
        if (identity) return identity;
        const headLabel = query.includes('wikibase:language "en,mul"')
          ? 'Donald Trump'
          : 'Q22686';
        const shared = {
          countryLabel: wikidataValue('United States'),
          headLabel: wikidataValue(headLabel),
          officeLabel: wikidataValue('president'),
          population: wikidataValue('340110988'),
          area: wikidataValue('9826675'),
          capitalLabel: wikidataValue('Washington, D.C.'),
          currencyLabel: wikidataValue('United States dollar'),
        };
        return new Response(JSON.stringify({
          results: {
            bindings: [
              { ...shared, languageLabel: wikidataValue('English') },
              ...(!query.includes('pq:P518')
                ? [
                    { ...shared, languageLabel: wikidataValue('Spanish') },
                    { ...shared, languageLabel: wikidataValue('Hawaiian') },
                  ]
                : []),
            ],
          },
        }));
      }

      if (url.hostname === 'en.wikipedia.org') {
        return new Response(JSON.stringify({
          extract: 'The United States is a country primarily located in North America.',
          thumbnail: { source: 'https://upload.wikimedia.org/us.png' },
        }));
      }

      throw new Error(`Unexpected country-facts request: ${url}`);
    }) as typeof fetch;

    const result = await getCountryFacts({} as never, { countryCode: 'US' });

    assert.deepEqual(result, {
      headOfState: 'Donald Trump',
      headOfStateTitle: 'president',
      wikipediaSummary: 'The United States is a country primarily located in North America.',
      wikipediaThumbnailUrl: 'https://upload.wikimedia.org/us.png',
      population: 340_110_988,
      capital: 'Washington, D.C.',
      languages: ['English'],
      currencies: ['United States dollar'],
      areaSqKm: 9_826_675,
      countryName: 'United States',
    });
    assert.ok(
      !requestedHosts.includes('restcountries.com'),
      'the retired REST Countries v3 endpoint must not be called',
    );
  });

  it('returns country-wide languages instead of every language used in the requested country', async () => {
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input);

      if (url.hostname === 'query.wikidata.org') {
        const query = url.searchParams.get('query') ?? '';
        const identity = identityBindingsForQuery(query);
        if (identity) {
          assert.match(query, /wdt:P297 "BR"/, 'the identity query must use the requested ISO country code');
          return identity;
        }
        assert.match(query, /\bwd:Q155\b/, 'facts query must pin the verified Brazil entity');

        const shared = {
          countryLabel: wikidataValue('Brazil'),
          population: wikidataValue('213421037'),
          area: wikidataValue('8515767'),
          capitalLabel: wikidataValue('Brasília'),
          headLabel: wikidataValue('Luiz Inácio Lula da Silva'),
          officeLabel: wikidataValue('president of Brazil'),
          currencyLabel: wikidataValue('Brazilian real'),
        };
        return new Response(JSON.stringify({
          results: {
            bindings: [
              { ...shared, languageLabel: wikidataValue('Portuguese') },
              ...(!query.includes('pq:P582 ?languageEnd')
                ? [{ ...shared, languageLabel: wikidataValue('Dutch') }]
                : []),
              ...(query.includes('wdt:P2936')
                ? [
                    { ...shared, languageLabel: wikidataValue('Nheengatu') },
                    { ...shared, languageLabel: wikidataValue('Pirahã') },
                  ]
                : []),
            ],
          },
        }));
      }

      if (url.hostname === 'en.wikipedia.org') {
        return new Response(JSON.stringify({ extract: 'Brazil is a country in South America.' }));
      }

      throw new Error(`Unexpected country-facts request: ${url}`);
    }) as typeof fetch;

    const result = await getCountryFacts({} as never, { countryCode: 'br' });

    assert.equal(result.countryName, 'Brazil');
    assert.equal(result.capital, 'Brasília');
    assert.deepEqual(result.languages, ['Portuguese']);
  });

  it('uses the same ISO-code query path for representative countries', async () => {
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;

    const countries = {
      FR: { m49: '250', qid: 'Q142', name: 'France', capital: 'Paris', language: 'French', currency: 'euro' },
      JP: { m49: '392', qid: 'Q17', name: 'Japan', capital: 'Tokyo', language: 'Japanese', currency: 'yen' },
      ZA: { m49: '710', qid: 'Q258', name: 'South Africa', capital: 'Bloemfontein', language: 'Zulu', currency: 'rand' },
    } as const;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input);

      if (url.hostname === 'query.wikidata.org') {
        const query = url.searchParams.get('query') ?? '';
        const identity = identityBindingsForQuery(query);
        if (identity) {
          const code = query.match(/wdt:P297 "([A-Z]{2})"/)?.[1] as keyof typeof countries | undefined;
          assert.ok(code && countries[code], 'the identity query must contain the requested ISO country code');
          assert.match(query, /OPTIONAL \{ \?country wdt:P2082 \?m49 \}/);
          assert.doesNotMatch(query, /wdt:P298/);
          return identity;
        }
        const qid = query.match(/\bwd:(Q\d+)\b/)?.[1];
        const country = Object.values(countries).find(entry => entry.qid === qid);
        assert.ok(country, 'facts query must pin a verified representative-country entity');
        const code = (Object.keys(countries) as Array<keyof typeof countries>)
          .find(key => countries[key].qid === qid);
        const currencies = code === 'FR'
          ? [
              ...(query.includes('wdt:P38') && !query.includes('?unscopedCurrencyStatement')
                ? ['CFP Franc']
                : []),
              ...(!query.includes('pq:P582 ?currencyEnd') ? ['French franc'] : []),
              country.currency,
            ]
          : [country.currency];
        return new Response(JSON.stringify({
          results: {
            bindings: currencies.map(currency => ({
              countryLabel: wikidataValue(country.name),
              population: wikidataValue('1000000'),
              area: wikidataValue('100000'),
              capitalLabel: wikidataValue(country.capital),
              languageLabel: wikidataValue(country.language),
              currencyLabel: wikidataValue(currency),
            })),
          },
        }));
      }

      if (url.hostname === 'en.wikipedia.org') {
        return new Response(JSON.stringify({ extract: 'Country summary.' }));
      }

      throw new Error(`Unexpected country-facts request: ${url}`);
    }) as typeof fetch;

    for (const [countryCode, expected] of Object.entries(countries)) {
      const result = await getCountryFacts({} as never, { countryCode: countryCode.toLowerCase() });
      assert.equal(result.countryName, expected.name);
      assert.equal(result.capital, expected.capital);
      assert.deepEqual(result.languages, [expected.language]);
      assert.deepEqual(result.currencies, [expected.currency]);
    }
  });

  it('retries one transient Wikidata failure before returning empty facts', async () => {
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;

    let wikidataAttempts = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input);

      if (url.hostname === 'query.wikidata.org') {
        wikidataAttempts += 1;
        const query = url.searchParams.get('query') ?? '';
        if (wikidataAttempts === 1) return new Response('temporarily unavailable', { status: 503 });
        const identity = identityBindingsForQuery(query);
        if (identity) return identity;
        return new Response(JSON.stringify({
          results: {
            bindings: [{
              countryLabel: wikidataValue('South Africa'),
              population: wikidataValue('62027503'),
              area: wikidataValue('1221037'),
              capitalLabel: wikidataValue('Bloemfontein'),
              languageLabel: wikidataValue('Zulu'),
              currencyLabel: wikidataValue('rand'),
            }],
          },
        }));
      }

      if (url.hostname === 'en.wikipedia.org') {
        return new Response(JSON.stringify({ extract: 'South Africa is a country in southern Africa.' }));
      }

      throw new Error(`Unexpected country-facts request: ${url}`);
    }) as typeof fetch;

    const result = await getCountryFacts({} as never, { countryCode: 'ZA' });

    assert.equal(wikidataAttempts, 3);
    assert.equal(result.population, 62_027_503);
    assert.equal(result.capital, 'Bloemfontein');
  });

  it('does not infer a language for a territory with no factual language binding', async () => {
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input);

      if (url.hostname === 'query.wikidata.org') {
        const query = url.searchParams.get('query') ?? '';
        if (query.includes('SELECT ?country ?countryLabel')) {
          return new Response(JSON.stringify({
            results: {
              bindings: [
                {
                  country: wikidataValue('http://www.wikidata.org/entity/Q51'),
                  countryLabel: wikidataValue('Antarctica'),
                  m49: wikidataValue('010'),
                },
                {
                  country: wikidataValue('http://www.wikidata.org/entity/Q10372207'),
                  countryLabel: wikidataValue('Antarctic Treaty area'),
                },
              ],
            },
          }));
        }
        assert.match(query, /\bwd:Q51\b/);
        const antarctica = {
          countryLabel: wikidataValue('Antarctica'),
          population: wikidataValue('1000'),
          area: wikidataValue('14200000'),
        };
        return new Response(JSON.stringify({
          results: {
            bindings: [antarctica],
          },
        }));
      }

      if (url.hostname === 'en.wikipedia.org') {
        return new Response(JSON.stringify({ extract: 'Antarctica is a continent.' }));
      }

      throw new Error(`Unexpected country-facts request: ${url}`);
    }) as typeof fetch;

    const result = await getCountryFacts({} as never, { countryCode: 'AQ' });

    assert.equal(result.countryName, 'Antarctica');
    assert.equal(result.areaSqKm, 14_200_000);
    assert.deepEqual(result.languages, []);
  });

  it('keeps official India languages when the factual list exceeds 100 rows', async () => {
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;

    // Labels that sort before English/Hindi, matching the live A-Tong..Desia truncation.
    const earlyLanguages = [
      'A-Tong', 'Adi', 'Angika', 'Ao', 'Assamese', 'Awadhi', 'Bagheli', 'Bagri',
      'Balti', 'Bangani', 'Banjari', 'Balti Tibetan', 'Bhojpuri', 'Bishnupriya',
      'Bodo', 'Braj', 'Bundeli', 'Chakma', 'Chhattisgarhi', 'Chokri', 'Chothe',
      'Deccani', 'Desia',
    ];
    const filler = Array.from({ length: 100 - earlyLanguages.length }, (_, index) => (
      `A-${String(index + 1).padStart(3, '0')}`
    ));
    const indiaLanguages = [...earlyLanguages, ...filler, 'English', 'Hindi', 'Tamil'];
    indiaLanguages.sort((left, right) => left.localeCompare(right, 'en'));
    assert.ok(indiaLanguages.length > 100);
    assert.ok(indiaLanguages.indexOf('English') >= 100);
    assert.ok(indiaLanguages.indexOf('Hindi') >= 100);

    let capturedQuery = '';
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input);

      if (url.hostname === 'query.wikidata.org') {
        const query = url.searchParams.get('query') ?? '';
        const identity = identityBindingsForQuery(query);
        if (identity) {
          assert.match(query, /wdt:P297 "IN"/);
          assert.match(query, /OPTIONAL \{ \?country wdt:P2082 \?m49 \}/);
          assert.doesNotMatch(query, /wdt:P298/);
          return identity;
        }
        capturedQuery = query;
        assert.match(capturedQuery, /\bwd:Q668\b/);
        const shared = {
          countryLabel: wikidataValue('India'),
          headLabel: wikidataValue('Droupadi Murmu'),
          officeLabel: wikidataValue('president'),
          population: wikidataValue('1400000000'),
          area: wikidataValue('3287263'),
          capitalLabel: wikidataValue('New Delhi'),
          currencyLabel: wikidataValue('Indian rupee'),
        };
        let bindings = indiaLanguages.map(language => ({
          ...shared,
          languageLabel: wikidataValue(language),
        }));
        const limitMatch = /\bLIMIT\s+(\d+)\s*$/i.exec(capturedQuery);
        if (limitMatch) bindings = bindings.slice(0, Number(limitMatch[1]));
        return new Response(JSON.stringify({ results: { bindings } }));
      }

      if (url.hostname === 'en.wikipedia.org') {
        return new Response(JSON.stringify({ extract: 'India is a country in South Asia.' }));
      }

      throw new Error(`Unexpected country-facts request: ${url}`);
    }) as typeof fetch;

    const result = await getCountryFacts({} as never, { countryCode: 'IN' });

    assert.doesNotMatch(capturedQuery, /\bLIMIT\b/i);
    assert.ok(result.languages.includes('Hindi'), `expected Hindi in ${JSON.stringify(result.languages)}`);
    assert.ok(result.languages.includes('English'), `expected English in ${JSON.stringify(result.languages)}`);
    assert.ok(result.languages.length > 100);
  });

  it('does not negative-cache a Wikidata status or transport failure', async () => {
    configureRemoteRedis();
    const redis = new Map<string, string>();
    const writes: string[] = [];
    let wikidataCalls = 0;
    let wikidataMode: 'status' | 'network' | 'ok' = 'status';

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const raw = String(input instanceof Request ? input.url : input);
      if (init?.method === 'POST' && init.body) {
        writes.push(String(init.body));
        const command = JSON.parse(String(init.body)) as [string, string, string];
        if (command[0] === 'SET') redis.set(command[1], command[2]);
        return new Response(JSON.stringify({ result: 'OK' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (raw.startsWith(`${REDIS_URL}/get/`)) {
        const key = decodeURIComponent(raw.slice(`${REDIS_URL}/get/`.length));
        return new Response(JSON.stringify({ result: redis.get(key) }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const url = new URL(raw);
      if (url.hostname === 'query.wikidata.org') {
        wikidataCalls += 1;
        const query = url.searchParams.get('query') ?? '';
        if (wikidataMode === 'status') return new Response('rate limited', { status: 429 });
        if (wikidataMode === 'network') throw new Error('wikidata network down');
        const identity = identityBindingsForQuery(query);
        if (identity) return identity;
        return new Response(JSON.stringify({
          results: {
            bindings: [{
              countryLabel: wikidataValue('United States'),
              headLabel: wikidataValue('Donald Trump'),
              officeLabel: wikidataValue('president'),
              population: wikidataValue('340110988'),
              area: wikidataValue('9826675'),
              capitalLabel: wikidataValue('Washington, D.C.'),
              languageLabel: wikidataValue('English'),
              currencyLabel: wikidataValue('United States dollar'),
            }],
          },
        }));
      }

      if (url.hostname === 'en.wikipedia.org') {
        return new Response(JSON.stringify({ extract: 'The United States is a country.' }));
      }

      throw new Error(`Unexpected country-facts request: ${raw}`);
    }) as typeof fetch;

    const { result: failed, noCache: failedNoCache } = await getCountryFactsWithCacheMarker('US');
    assert.equal(failedNoCache, true, 'empty facts from a failed lookup must not be cached at the CDN');
    assert.equal(failed.population, 0);
    assert.equal(failed.capital, '');
    assert.equal(failed.headOfState, '');
    assert.equal(wikidataCalls, 2, 'rate limits retry once, then throw without caching');
    assert.equal(wikidataCacheWrites(writes).length, 0);
    assert.equal(wikidataWritesContainNegSentinel(writes), false);

    const { result: stillFailed, noCache: backoffNoCache } = await getCountryFactsWithCacheMarker('US');
    assert.equal(backoffNoCache, true, 'empty facts during the outage backoff must not be cached at the CDN');
    assert.equal(stillFailed.population, 0);
    assert.equal(wikidataCalls, 2, 'isolate-local backoff must suppress Wikidata fan-out');
    assert.equal(wikidataCacheWrites(writes).length, 0);

    __clearLocalUnavailableBackoffForTests();
    wikidataMode = 'network';
    const { result: networkFailed, noCache: networkNoCache } = await getCountryFactsWithCacheMarker('US');
    assert.equal(networkNoCache, true);
    assert.equal(networkFailed.population, 0);
    assert.equal(wikidataCalls, 4, 'transport errors retry once, then throw without caching');
    assert.equal(wikidataWritesContainNegSentinel(writes), false);

    __clearLocalUnavailableBackoffForTests();
    wikidataMode = 'ok';
    const { result: recovered, noCache: recoveredNoCache } = await getCountryFactsWithCacheMarker('US');
    assert.equal(recoveredNoCache, false, 'recovered facts stay CDN-cacheable');
    assert.equal(recovered.population, 340_110_988);
    assert.equal(recovered.capital, 'Washington, D.C.');
    assert.equal(recovered.headOfState, 'Donald Trump');
    assert.equal(wikidataCalls, 6, 'recovery issues identity then facts after the outage');
    assert.equal(wikidataWritesContainNegSentinel(writes), false);
    assert.ok(
      wikidataCacheWrites(writes).some(body => body.includes('Donald Trump')),
      'recovered facts must be written as a positive cache entry',
    );
  });

  it('negative-caches a successful empty Wikidata result, not a later healthy payload', async () => {
    configureRemoteRedis();
    const redis = new Map<string, string>();
    const writes: string[] = [];
    let wikidataCalls = 0;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const raw = String(input instanceof Request ? input.url : input);
      if (init?.method === 'POST' && init.body) {
        writes.push(String(init.body));
        const command = JSON.parse(String(init.body)) as [string, string, string];
        if (command[0] === 'SET') redis.set(command[1], command[2]);
        return new Response(JSON.stringify({ result: 'OK' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (raw.startsWith(`${REDIS_URL}/get/`)) {
        const key = decodeURIComponent(raw.slice(`${REDIS_URL}/get/`.length));
        return new Response(JSON.stringify({ result: redis.get(key) }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const url = new URL(raw);
      if (url.hostname === 'query.wikidata.org') {
        wikidataCalls += 1;
        return new Response(JSON.stringify({ results: { bindings: [] } }));
      }

      if (url.hostname === 'en.wikipedia.org') {
        return new Response(JSON.stringify({ extract: 'Antarctica is a continent.' }));
      }

      throw new Error(`Unexpected country-facts request: ${raw}`);
    }) as typeof fetch;

    const { result: empty, noCache: emptyNoCache } = await getCountryFactsWithCacheMarker('AQ');
    assert.equal(emptyNoCache, false, 'a legitimately empty result stays CDN-cacheable');
    assert.equal(empty.population, 0);
    assert.deepEqual(empty.languages, []);
    assert.equal(wikidataCalls, 1);
    assert.equal(wikidataWritesContainNegSentinel(writes), true);

    const { result: cachedEmpty, noCache: cachedEmptyNoCache } = await getCountryFactsWithCacheMarker('AQ');
    assert.equal(cachedEmptyNoCache, false);
    assert.equal(cachedEmpty.population, 0);
    assert.equal(wikidataCalls, 1, 'successful empty must be served from NEG_SENTINEL');
  });

  it('answers inside the platform response limit when Wikidata never responds', async () => {
    configureRemoteRedis();
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });

    const writes: string[] = [];
    const wikidataSignals: AbortSignal[] = [];
    let wikipediaRequestedAtMs: number | null = null;
    const startedAt = Date.now();
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const raw = String(input instanceof Request ? input.url : input);
      if (init?.method === 'POST' && init.body) {
        writes.push(String(init.body));
        return new Response(JSON.stringify({ result: 'OK' }), { status: 200 });
      }
      if (raw.startsWith(`${REDIS_URL}/get/`)) {
        return new Response(JSON.stringify({ result: null }), { status: 200 });
      }
      const url = new URL(raw);
      if (url.hostname === 'query.wikidata.org') {
        const signal = init?.signal;
        if (signal) wikidataSignals.push(signal);
        return new Promise<Response>((_, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      if (url.hostname === 'en.wikipedia.org') {
        wikipediaRequestedAtMs = Date.now() - startedAt;
        return new Response(JSON.stringify({ extract: 'Germany is a country in Central Europe.' }));
      }
      throw new Error(`Unexpected country-facts request: ${url}`);
    }) as typeof fetch;

    const flush = async (): Promise<void> => {
      for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve));
    };

    let settled = false;
    const pending = getCountryFactsWithCacheMarker('DE').then((value) => {
      settled = true;
      return value;
    });
    try {
      await flush();
      for (let elapsed = 0; elapsed < 15_000 && !settled; elapsed += 1_000) {
        mock.timers.tick(1_000);
        await flush();
      }
      assert.equal(settled, true, 'a hung Wikidata must not hold the response past 15s of a 25s platform limit');

      const { result, noCache } = await pending;
      assert.equal(noCache, true, 'empty facts from a timed-out lookup must not be cached at the CDN');
      assert.equal(result.population, 0);
      assert.equal(result.capital, '');
      assert.equal(result.countryName, 'Germany');
      assert.equal(result.wikipediaSummary, 'Germany is a country in Central Europe.');
      assert.equal(wikipediaRequestedAtMs, 0, 'the Wikipedia summary must not wait for Wikidata');
      assert.equal(wikidataSignals.length, 1, 'no Wikidata retry may start after the phase deadline');
      assert.equal(wikidataSignals[0]?.aborted, true, 'the hung Wikidata request must be cancelled at the deadline');
      assert.equal(wikidataCacheWrites(writes).length, 0, 'a timed-out Wikidata phase must not be cached, negatively or otherwise');
    } finally {
      // Let a hung pre-fix fetcher hit the cache layer's 30s backstop so its
      // in-flight entry cannot leak into later tests.
      for (let elapsed = 0; elapsed < 60_000 && !settled; elapsed += 1_000) {
        mock.timers.tick(1_000);
        await flush();
      }
      mock.timers.reset();
    }
  });

  it('does not start a Wikidata retry that cannot finish before the deadline', async () => {
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });

    let wikidataCalls = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname === 'query.wikidata.org') {
        wikidataCalls += 1;
        // A slow failure that leaves under the retry floor of the 12s budget.
        return new Promise<Response>((_, reject) => {
          setTimeout(() => reject(new Error('wikidata slow failure')), 10_500);
        });
      }
      if (url.hostname === 'en.wikipedia.org') {
        return new Response(JSON.stringify({ extract: 'Italy is a country in Southern Europe.' }));
      }
      throw new Error(`Unexpected country-facts request: ${url}`);
    }) as typeof fetch;

    const flush = async (): Promise<void> => {
      for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve));
    };

    let settled = false;
    let settledAtMs = 0;
    const startedAt = Date.now();
    const pending = getCountryFacts({} as never, { countryCode: 'IT' }).then((value) => {
      settled = true;
      settledAtMs = Date.now() - startedAt;
      return value;
    });
    try {
      await flush();
      // 100ms steps keep the retry backoff apart from the 12s deadline.
      for (let elapsed = 0; elapsed < 15_000 && !settled; elapsed += 100) {
        mock.timers.tick(100);
        await flush();
      }
      assert.equal(settled, true);
      const result = await pending;
      assert.equal(result.population, 0);
      assert.equal(result.wikipediaSummary, 'Italy is a country in Southern Europe.');
      assert.equal(wikidataCalls, 1, 'a retry with under the floor left must not start');
      assert.ok(settledAtMs < 12_000, `expected settlement before the 12s deadline, got ${settledAtMs}ms`);
    } finally {
      for (let elapsed = 0; elapsed < 60_000 && !settled; elapsed += 1_000) {
        mock.timers.tick(1_000);
        await flush();
      }
      mock.timers.reset();
    }
  });

  it('uses an ISO-only entity fallback only when the candidate is unique', () => {
    assert.equal(
      selectWikidataEntityId('XK', [wikidataEntity('Q1246', 'Kosovo')]),
      'Q1246',
    );
    assert.equal(
      selectWikidataEntityId('NL', [
        wikidataEntity('Q55', 'Netherlands'),
        wikidataEntity('Q29999', 'Kingdom of the Netherlands'),
      ]),
      null,
    );
  });

  it('resolves NL to Q55 and does not mix Kingdom of the Netherlands facts', async () => {
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;

    const identityQueries: string[] = [];
    const factsQueries: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input);

      if (url.hostname === 'query.wikidata.org') {
        const query = url.searchParams.get('query') ?? '';
        if (isWikidataIdentityQuery(query)) {
          identityQueries.push(query);
          assert.match(query, /wdt:P297 "NL"/);
          assert.match(query, /OPTIONAL \{ \?country wdt:P2082 \?m49 \}/);
          return new Response(JSON.stringify({
            results: {
              bindings: [
                wikidataEntity('Q29999', 'Kingdom of the Netherlands'),
                wikidataEntity('Q55', 'Netherlands', '528'),
              ],
            },
          }));
        }

        factsQueries.push(query);
        assert.match(query, /\bwd:Q55\b/, 'facts query must pin the verified Netherlands entity');
        assert.doesNotMatch(query, /\bwd:Q29999\b/);
        assert.doesNotMatch(query, /\?country wdt:P297/);
        assert.match(query, /\?currencyRegion wdt:P297 \?currencyRegionCode/);

        return new Response(JSON.stringify({
          results: {
            bindings: [{
              countryLabel: wikidataValue('Kingdom of the Netherlands'),
              headLabel: wikidataValue('Willem-Alexander'),
              officeLabel: wikidataValue('King of the Netherlands'),
              population: wikidataValue('17900000'),
              area: wikidataValue('41543'),
              capitalLabel: wikidataValue('Amsterdam'),
              currencyLabel: wikidataValue('euro'),
              languageLabel: wikidataValue('Dutch'),
            }],
          },
        }));
      }

      if (url.hostname === 'en.wikipedia.org') {
        return new Response(JSON.stringify({
          extract: 'The Netherlands is a country in Northwestern Europe.',
        }));
      }

      throw new Error(`Unexpected country-facts request: ${url}`);
    }) as typeof fetch;

    assert.equal(
      selectWikidataEntityId('NL', [
        wikidataEntity('Q29999', 'Kingdom of the Netherlands'),
        wikidataEntity('Q55', 'Netherlands', '528'),
      ]),
      'Q55',
    );

    const result = await getCountryFacts({} as never, { countryCode: 'NL' });

    assert.equal(identityQueries.length, 1);
    assert.match(identityQueries[0], /wdt:P297 "NL"/);
    assert.match(identityQueries[0], /OPTIONAL \{ \?country wdt:P2082 \?m49 \}/);
    assert.doesNotMatch(identityQueries[0], /wdt:P298/);
    assert.equal(factsQueries.length, 1);
    assert.match(factsQueries[0], /\?currencyRegion wdt:P297 \?currencyRegionCode/);
    assert.doesNotMatch(factsQueries[0], /\?country wdt:P297/);
    assert.deepEqual(result, {
      headOfState: 'Willem-Alexander',
      headOfStateTitle: 'King of the Netherlands',
      wikipediaSummary: 'The Netherlands is a country in Northwestern Europe.',
      wikipediaThumbnailUrl: '',
      population: 17_900_000,
      capital: 'Amsterdam',
      languages: ['Dutch'],
      currencies: ['euro'],
      areaSqKm: 41_543,
      countryName: 'Netherlands',
    });
  });

  it('serves seeded country facts from Redis without calling Wikidata', async () => {
    configureRemoteRedis();
    const redis = new Map<string, string>();
    redis.set(
      countryFactsSeedKey('TZ'),
      JSON.stringify({
        headOfState: 'Samia Suluhu Hassan',
        headOfStateTitle: 'President of Tanzania',
        population: 67_462_121,
        areaSqKm: 947_303,
        capital: 'Dodoma',
        languages: ['Swahili', 'English'],
        currencies: ['Tanzanian shilling'],
        countryName: 'Tanzania',
      }),
    );

    const redisGets: string[] = [];
    let wikidataCalls = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const raw = String(input instanceof Request ? input.url : input);
      if (init?.method === 'POST' && init.body) {
        const command = JSON.parse(String(init.body)) as [string, string, string];
        if (command[0] === 'SET') redis.set(command[1], command[2]);
        return new Response(JSON.stringify({ result: 'OK' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (raw.startsWith(`${REDIS_URL}/get/`)) {
        const key = decodeURIComponent(raw.slice(`${REDIS_URL}/get/`.length));
        redisGets.push(key);
        assert.ok(
          key.startsWith(COUNTRY_FACTS_SEED_KEY_PREFIX) || key.startsWith('intel:country-facts:wikisummary:'),
          `Unexpected Redis read for seeded hit: ${key}`,
        );
        return new Response(JSON.stringify({ result: redis.get(key) ?? null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const url = new URL(raw);
      if (url.hostname === 'query.wikidata.org') {
        wikidataCalls += 1;
        throw new Error('Wikidata must not be called when seeded facts exist');
      }
      if (url.hostname === 'en.wikipedia.org') {
        return new Response(JSON.stringify({ extract: 'Tanzania is a country in East Africa.' }));
      }
      throw new Error(`Unexpected country-facts request: ${raw}`);
    }) as typeof fetch;

    const { result, noCache } = await getCountryFactsWithCacheMarker('TZ');

    assert.equal(wikidataCalls, 0);
    assert.ok(redisGets.includes(countryFactsSeedKey('TZ')));
    assert.equal(redisGets.some((key) => key.startsWith('intel:country-facts:wikidata:v7:')), false);
    assert.equal(noCache, false);
    assert.deepEqual(result, {
      headOfState: 'Samia Suluhu Hassan',
      headOfStateTitle: 'President of Tanzania',
      wikipediaSummary: 'Tanzania is a country in East Africa.',
      wikipediaThumbnailUrl: '',
      population: 67_462_121,
      capital: 'Dodoma',
      languages: ['Swahili', 'English'],
      currencies: ['Tanzanian shilling'],
      areaSqKm: 947_303,
      countryName: 'Tanzania',
    });
  });

  it('retains last-good facts when Wikidata fails or exhausts its budget after cache expiry', async () => {
    configureRemoteRedis();
    const redis = new Map<string, string>();
    const writes: string[] = [];
    let wikidataMode: 'ok' | 'slow-fail' = 'ok';
    let wikidataCalls = 0;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const raw = String(input instanceof Request ? input.url : input);
      if (init?.method === 'POST' && init.body) {
        writes.push(String(init.body));
        const command = JSON.parse(String(init.body)) as [string, string, string];
        if (command[0] === 'SET') redis.set(command[1], command[2]);
        return new Response(JSON.stringify({ result: 'OK' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (raw.startsWith(`${REDIS_URL}/get/`)) {
        const key = decodeURIComponent(raw.slice(`${REDIS_URL}/get/`.length));
        return new Response(JSON.stringify({ result: redis.get(key) ?? null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const url = new URL(raw);
      if (url.hostname === 'en.wikipedia.org') {
        return new Response(JSON.stringify({ extract: 'Turkey is a transcontinental country.' }));
      }
      if (url.hostname === 'query.wikidata.org') {
        wikidataCalls += 1;
        if (wikidataMode === 'slow-fail') {
          return new Promise<Response>((_, reject) => {
            setTimeout(() => reject(new Error('wikidata slow failure')), 10_500);
          });
        }
        const query = url.searchParams.get('query') ?? '';
        if (isWikidataIdentityQuery(query)) {
          return new Response(JSON.stringify({
            results: { bindings: [wikidataEntity('Q43', 'Turkey', '792')] },
          }));
        }
        return new Response(JSON.stringify({
          results: {
            bindings: [{
              countryLabel: wikidataValue('Turkey'),
              headLabel: wikidataValue('Recep Tayyip Erdoğan'),
              officeLabel: wikidataValue('President of Turkey'),
              population: wikidataValue('85372377'),
              area: wikidataValue('783562'),
              capitalLabel: wikidataValue('Ankara'),
              languageLabel: wikidataValue('Turkish'),
              currencyLabel: wikidataValue('Turkish lira'),
            }],
          },
        }));
      }
      throw new Error(`Unexpected country-facts request: ${raw}`);
    }) as typeof fetch;

    const initial = await getCountryFactsWithCacheMarker('TR');
    assert.equal(initial.noCache, false);
    assert.equal(initial.result.population, 85_372_377);
    assert.equal(initial.result.capital, 'Ankara');

    // Simulate 24h TTL expiry on the primary v7 key while last-good survives.
    redis.delete('intel:country-facts:wikidata:v7:TR');
    writes.length = 0;
    wikidataMode = 'slow-fail';
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });

    const flush = async (): Promise<void> => {
      for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve));
    };

    let settled = false;
    const pending = getCountryFactsWithCacheMarker('TR').then((value) => {
      settled = true;
      return value;
    });
    try {
      await flush();
      for (let elapsed = 0; elapsed < 15_000 && !settled; elapsed += 100) {
        mock.timers.tick(100);
        await flush();
      }
      assert.equal(settled, true);

      const fallback = await pending;
      assert.equal(fallback.noCache, true, 'stale fallback keeps X-No-Cache so CDN does not pin it for 24h');
      assert.equal(fallback.result.population, 85_372_377);
      assert.equal(fallback.result.capital, 'Ankara');
      assert.equal(fallback.result.headOfState, 'Recep Tayyip Erdoğan');
      assert.deepEqual(fallback.result.languages, ['Turkish']);
      assert.deepEqual(fallback.result.currencies, ['Turkish lira']);
      assert.equal(fallback.result.areaSqKm, 783_562);
      assert.equal(wikidataCalls, 3, 'initial 2 queries + 1 timed-out attempt (no retry past budget)');
      assert.equal(wikidataCacheWrites(writes).length, 0);
      assert.equal(wikidataWritesContainNegSentinel(writes), false);
    } finally {
      for (let elapsed = 0; elapsed < 60_000 && !settled; elapsed += 1_000) {
        mock.timers.tick(1_000);
        await flush();
      }
      mock.timers.reset();
    }

    // Subsequent visitor during isolate backoff also gets last-good immediately without hitting Wikidata.
    const duringBackoff = await getCountryFactsWithCacheMarker('TR');
    assert.equal(duringBackoff.noCache, true);
    assert.equal(duringBackoff.result.population, 85_372_377);
    assert.equal(duringBackoff.result.capital, 'Ankara');
    assert.equal(wikidataCalls, 3);
  });

  it('does not overwrite last-good with stripped Q-ID labels and serves retained facts', async () => {
    configureRemoteRedis();
    const redis = new Map<string, string>();
    const writes: string[] = [];
    const retainedFacts = {
      headOfState: 'Recep Tayyip Erdoğan',
      headOfStateTitle: 'President of Turkey',
      population: 85_372_377,
      areaSqKm: 783_562,
      capital: 'Ankara',
      languages: ['Turkish'],
      currencies: ['Turkish lira'],
      countryName: 'Turkey',
    };
    redis.set('intel:country-facts:wikidata:last-good:v1:TR', JSON.stringify(retainedFacts));

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const raw = String(input instanceof Request ? input.url : input);
      if (init?.method === 'POST' && init.body) {
        writes.push(String(init.body));
        const command = JSON.parse(String(init.body)) as [string, string, string];
        if (command[0] === 'SET') redis.set(command[1], command[2]);
        return new Response(JSON.stringify({ result: 'OK' }), { status: 200 });
      }
      if (raw.startsWith(`${REDIS_URL}/get/`)) {
        const key = decodeURIComponent(raw.slice(`${REDIS_URL}/get/`.length));
        return new Response(JSON.stringify({ result: redis.get(key) ?? null }), { status: 200 });
      }
      const url = new URL(raw);
      if (url.hostname === 'en.wikipedia.org') {
        return new Response(JSON.stringify({ extract: 'Turkey summary.' }));
      }
      if (url.hostname === 'query.wikidata.org') {
        const query = url.searchParams.get('query') ?? '';
        if (isWikidataIdentityQuery(query)) {
          return new Response(JSON.stringify({
            results: { bindings: [wikidataEntity('Q43', 'Turkey', '792')] },
          }));
        }
        return new Response(JSON.stringify({
          results: {
            bindings: [{
              countryLabel: wikidataValue('Q43'),
              capitalLabel: wikidataValue('Q3640'),
              population: wikidataValue('90000000'),
              area: wikidataValue('783562'),
            }],
          },
        }));
      }
      throw new Error(`Unexpected country-facts request: ${raw}`);
    }) as typeof fetch;

    const { result, noCache } = await getCountryFactsWithCacheMarker('TR');
    assert.equal(noCache, true);
    assert.equal(result.population, 85_372_377);
    assert.equal(result.capital, 'Ankara');
    assert.equal(result.headOfState, 'Recep Tayyip Erdoğan');

    const storedLastGood = JSON.parse(redis.get('intel:country-facts:wikidata:last-good:v1:TR') ?? '{}');
    assert.equal(storedLastGood.population, 85_372_377);
    assert.equal(writes.some((body) => body.includes('last-good')), false);

    // Without retained facts, the answer stays out of the CDN and out of Redis.
    redis.delete('intel:country-facts:wikidata:last-good:v1:TR');
    __clearLocalUnavailableBackoffForTests();
    const unlabelled = await getCountryFactsWithCacheMarker('TR');
    assert.equal(unlabelled.noCache, true);
    assert.equal(unlabelled.result.population, 0);
    assert.equal(wikidataCacheWrites(writes).length, 0);
  });

  it('backfills last-good from a warm v7 cache hit when the seed has no facts', async () => {
    configureRemoteRedis();
    const redis = new Map<string, string>();
    const warmFacts = {
      headOfState: 'President Warm',
      headOfStateTitle: 'president',
      population: 68_000_000,
      areaSqKm: 643_801,
      capital: 'Paris',
      languages: ['French'],
      currencies: ['euro'],
      countryName: 'France',
    };
    redis.set('intel:country-facts:wikidata:v7:FR', JSON.stringify(warmFacts));
    redis.set(countryFactsSeedKey('FR'), JSON.stringify({
      ...warmFacts,
      headOfState: '',
      headOfStateTitle: '',
      population: 0,
      areaSqKm: 0,
      capital: '',
      languages: [],
      currencies: [],
    }));
    redis.set('intel:country-facts:wikisummary:FR', JSON.stringify({ extract: 'France summary.', thumbnailUrl: '' }));

    let wikidataCalls = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const raw = String(input instanceof Request ? input.url : input);
      if (init?.method === 'POST' && init.body) {
        const command = JSON.parse(String(init.body)) as [string, string, string];
        if (command[0] === 'SET') redis.set(command[1], command[2]);
        return new Response(JSON.stringify({ result: 'OK' }), { status: 200 });
      }
      if (raw.startsWith(`${REDIS_URL}/get/`)) {
        const key = decodeURIComponent(raw.slice(`${REDIS_URL}/get/`.length));
        return new Response(JSON.stringify({ result: redis.get(key) ?? null }), { status: 200 });
      }
      const url = new URL(raw);
      if (url.hostname === 'query.wikidata.org') {
        wikidataCalls += 1;
        return new Response('gateway timeout', { status: 504 });
      }
      throw new Error(`Unexpected country-facts request: ${raw}`);
    }) as typeof fetch;

    const warmHit = await getCountryFactsWithCacheMarker('FR');
    assert.equal(warmHit.noCache, false);
    assert.equal(warmHit.result.population, 68_000_000);
    assert.equal(wikidataCalls, 0);
    assert.equal(
      JSON.parse(redis.get('intel:country-facts:wikidata:last-good:v1:FR') ?? '{}').capital,
      'Paris',
    );

    // After warm v7 expiry and a failing Wikidata call, backfilled last-good preserves facts.
    redis.delete('intel:country-facts:wikidata:v7:FR');
    const afterExpiry = await getCountryFactsWithCacheMarker('FR');
    assert.equal(afterExpiry.noCache, true);
    assert.equal(afterExpiry.result.population, 68_000_000);
    assert.equal(afterExpiry.result.capital, 'Paris');
  });
});

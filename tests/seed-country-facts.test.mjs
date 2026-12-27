import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { __testing__ as healthTesting } from '../api/health.js';
import {
  COUNTRY_CODES,
  COUNTRY_FACTS_SEED_OPTIONS,
  ISO2_TO_M49,
  declareCountryFactsRecords,
  fetchCountryFactsCorpus,
  publishCountryFactsCohort,
  validateCountryFactsPayload,
} from '../scripts/seed-country-facts.mjs';
import {
  COUNTRY_FACTS_ACTIVATION_KEY,
  COUNTRY_FACTS_CANONICAL_KEY,
  COUNTRY_FACTS_MAX_STALE_MIN,
  COUNTRY_FACTS_TTL_SECONDS,
  MIN_COUNTRY_FACTS_COUNT,
  countryFactsSeedKey,
} from '../scripts/shared/country-facts-wikidata.mjs';

function makeFactRow(code, entityId, overrides = {}) {
  return {
    country: { value: `http://www.wikidata.org/entity/${entityId}` },
    countryLabel: { value: `Country ${code}` },
    headLabel: { value: `Leader ${code}` },
    officeLabel: { value: 'President' },
    population: { value: '1000000' },
    area: { value: '50000' },
    capitalLabel: { value: `Capital ${code}` },
    languageLabel: { value: 'English' },
    currencyLabel: { value: 'Dollar' },
    ...overrides,
  };
}

function parseSparqlFromUrl(input) {
  const url = new URL(String(input));
  return url.searchParams.get('query') ?? '';
}

function extractCodesFromIdentityQuery(query) {
  const match = query.match(/VALUES \?code \{([^}]*)\}/);
  if (!match) return [];
  return [...match[1].matchAll(/"([A-Z]{2})"/g)].map((entry) => entry[1]);
}

function extractEntriesFromFactsQuery(query) {
  const match = query.match(/VALUES \(\?country \?iso2\) \{([^}]*)\}/);
  if (!match) return [];
  return [...match[1].matchAll(/\(wd:(Q\d+) "([A-Z]{2})"\)/g)].map((entry) => ({
    entityId: entry[1],
    code: entry[2],
  }));
}

describe('seed-country-facts', () => {
  it('batches identity and facts queries, disambiguates M49, and seeds all countries', async () => {
    let queryCount = 0;
    const fetchImpl = async (input) => {
      queryCount += 1;
      const query = parseSparqlFromUrl(input);
      if (query.includes('VALUES ?code')) {
        const codes = extractCodesFromIdentityQuery(query);
        const bindings = [];
        for (let i = 0; i < codes.length; i += 1) {
          const code = codes[i];
          if (code === 'NL') {
            bindings.push({
              country: { value: 'http://www.wikidata.org/entity/Q29999' },
              code: { value: 'NL' },
              countryLabel: { value: 'Kingdom of the Netherlands' },
            });
            bindings.push({
              country: { value: 'http://www.wikidata.org/entity/Q55' },
              code: { value: 'NL' },
              countryLabel: { value: 'Netherlands' },
              m49: { value: '528' },
            });
          } else {
            bindings.push({
              country: { value: `http://www.wikidata.org/entity/Q${1000 + COUNTRY_CODES.indexOf(code)}` },
              code: { value: code },
              countryLabel: { value: `Country ${code}` },
              m49: { value: ISO2_TO_M49[code] },
            });
          }
        }
        return new Response(JSON.stringify({ results: { bindings } }), { status: 200 });
      }

      const entries = extractEntriesFromFactsQuery(query);
      const bindings = entries.map(({ code, entityId }) => (
        code === 'NL'
          ? makeFactRow('NL', entityId, {
              countryLabel: { value: 'Kingdom of the Netherlands' },
              capitalLabel: { value: 'Amsterdam' },
              headLabel: { value: 'Willem-Alexander' },
            })
          : makeFactRow(code, entityId)
      ));
      return new Response(JSON.stringify({ results: { bindings } }), { status: 200 });
    };

    const result = await fetchCountryFactsCorpus({
      fetchImpl,
      sleepFn: async () => {},
      readPrevious: async () => null,
      now: () => Date.parse('2026-12-26T00:00:00.000Z'),
    });

    assert.equal(result.freshCount, COUNTRY_CODES.length);
    assert.equal(result.retainedCount, 0);
    assert.deepEqual(result.failedCodes, []);
    assert.equal(result.countries.NL.capital, 'Amsterdam');
    assert.equal(result.countries.NL.headOfState, 'Willem-Alexander');
    assert.equal(result.countries.NL.countryName, 'Netherlands');
    assert.equal(result.countries.TR.population, 1_000_000);
    assert.ok(queryCount < 40, `expected batched SPARQL (<40 queries for ${COUNTRY_CODES.length} countries), got ${queryCount}`);
    assert.equal(validateCountryFactsPayload(result), true);
    assert.equal(declareCountryFactsRecords(result), COUNTRY_CODES.length);
  });

  it('bisects failing facts batches and carries forward prior entries for failed countries', async () => {
    const previousCountries = Object.fromEntries(
      COUNTRY_CODES.map((code) => [
        code,
        {
          headOfState: `Prior Leader ${code}`,
          headOfStateTitle: 'President',
          population: 42_000,
          areaSqKm: 1234,
          capital: `Prior Capital ${code}`,
          languages: ['PriorLang'],
          currencies: ['PriorCurrency'],
          countryName: code,
        },
      ]),
    );

    const fetchImpl = async (input) => {
      const query = parseSparqlFromUrl(input);
      if (query.includes('VALUES ?code')) {
        const codes = extractCodesFromIdentityQuery(query);
        const bindings = codes.map((code) => ({
          country: { value: `http://www.wikidata.org/entity/Q${2000 + COUNTRY_CODES.indexOf(code)}` },
          code: { value: code },
          countryLabel: { value: `Country ${code}` },
          m49: { value: ISO2_TO_M49[code] },
        }));
        return new Response(JSON.stringify({ results: { bindings } }), { status: 200 });
      }

      const entries = extractEntriesFromFactsQuery(query);
      if (entries.some((entry) => entry.code === 'TZ')) {
        return new Response('SPARQL timeout', { status: 504 });
      }
      return new Response(JSON.stringify({
        results: {
          bindings: entries.map(({ code, entityId }) => makeFactRow(code, entityId, {
            capitalLabel: { value: `Fresh Capital ${code}` },
          })),
        },
      }), { status: 200 });
    };

    const prevDelay = process.env.WM_SEED_RETRY_DELAY_MS;
    process.env.WM_SEED_RETRY_DELAY_MS = '0';
    try {
      const result = await fetchCountryFactsCorpus({
        fetchImpl,
        sleepFn: async () => {},
        readPrevious: async () => ({ countries: previousCountries }),
        now: () => Date.parse('2026-12-26T00:00:00.000Z'),
      });

      assert.deepEqual(result.failedCodes, ['TZ']);
      assert.equal(result.retainedCount, 1);
      assert.equal(result.freshCount, COUNTRY_CODES.length - 1);
      assert.equal(result.countries.TZ.capital, 'Prior Capital TZ');
      assert.equal(result.countries.TZ.headOfState, 'Prior Leader TZ');
      assert.equal(result.countries.KE.capital, 'Fresh Capital KE');
      assert.equal(validateCountryFactsPayload(result), true);
    } finally {
      if (prevDelay === undefined) delete process.env.WM_SEED_RETRY_DELAY_MS;
      else process.env.WM_SEED_RETRY_DELAY_MS = prevDelay;
    }
  });

  it('throws nonRetryable when Wikidata produces zero populated fresh countries', async () => {
    const prevDelay = process.env.WM_SEED_RETRY_DELAY_MS;
    process.env.WM_SEED_RETRY_DELAY_MS = '0';
    try {
      await assert.rejects(
        () => fetchCountryFactsCorpus({
          fetchImpl: async () => new Response('service unavailable', { status: 503 }),
          sleepFn: async () => {},
          readPrevious: async () => null,
        }),
        (err) => /0 populated fresh countries/.test(err.message) && err.nonRetryable === true,
      );
    } finally {
      if (prevDelay === undefined) delete process.env.WM_SEED_RETRY_DELAY_MS;
      else process.env.WM_SEED_RETRY_DELAY_MS = prevDelay;
    }
  });

  it('retains prior populated entries when Wikidata returns HTTP 200 empty or stripped Q-ID bindings', async () => {
    const previousCountries = Object.fromEntries(
      COUNTRY_CODES.map((code) => [code, {
        headOfState: `Prior Leader ${code}`,
        headOfStateTitle: 'president',
        population: 2_000_000,
        areaSqKm: 20_000,
        capital: `Prior Capital ${code}`,
        languages: ['English'],
        currencies: ['Dollar'],
        countryName: code,
      }]),
    );

    const fetchImpl = async (url) => {
      const sparql = new URL(url).searchParams.get('query') || '';
      if (sparql.includes('VALUES ?code')) {
        const codes = [...sparql.matchAll(/"([A-Z]{2})"/g)].map((m) => m[1]);
        // Simulate HTTP 200 empty bindings for US (and identity-missing) while populating others.
        return new Response(JSON.stringify({
          results: {
            bindings: codes
              .filter((code) => code !== 'US')
              .map((code, idx) => ({
                code: { value: code },
                country: { value: `http://www.wikidata.org/entity/Q${9000 + idx}` },
                countryLabel: { value: `Country ${code}` },
                m49: { value: ISO2_TO_M49[code] },
              })),
          },
        }), { status: 200 });
      }
      const entries = [...sparql.matchAll(/\(wd:(Q\d+)\s+"([A-Z]{2})"\)/g)]
        .map((m) => ({ entityId: m[1], code: m[2] }));
      // Without its label service, Wikidata returns Q-IDs next to valid numbers.
      return new Response(JSON.stringify({
        results: {
          bindings: entries.map(({ code, entityId }) => (
            code === 'DE'
              ? makeFactRow(code, entityId, {
                  countryLabel: { value: entityId },
                  headLabel: { value: 'Q567' },
                  officeLabel: { value: 'Q25223' },
                  capitalLabel: { value: 'Q64' },
                  languageLabel: { value: 'Q188' },
                  currencyLabel: { value: 'Q4916' },
                })
              : makeFactRow(code, entityId, { capitalLabel: { value: `Fresh Capital ${code}` } })
          )),
        },
      }), { status: 200 });
    };

    const result = await fetchCountryFactsCorpus({
      fetchImpl,
      sleepFn: async () => {},
      readPrevious: async () => ({ countries: previousCountries }),
      now: () => Date.parse('2026-12-26T00:00:00.000Z'),
    });

    assert.equal(result.freshCount, COUNTRY_CODES.length - 2);
    assert.equal(result.retainedCount, 2);
    assert.equal(result.countries.US.population, 2_000_000);
    assert.equal(result.countries.US.capital, 'Prior Capital US');
    assert.equal(result.countries.DE.population, 2_000_000);
    assert.equal(result.countries.DE.capital, 'Prior Capital DE');
    assert.equal(result.countries.TR.capital, 'Fresh Capital TR');

    // Without prior facts there is no entry that could overwrite a published key.
    const first = await fetchCountryFactsCorpus({ fetchImpl, sleepFn: async () => {}, readPrevious: async () => null });
    assert.equal('US' in first.countries, false);
    assert.equal('DE' in first.countries, false);

    // Empty bindings across every batch must also count 0 populated fresh countries and mark nonRetryable.
    await assert.rejects(
      () => fetchCountryFactsCorpus({
        fetchImpl: async () => new Response(JSON.stringify({ results: { bindings: [] } }), { status: 200 }),
        sleepFn: async () => {},
        readPrevious: async () => ({ countries: previousCountries }),
      }),
      (err) => /0 populated fresh countries/.test(err.message) && err.nonRetryable === true,
    );
  });

  it('publishes fenced per-country keys, canonical key, and fenced activation marker', async () => {
    const commands = [];
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(String(init.body));
      if (String(url).endsWith('/pipeline')) {
        commands.push(...body);
        return new Response(JSON.stringify(body.map(() => ({ result: [1, ''] }))), { status: 200 });
      }
      commands.push(body);
      const reply = body[0] === 'EVAL' ? [1, ''] : 'OK';
      return new Response(JSON.stringify({ result: reply }), { status: 200 });
    };

    await publishCountryFactsCohort(
      {
        countries: {
          US: {
            headOfState: 'President',
            headOfStateTitle: 'president',
            population: 340_000_000,
            areaSqKm: 9_800_000,
            capital: 'Washington, D.C.',
            languages: ['English'],
            currencies: ['United States dollar'],
            countryName: 'United States',
          },
        },
      },
      {
        lockFence: { lockKey: 'seed-lock:intelligence:country-facts', runId: 'run-1', ttlMs: 260_000 },
        canonicalKey: COUNTRY_FACTS_CANONICAL_KEY,
        payload: '{"_seed":{"fetchedAt":1},"data":{"countries":{}}}',
        ttlSeconds: COUNTRY_FACTS_TTL_SECONDS,
        fetchImpl,
        credentials: { url: 'https://redis.test', token: 'token' },
      },
    );

    assert.ok(commands.some((cmd) => cmd[0] === 'EVAL' && cmd[4] === countryFactsSeedKey('US')));
    assert.ok(commands.some((cmd) => cmd[0] === 'EVAL' && cmd[4] === COUNTRY_FACTS_CANONICAL_KEY));
    assert.ok(commands.some((cmd) => cmd[0] === 'EVAL' && cmd[4] === COUNTRY_FACTS_ACTIVATION_KEY && cmd[7] === '1' && cmd[8] === ''));
  });

  it('registers Country-Facts in relay-backup bundle, railway watchPatterns, and health', () => {
    const bundleSrc = readFileSync(new URL('../scripts/seed-bundle-relay-backup.mjs', import.meta.url), 'utf8');
    assert.match(bundleSrc, /label:\s*'Country-Facts'[\s\S]*script:\s*'seed-country-facts\.mjs'[\s\S]*intervalMs:\s*DAY/);

    const railway = JSON.parse(readFileSync(new URL('../scripts/railway-services.json', import.meta.url), 'utf8'));
    const relayBackup = railway.find((entry) => entry.service === 'seed-bundle-relay-backup');
    assert.ok(relayBackup);
    assert.ok(relayBackup.watchPatterns.includes('scripts/seed-country-facts.mjs'));
    assert.ok(relayBackup.watchPatterns.includes('scripts/shared/country-facts-wikidata.mjs'));
    assert.ok(relayBackup.watchPatterns.includes('scripts/shared/un-to-iso2.json'));

    const { STANDALONE_KEYS, SEED_META, ON_DEMAND_KEYS, ACTIVATION_MARKERS, classifyKey } = healthTesting;
    assert.equal(STANDALONE_KEYS.countryFacts, COUNTRY_FACTS_CANONICAL_KEY);
    assert.equal(SEED_META.countryFacts.key, 'seed-meta:intelligence:country-facts');
    assert.equal(SEED_META.countryFacts.maxStaleMin, COUNTRY_FACTS_MAX_STALE_MIN);
    assert.equal(SEED_META.countryFacts.minRecordCount, MIN_COUNTRY_FACTS_COUNT);
    assert.equal(ACTIVATION_MARKERS.countryFacts, COUNTRY_FACTS_ACTIVATION_KEY);
    assert.ok(ON_DEMAND_KEYS.has('countryFacts'));
    assert.ok(COUNTRY_FACTS_TTL_SECONDS > COUNTRY_FACTS_MAX_STALE_MIN * 60);
    assert.equal(COUNTRY_FACTS_SEED_OPTIONS.ttlSeconds, COUNTRY_FACTS_TTL_SECONDS);

    const now = Date.parse('2026-12-26T12:00:00.000Z');
    const makeCtx = ({ strens = {}, metaValues = {}, activationStates = {} } = {}) => ({
      containmentEvidenceByName: new Map(),
      keyStrens: new Map(Object.entries(strens)),
      keyErrors: new Map(),
      keyMetaValues: new Map(Object.entries(metaValues)),
      keyMetaErrors: new Map(),
      activationStates: new Map(Object.entries(activationStates)),
      now,
    });

    assert.equal(
      classifyKey('countryFacts', COUNTRY_FACTS_CANONICAL_KEY, { allowOnDemand: true }, makeCtx({
        activationStates: { countryFacts: false },
      })).status,
      'EMPTY_ON_DEMAND',
    );
    assert.equal(
      classifyKey('countryFacts', COUNTRY_FACTS_CANONICAL_KEY, { allowOnDemand: true }, makeCtx({
        activationStates: { countryFacts: true },
      })).status,
      'EMPTY',
    );
    assert.equal(
      classifyKey('countryFacts', COUNTRY_FACTS_CANONICAL_KEY, { allowOnDemand: true }, makeCtx({
        activationStates: { countryFacts: true },
        strens: { [COUNTRY_FACTS_CANONICAL_KEY]: 4096 },
        metaValues: {
          'seed-meta:intelligence:country-facts': JSON.stringify({
            fetchedAt: now,
            recordCount: MIN_COUNTRY_FACTS_COUNT,
          }),
        },
      })).status,
      'OK',
    );
    assert.equal(
      classifyKey('countryFacts', COUNTRY_FACTS_CANONICAL_KEY, { allowOnDemand: true }, makeCtx({
        activationStates: { countryFacts: true },
        strens: { [COUNTRY_FACTS_CANONICAL_KEY]: 4096 },
        metaValues: {
          'seed-meta:intelligence:country-facts': JSON.stringify({
            fetchedAt: now - (COUNTRY_FACTS_MAX_STALE_MIN + 1) * 60_000,
            recordCount: MIN_COUNTRY_FACTS_COUNT,
          }),
        },
      })).status,
      'STALE_SEED',
    );
    assert.equal(
      classifyKey('countryFacts', COUNTRY_FACTS_CANONICAL_KEY, { allowOnDemand: true }, makeCtx({
        activationStates: { countryFacts: true },
        strens: { [COUNTRY_FACTS_CANONICAL_KEY]: 4096 },
        metaValues: {
          'seed-meta:intelligence:country-facts': JSON.stringify({
            fetchedAt: now,
            recordCount: MIN_COUNTRY_FACTS_COUNT - 1,
          }),
        },
      })).status,
      'COVERAGE_PARTIAL',
    );
  });
});

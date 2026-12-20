import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import {
  CHINA_COVERAGE_ENTRIES,
  CHINA_COVERAGE_CONTENT_STATUS,
  CHINA_COVERAGE_LAUNCH_STATUS,
  CHINA_COVERAGE_REASON_CODES,
  CHINA_COVERAGE_STATUS,
  CHINA_COVERAGE_SUMMARY_KEY,
  CHINA_COVERAGE_TRANSPORT_STATUS,
} from '../scripts/china-coverage-manifest.mjs';
import {
  chinaCoverageReadCommands,
  evaluateChinaCoverage,
  formatChinaCoverageHuman,
  normalizeChinaProblemIdentity,
  readChinaCoverageInputs,
} from '../scripts/china-coverage-health.mjs';
import { chinaCoverageActivationCommand } from '../scripts/seed-china-coverage-health.mjs';
import { __testing__ as healthTesting } from '../api/health.js';

const NOW = Date.parse('2026-07-13T12:00:00.000Z');

function singleEntry(overrides = {}) {
  return {
    id: 'test.china-row',
    label: 'Test China row',
    ownerIssue: 5271,
    launchStatus: 'launched',
    transport: {
      key: 'seed-meta:test',
      maxAgeMin: 60,
      timestampPaths: [['fetchedAt']],
    },
    content: {
      key: 'data:test',
      maxAgeMin: 180,
      probe: {
        kind: 'array-match',
        path: ['rows'],
        field: 'countryCode',
        values: ['CN'],
        timestampPaths: [['observedAt']],
      },
    },
    ...overrides,
  };
}

function evaluate(entry, data = {}, meta = {}) {
  return evaluateChinaCoverage({ entries: [entry], data, meta, now: NOW });
}

function degradedEntry(id) {
  return singleEntry({
    id,
    transport: { ...singleEntry().transport, key: `seed-meta:${id}` },
    content: { ...singleEntry().content, key: `data:${id}` },
  });
}

function evaluateDegraded(id, previous = null) {
  const entry = degradedEntry(id);
  return evaluateChinaCoverage({
    entries: [entry],
    data: { [`data:${id}`]: { rows: [{ countryCode: 'US', observedAt: '2026-07-13T11:30:00Z' }] } },
    meta: { [`seed-meta:${id}`]: { fetchedAt: NOW - 10 * 60_000, status: 'ok' } },
    now: NOW,
    previous,
  });
}

describe('China coverage manifest', () => {
  it('declares stable unique IDs for every required launched and planned lane', () => {
    const ids = CHINA_COVERAGE_ENTRIES.map((entry) => entry.id);
    assert.equal(new Set(ids).size, ids.length, 'coverage IDs must be unique');
    assert.deepEqual(CHINA_COVERAGE_STATUS, ['healthy', 'degraded', 'unavailable', 'planned', 'blocked']);
    assert.ok(CHINA_COVERAGE_TRANSPORT_STATUS.includes('fresh'));
    assert.ok(CHINA_COVERAGE_CONTENT_STATUS.includes('partial'));
    assert.deepEqual(CHINA_COVERAGE_LAUNCH_STATUS, ['launched', 'planned', 'blocked']);

    for (const required of [
      'economic.bis-policy',
      'economic.imf-macro',
      'energy.jodi-oil',
      'energy.jodi-gas',
      'energy.spine',
      'trade.comtrade-reporter-156',
      'supply-chain.ccfi',
      'market.china-index',
      'news.china',
      'aviation.china-hubs',
      'macro.china-snapshot',
      'macro.china-release-calendar',
      'policy.official-events',
      'hazards.western-pacific-cyclones',
      'hazards.hko-warnings',
    ]) {
      assert.ok(ids.includes(required), `missing manifest entry ${required}`);
    }

    assert.equal(
      CHINA_COVERAGE_ENTRIES.find((entry) => entry.id === 'macro.china-snapshot')?.launchStatus,
      'launched',
    );
    assert.equal(
      CHINA_COVERAGE_ENTRIES.find((entry) => entry.id === 'macro.china-release-calendar')?.launchStatus,
      'launched',
    );
    assert.deepEqual(
      CHINA_COVERAGE_ENTRIES.find((entry) => entry.id === 'policy.official-events')?.content,
      {
        key: 'china:policy-events:v1',
        maxAgeMin: 180 * 1_440,
        probe: {
          kind: 'object',
          requiredTruthyPaths: [['events']],
          timestampPaths: [['events', '*', 'publicationDate']],
        },
      },
    );
    assert.equal(
      CHINA_COVERAGE_ENTRIES.find((entry) => entry.id === 'hazards.hko-warnings')?.launchStatus,
      'launched',
    );
    assert.equal(
      CHINA_COVERAGE_ENTRIES.find((entry) => entry.id === 'hazards.western-pacific-cyclones')?.launchStatus,
      'launched',
    );
    assert.equal(
      CHINA_COVERAGE_ENTRIES.find((entry) => entry.id === 'aviation.china-hubs')?.transport.key,
      'seed-meta:aviation:intl',
    );
    assert.equal(
      CHINA_COVERAGE_ENTRIES.find((entry) => entry.id === 'aviation.china-hubs')?.launchStatus,
      'launched',
      'the canonical per-hub coverage contract is now provider-backed',
    );
    for (const id of ['energy.jodi-oil', 'energy.jodi-gas']) {
      assert.equal(
        CHINA_COVERAGE_ENTRIES.find((entry) => entry.id === id)?.launchStatus,
        'blocked',
        `${id} must remain explicit until its source-specific China contract is available`,
      );
    }
    assert.equal(
      CHINA_COVERAGE_ENTRIES.find((entry) => entry.id === 'news.china')?.launchStatus,
      'launched',
      'China news is now backed by a source-specific projection, not global ranking',
    );
    assert.deepEqual(
      CHINA_COVERAGE_ENTRIES.find((entry) => entry.id === 'aviation.china-hubs')?.content.probe,
      {
        kind: 'array-coverage',
        path: ['coverage'],
        field: 'iata',
        values: ['PEK', 'PVG', 'CAN', 'SZX', 'CTU', 'KMG', 'URC', 'HKG'],
        validField: 'status',
        validValues: ['normal', 'disruption'],
        timestampPaths: [['updatedAt']],
      },
    );
  });

  it('builds a read-only Redis audit pipeline', () => {
    const commands = chinaCoverageReadCommands(['one', 'two']);
    assert.deepEqual(commands, [['GET', 'one'], ['GET', 'two']]);
    assert.ok(commands.every(([command]) => command === 'GET'));
  });

  it('writes the activation marker durably without an expiry', () => {
    assert.deepEqual(
      chinaCoverageActivationCommand({ evaluatedAt: '2026-07-13T12:00:00.000Z' }),
      [
        'SET',
        'seed-activated:health:china-coverage',
        JSON.stringify({ activatedAt: '2026-07-13T12:00:00.000Z' }),
      ],
    );
  });

  it('keeps the Edge health key and status projection aligned with the manifest', () => {
    assert.equal(healthTesting.CHINA_COVERAGE_SUMMARY_KEY, CHINA_COVERAGE_SUMMARY_KEY);
    const projected = (status) => ({
      schemaVersion: 1,
      countryCode: 'CN',
      status,
      evaluatedAt: '2026-07-13T12:00:00.000Z',
      entries: [{
        id: 'test.china-row',
        launchStatus: 'launched',
        status,
        reasonCodes: status === 'healthy' ? [] : ['CHINA_ROW_MISSING'],
      }],
      counts: {
        total: 1,
        launched: 1,
        planned: 0,
        blocked: 0,
        healthy: status === 'healthy' ? 1 : 0,
        degraded: status === 'degraded' ? 1 : 0,
        unavailable: status === 'unavailable' ? 1 : 0,
      },
    });
    assert.equal(healthTesting.projectChinaCoverageStatus(projected('healthy')).status, 'OK');
    assert.equal(healthTesting.projectChinaCoverageStatus(projected('degraded')).status, 'CHINA_DEGRADED');
    assert.equal(healthTesting.projectChinaCoverageStatus(projected('unavailable')).status, 'CHINA_UNAVAILABLE');
    assert.equal(healthTesting.projectChinaCoverageStatus({
      ...projected('healthy'),
      entries: [],
      counts: {},
    }).reason, 'SUMMARY_INVALID');
    assert.equal(healthTesting.projectChinaCoverageStatus(projected('healthy'), true).status, 'REDIS_PARTIAL');

    const staleHealthy = healthTesting.composeChinaCoverageStatus(
      { status: 'STALE_SEED', records: 14, seedAgeMin: 181 },
      projected('healthy'),
    );
    assert.equal(staleHealthy.status, 'STALE_SEED');
    assert.equal(staleHealthy.chinaStatus, 'healthy');
    assert.equal(staleHealthy.seedStatus, 'STALE_SEED');

    const staleUnavailable = healthTesting.composeChinaCoverageStatus(
      { status: 'STALE_SEED', records: 14, seedAgeMin: 181 },
      projected('unavailable'),
    );
    assert.equal(staleUnavailable.status, 'CHINA_UNAVAILABLE');
    assert.equal(staleUnavailable.seedStatus, 'STALE_SEED');

    const failedDegraded = healthTesting.composeChinaCoverageStatus(
      { status: 'SEED_ERROR', records: 14 },
      projected('degraded'),
    );
    assert.equal(failedDegraded.status, 'CHINA_DEGRADED');
    assert.equal(failedDegraded.seedStatus, 'SEED_ERROR');

    const missing = healthTesting.composeChinaCoverageStatus(
      { status: 'EMPTY', records: 0 },
      projected('healthy'),
    );
    assert.deepEqual(missing, { status: 'EMPTY', records: 0 });
  });

  it('counts canonical provider coverage rather than synthetic aviation bootstrap filler', () => {
    const aviation = CHINA_COVERAGE_ENTRIES.find((entry) => entry.id === 'aviation.china-hubs');
    const alerts = ['PEK', 'PVG', 'CAN', 'HKG'].map((iata) => ({
      iata,
      severity: 'FLIGHT_DELAY_SEVERITY_NORMAL',
      updatedAt: NOW,
    }));
    const coverage = ['PEK', 'PVG', 'CAN', 'SZX', 'CTU', 'KMG', 'URC', 'HKG'].map((iata) => ({
      iata,
      status: 'normal',
      updatedAt: NOW,
    }));
    const result = evaluate(
      aviation,
      { 'aviation:delays-bootstrap:v2': { alerts, coverage } },
      { 'seed-meta:aviation:intl': { fetchedAt: NOW, status: 'ok' } },
    );

    assert.equal(result.entries[0].launchStatus, 'launched');
    assert.equal(result.entries[0].status, 'healthy');
    assert.equal(result.counts.launched, 1);
    assert.equal(result.counts.planned, 0);

    const providerFailure = evaluate(
      aviation,
      {
        'aviation:delays-bootstrap:v2': {
          alerts,
          coverage: coverage.map((hub) => (hub.iata === 'URC' ? { ...hub, status: 'failed' } : hub)),
        },
      },
      { 'seed-meta:aviation:intl': { fetchedAt: NOW, status: 'ok' } },
    );
    assert.equal(providerFailure.entries[0].status, 'degraded');
    assert.deepEqual(providerFailure.entries[0].content, {
      status: 'partial', ageMin: null, maxAgeMin: 120, required: 8, present: 7, missingValues: ['URC'],
    });
    assert.ok(providerFailure.entries[0].reasonCodes.includes(CHINA_COVERAGE_REASON_CODES.CHINA_COVERAGE_PARTIAL));

    const providerOmission = evaluate(
      aviation,
      {
        'aviation:delays-bootstrap:v2': {
          alerts,
          coverage: coverage.map((hub) => (hub.iata === 'KMG' ? { ...hub, status: 'omitted' } : hub)),
        },
      },
      { 'seed-meta:aviation:intl': { fetchedAt: NOW, status: 'ok' } },
    );
    assert.equal(providerOmission.entries[0].status, 'degraded');
    assert.deepEqual(providerOmission.entries[0].content, {
      status: 'partial', ageMin: null, maxAgeMin: 120, required: 8, present: 7, missingValues: ['KMG'],
    });
    assert.ok(providerOmission.entries[0].reasonCodes.includes(CHINA_COVERAGE_REASON_CODES.CHINA_COVERAGE_PARTIAL));
  });

  it('uses Railway market transport plus the seeded CN index payload for China market coverage', () => {
    const market = CHINA_COVERAGE_ENTRIES.find((entry) => entry.id === 'market.china-index');
    const data = {
      'market:stock-index:v1:CN': {
        available: true,
        price: 3355,
        fetchedAt: NOW,
      },
    };

    const transport = { 'seed-meta:market:stocks': { fetchedAt: NOW, status: 'ok' } };
    const rpcOnly = { 'market:stock-index:rpc:v1:CN': data[market.content.key] };
    assert.deepEqual(evaluate(market, rpcOnly, transport).entries[0].reasonCodes, ['CHINA_ROW_MISSING']);
    const stale = { [market.content.key]: { available: true, fetchedAt: NOW - 8 * 86_400_000 } };
    assert.deepEqual(evaluate(market, stale, transport).entries[0].reasonCodes, ['CONTENT_STALE']);

    const healthy = evaluate(market, data, transport);
    assert.equal(healthy.entries[0].status, 'healthy');

    const staleTransport = evaluate(market, data, {
      'seed-meta:market:stocks': { fetchedAt: NOW - 1_441 * 60_000, status: 'ok' },
    });
    assert.equal(staleTransport.entries[0].status, 'degraded');
    assert.ok(staleTransport.entries[0].reasonCodes.includes(CHINA_COVERAGE_REASON_CODES.TRANSPORT_STALE));

    const missingTransport = evaluate(market, data);
    assert.equal(missingTransport.entries[0].status, 'degraded');
    assert.ok(missingTransport.entries[0].reasonCodes.includes(CHINA_COVERAGE_REASON_CODES.TRANSPORT_MISSING));
  });

  it('reports a fresh but degraded disclosure snapshot as partial coverage', () => {
    const disclosures = CHINA_COVERAGE_ENTRIES.find(
      (entry) => entry.id === 'market.china-corporate-disclosures',
    );
    const result = evaluate(
      disclosures,
      {
        'market:china:corporate-disclosures:v1': {
          status: 'degraded',
          coverageThrough: null,
          events: [],
          sources: [
            { id: 'sse', transportStatus: 'fresh', contentStatus: 'partial' },
            { id: 'szse', transportStatus: 'error', contentStatus: 'unavailable' },
          ],
        },
      },
      {
        'seed-meta:market:china-corporate-disclosures': {
          fetchedAt: NOW,
          status: 'ok',
        },
      },
    );

    assert.equal(result.entries[0].status, 'degraded');
    assert.equal(result.entries[0].content.status, 'partial');
    assert.deepEqual(
      result.entries[0].reasonCodes,
      [CHINA_COVERAGE_REASON_CODES.CHINA_COVERAGE_PARTIAL],
    );
  });

  it('keeps disclosure coverage degraded during a successful transport recovery run', () => {
    const disclosures = CHINA_COVERAGE_ENTRIES.find(
      (entry) => entry.id === 'market.china-corporate-disclosures',
    );
    const result = evaluate(
      disclosures,
      {
        'market:china:corporate-disclosures:v1': {
          status: 'degraded',
          coverageThrough: null,
          events: [],
          sources: [
            {
              id: 'sse',
              transportStatus: 'fresh',
              contentStatus: 'current',
              transportReliability: { status: 'stable' },
            },
            {
              id: 'szse',
              transportStatus: 'fresh',
              contentStatus: 'current',
              transportReliability: {
                status: 'recovering',
                consecutiveSuccesses: 1,
                consecutiveFailures: 0,
              },
            },
          ],
        },
      },
      {
        'seed-meta:market:china-corporate-disclosures': {
          fetchedAt: NOW,
          status: 'ok',
        },
      },
    );

    assert.equal(result.entries[0].status, 'degraded');
    assert.equal(result.entries[0].content.status, 'partial');
    assert.deepEqual(
      result.entries[0].reasonCodes,
      [CHINA_COVERAGE_REASON_CODES.CHINA_COVERAGE_PARTIAL],
    );
  });

  it('keeps a healthy zero-event disclosure window healthy when fetched filings are outside the owned taxonomy', () => {
    const disclosures = CHINA_COVERAGE_ENTRIES.find(
      (entry) => entry.id === 'market.china-corporate-disclosures',
    );
    const result = evaluate(
      disclosures,
      {
        'market:china:corporate-disclosures:v1': {
          status: 'healthy',
          coverageThrough: '2026-07-13',
          events: [],
          unclassifiedRevisions: [
            {
              titleOriginal: '董事会秘书工作细则',
              revisionState: 'corrected',
              publicationTime: { value: '2026-07-13' },
            },
            {
              titleOriginal: '修订公司制度',
              revisionState: 'corrected',
              publicationTime: { value: '2026-07-13' },
            },
          ],
          sources: [
            { id: 'sse', transportStatus: 'fresh', contentStatus: 'current' },
            { id: 'szse', transportStatus: 'fresh', contentStatus: 'current' },
            { id: 'hkex', launchStatus: 'blocked' },
          ],
        },
      },
      {
        'seed-meta:market:china-corporate-disclosures': {
          fetchedAt: NOW,
          recordCount: 0,
          status: 'ok',
        },
      },
    );

    assert.equal(result.status, 'healthy');
    assert.equal(result.counts.healthy, 1);
    assert.equal(result.entries[0].status, 'healthy');
    assert.equal(result.entries[0].content.status, 'fresh');
    assert.deepEqual(result.entries[0].reasonCodes, []);
  });

  it('uses the source-specific China news projection rather than global top stories', () => {
    const news = CHINA_COVERAGE_ENTRIES.find((entry) => entry.id === 'news.china');
    const data = {
      'news:insights:v1:CN': {
        countryCode: 'CN',
        sources: ['Xinhua', 'MIIT (China)', 'MOFCOM (China)'].map((source) => ({
          source,
          status: 'available',
          observedAt: new Date(NOW).toISOString(),
        })),
      },
    };
    const healthy = evaluate(news, data, { 'seed-meta:news:insights': { fetchedAt: NOW, status: 'ok' } });
    assert.equal(healthy.entries[0].status, 'healthy');

    const sourceOutage = evaluate(news, {
      'news:insights:v1:CN': {
        countryCode: 'CN',
        sources: data['news:insights:v1:CN'].sources.map((row) => (
          row.source === 'MIIT (China)' ? { source: row.source, status: 'unavailable', reason: 'timeout' } : row
        )),
      },
    }, { 'seed-meta:news:insights': { fetchedAt: NOW, status: 'ok' } });
    assert.equal(sourceOutage.entries[0].status, 'degraded');
    assert.deepEqual(sourceOutage.entries[0].content, {
      status: 'partial', ageMin: null, maxAgeMin: 10_080, required: 3, present: 2, missingValues: ['MIIT (China)'],
    });
    assert.ok(sourceOutage.entries[0].reasonCodes.includes(CHINA_COVERAGE_REASON_CODES.CHINA_COVERAGE_PARTIAL));
    const projected = healthTesting.projectChinaCoverageStatus(sourceOutage, false, NOW);
    assert.deepEqual(projected.problems, [{
      id: 'news.china',
      status: 'degraded',
      reasonCodes: [CHINA_COVERAGE_REASON_CODES.CHINA_COVERAGE_PARTIAL],
      missingValues: ['MIIT (China)'],
    }]);

    const missingPayload = evaluate(news, {}, { 'seed-meta:news:insights': { fetchedAt: NOW, status: 'ok' } });
    assert.deepEqual(missingPayload.entries[0].content, {
      status: 'missing', ageMin: null, maxAgeMin: 10_080, required: 3, present: 0,
      missingValues: ['MIIT (China)', 'MOFCOM (China)', 'Xinhua'],
    });
    const missingArray = evaluate(news, { 'news:insights:v1:CN': { countryCode: 'CN' } }, { 'seed-meta:news:insights': { fetchedAt: NOW, status: 'ok' } });
    assert.deepEqual(missingArray.entries[0].content, {
      status: 'missing', ageMin: null, maxAgeMin: 10_080, required: 3, present: 0,
      missingValues: ['MIIT (China)', 'MOFCOM (China)', 'Xinhua'],
    });
  });

  it('fails read-only audits cleanly on missing credentials and partial pipelines', async () => {
    const priorUrl = process.env.UPSTASH_REDIS_REST_URL;
    const priorToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    const priorFetch = globalThis.fetch;
    try {
      delete process.env.UPSTASH_REDIS_REST_URL;
      delete process.env.UPSTASH_REDIS_REST_TOKEN;
      await assert.rejects(readChinaCoverageInputs([singleEntry()]), /Redis not configured/);

      process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example.test';
      process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
      let requestInit;
      globalThis.fetch = async (_url, init) => {
        requestInit = init;
        // Three commands now: the entry's data key, its meta key, and the
        // previous summary that readChinaCoverageInputs reads to carry the
        // degraded streak. A short response would trip the length check first
        // and never reach the error-count branch this asserts.
        return new Response(JSON.stringify([
          { result: null },
          { error: 'ERR injected' },
          { result: null },
        ]), { status: 200 });
      };
      await assert.rejects(readChinaCoverageInputs([singleEntry()]), /1 command error/);
      assert.equal(new Headers(requestInit.headers).get('User-Agent'), 'worldmonitor-ops/1.0 (+https://worldmonitor.app)');

      globalThis.fetch = async () => new Response(JSON.stringify([
        { result: '{not-json' },
        { result: null },
        { result: null },
      ]), { status: 200 });
      await assert.rejects(readChinaCoverageInputs([singleEntry()]), /malformed JSON/);
    } finally {
      globalThis.fetch = priorFetch;
      if (priorUrl == null) delete process.env.UPSTASH_REDIS_REST_URL;
      else process.env.UPSTASH_REDIS_REST_URL = priorUrl;
      if (priorToken == null) delete process.env.UPSTASH_REDIS_REST_TOKEN;
      else process.env.UPSTASH_REDIS_REST_TOKEN = priorToken;
    }
  });

  it('ignores malformed previous summary history so the next run can repair it', async () => {
    const priorUrl = process.env.UPSTASH_REDIS_REST_URL;
    const priorToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    const priorFetch = globalThis.fetch;
    const dataValue = { rows: [{ countryCode: 'CN', value: 42 }] };
    const metaValue = { fetchedAt: NOW, status: 'ok' };
    try {
      process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example.test';
      process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
      globalThis.fetch = async () => new Response(JSON.stringify([
        { result: JSON.stringify(dataValue) },
        { result: JSON.stringify(metaValue) },
        { result: '{not-json' },
      ]), { status: 200 });

      const inputs = await readChinaCoverageInputs([singleEntry()]);

      assert.deepEqual(inputs, {
        data: { 'data:test': dataValue },
        meta: { 'seed-meta:test': metaValue },
        previous: null,
      });
    } finally {
      globalThis.fetch = priorFetch;
      if (priorUrl == null) delete process.env.UPSTASH_REDIS_REST_URL;
      else process.env.UPSTASH_REDIS_REST_URL = priorUrl;
      if (priorToken == null) delete process.env.UPSTASH_REDIS_REST_TOKEN;
      else process.env.UPSTASH_REDIS_REST_TOKEN = priorToken;
    }
  });
});

describe('China coverage last-good validity', () => {
  // The evaluator samples 16 sources once an hour. A source degraded at the
  // sampling instant and healthy moments later pinned CHINA_DEGRADED for the
  // whole cycle: on 2026-08-25 it sampled market.china-stock-connect at
  // 17:03:23 and that snapshot published `status: healthy` at 17:05:26 — a
  // two-minute miss that cost ~50 minutes, with 13 of the surrounding 16
  // monitor runs clean. The streak gives retained data a three-hour validity
  // window before the consumer reports a warning.
  const degradedInputs = () => [
    singleEntry(),
    { 'data:test': { rows: [{ countryCode: 'US', observedAt: '2026-07-13T11:30:00Z' }] } },
    { 'seed-meta:test': { fetchedAt: NOW - 10 * 60_000, status: 'ok' } },
  ];

  it('starts at 1 on the first degraded evaluation', () => {
    const [entry, data, meta] = degradedInputs();
    const result = evaluateChinaCoverage({ entries: [entry], data, meta, now: NOW });
    assert.equal(result.status, 'degraded');
    assert.equal(result.degradedStreak, 1);
    assert.equal(result.lastHealthyAt, null);
  });

  it('anchors a degraded episode to the last proven healthy evaluation', () => {
    const entry = singleEntry();
    const healthyAt = NOW - 15 * 60_000;
    const healthy = evaluateChinaCoverage({
      entries: [entry],
      data: { 'data:test': { rows: [{ countryCode: 'CN', observedAt: new Date(healthyAt).toISOString(), value: 42 }] } },
      meta: { 'seed-meta:test': { fetchedAt: healthyAt, status: 'ok' } },
      now: healthyAt,
    });
    const [degraded, data, meta] = degradedInputs();
    const first = evaluateChinaCoverage({ entries: [degraded], data, meta, now: NOW, previous: healthy });
    const retry = evaluateChinaCoverage({ entries: [degraded], data, meta, now: NOW + 60_000, previous: first });

    assert.equal(first.lastHealthyAt, healthyAt);
    assert.equal(retry.lastHealthyAt, healthyAt);
  });

  it('does not infer last-good coverage from a contradictory legacy summary', () => {
    const [entry, data, meta] = degradedInputs();
    const result = evaluateChinaCoverage({
      entries: [entry],
      data,
      meta,
      now: NOW,
      previous: {
        schemaVersion: 1,
        countryCode: 'CN',
        status: 'healthy',
        evaluatedAt: new Date(NOW - 15 * 60_000).toISOString(),
        counts: { launched: 1, healthy: 1, degraded: 0, unavailable: 0 },
        entries: [{ launchStatus: 'launched', status: 'degraded' }],
      },
    });

    assert.equal(result.lastHealthyAt, null);
  });

  it('does not protect a newly launched source with an older manifest success', () => {
    const healthyAt = NOW - 15 * 60_000;
    const oldEntry = degradedEntry('existing-source');
    const oldHealthy = evaluateChinaCoverage({
      entries: [oldEntry],
      data: {
        'data:existing-source': {
          rows: [{ countryCode: 'CN', observedAt: new Date(healthyAt).toISOString(), value: 42 }],
        },
      },
      meta: { 'seed-meta:existing-source': { fetchedAt: healthyAt, status: 'ok' } },
      now: healthyAt,
    });
    const newlyLaunched = degradedEntry('new-source');
    const result = evaluateChinaCoverage({
      entries: [oldEntry, newlyLaunched],
      data: {
        'data:existing-source': {
          rows: [{ countryCode: 'CN', observedAt: new Date(healthyAt).toISOString(), value: 42 }],
        },
      },
      meta: { 'seed-meta:existing-source': { fetchedAt: healthyAt, status: 'ok' } },
      now: NOW,
      previous: oldHealthy,
    });

    assert.equal(result.status, 'degraded');
    assert.equal(result.lastHealthyAt, null);
  });

  it('does not carry last-good coverage from counts rejected by the API contract', () => {
    const entry = singleEntry();
    const healthyAt = NOW - 15 * 60_000;
    const healthy = evaluateChinaCoverage({
      entries: [entry],
      data: {
        'data:test': {
          rows: [{ countryCode: 'CN', observedAt: new Date(healthyAt).toISOString(), value: 42 }],
        },
      },
      meta: { 'seed-meta:test': { fetchedAt: healthyAt, status: 'ok' } },
      now: healthyAt,
    });
    healthy.counts.total = 2;
    const [degraded, data, meta] = degradedInputs();
    const result = evaluateChinaCoverage({ entries: [degraded], data, meta, now: NOW, previous: healthy });

    assert.equal(result.lastHealthyAt, null);
  });

  it('does not carry last-good coverage from a summary above the API entry limit', () => {
    const launched = singleEntry();
    const planned = Array.from({ length: 100 }, (_, index) => singleEntry({
      id: `planned-${index}`,
      launchStatus: 'planned',
    }));
    const healthyAt = NOW - 15 * 60_000;
    const healthy = evaluateChinaCoverage({
      entries: [launched, ...planned],
      data: {
        'data:test': {
          rows: [{ countryCode: 'CN', observedAt: new Date(healthyAt).toISOString(), value: 42 }],
        },
      },
      meta: { 'seed-meta:test': { fetchedAt: healthyAt, status: 'ok' } },
      now: healthyAt,
    });
    const [degraded, data, meta] = degradedInputs();
    const result = evaluateChinaCoverage({
      entries: [degraded, ...planned], data, meta, now: NOW, previous: healthy,
    });

    assert.equal(result.lastHealthyAt, null);
  });

  it('does not carry last-good coverage through a malformed episode clock', () => {
    const [entry, data, meta] = degradedInputs();
    const result = evaluateChinaCoverage({
      entries: [entry],
      data,
      meta,
      now: NOW,
      previous: {
        status: 'degraded',
        evaluatedAt: new Date(NOW - 15 * 60_000).toISOString(),
        lastHealthyAt: NOW - 45 * 60_000,
      },
    });

    assert.equal(result.lastHealthyAt, null);
  });

  it('does not carry an ordered episode clock from a structurally invalid summary', () => {
    const [entry, data, meta] = degradedInputs();
    const priorEvaluatedAt = NOW - 15 * 60_000;
    const result = evaluateChinaCoverage({
      entries: [entry],
      data,
      meta,
      now: NOW,
      previous: {
        status: 'garbage',
        evaluatedAt: new Date(priorEvaluatedAt).toISOString(),
        lastHealthyAt: NOW - 45 * 60_000,
      },
    });

    assert.equal(result.lastHealthyAt, null);
  });

  it('increments while the degradation persists', () => {
    const [entry, data, meta] = degradedInputs();
    const first = evaluateChinaCoverage({ entries: [entry], data, meta, now: NOW });
    const second = evaluateChinaCoverage({
      entries: [entry], data, meta, now: NOW, previous: first,
    });
    assert.equal(second.degradedStreak, 2);
    const third = evaluateChinaCoverage({
      entries: [entry], data, meta, now: NOW, previous: second,
    });
    assert.equal(third.degradedStreak, 3, 'the previous summary can be fed back verbatim');
  });

  it('resets to 0 as soon as an evaluation lands healthy', () => {
    const entry = singleEntry();
    const healthy = evaluateChinaCoverage({
      entries: [entry],
      // hasSubstantiveValue: a row carrying only its match field and timestamp
      // scores empty, so a healthy fixture needs a real value on it.
      data: { 'data:test': { rows: [{ countryCode: 'CN', observedAt: new Date(NOW - 60_000).toISOString(), value: 42 }] } },
      meta: { 'seed-meta:test': { fetchedAt: NOW - 10 * 60_000, status: 'ok' } },
      now: NOW,
      previous: { degradedStreak: 7 },
    });
    assert.equal(healthy.status, 'healthy');
    assert.equal(healthy.degradedStreak, 0, 'a recovery must not stay one observation away from alarming');
    assert.equal(healthy.lastHealthyAt, NOW);
  });

  it('treats a missing or malformed previous streak as no history', () => {
    const [entry, data, meta] = degradedInputs();
    for (const previous of [null, undefined, {}, { degradedStreak: -3 }, { degradedStreak: 'two' }]) {
      const result = evaluateChinaCoverage({ entries: [entry], data, meta, now: NOW, previous });
      assert.equal(result.degradedStreak, 1, `previous=${JSON.stringify(previous)} must restart the streak`);
    }
  });

  it('does not combine different problem identities into one confirmation', () => {
    const corporate = evaluateDegraded('corporate');
    const news = evaluateDegraded('news', corporate);

    assert.equal(corporate.degradedStreak, 1);
    assert.equal(news.degradedStreak, 1);
    assert.notEqual(news.degradedProblemKey, corporate.degradedProblemKey);
  });

  it('confirms the same normalized problem identity twice', () => {
    const first = evaluateDegraded('corporate');
    const second = evaluateDegraded('corporate', first);

    assert.equal(second.degradedStreak, 2);
    assert.equal(second.degradedProblemKey, first.degradedProblemKey);
  });

  it('normalizes problem ordering before storing the identity', () => {
    const first = normalizeChinaProblemIdentity([
      { id: 'news', launchStatus: 'launched', status: 'degraded', reasonCodes: ['B', 'A'] },
      { id: 'corporate', launchStatus: 'launched', status: 'degraded', reasonCodes: ['C'] },
    ]);
    const second = normalizeChinaProblemIdentity([
      { id: 'corporate', launchStatus: 'launched', status: 'degraded', reasonCodes: ['C'] },
      { id: 'news', launchStatus: 'launched', status: 'degraded', reasonCodes: ['A', 'B', 'A'] },
    ]);

    assert.equal(second, first);
  });

  it('clears the problem identity on a healthy run', () => {
    const first = evaluateDegraded('corporate');
    const healthy = evaluateChinaCoverage({
      entries: [degradedEntry('corporate')],
      data: { 'data:corporate': { rows: [{ countryCode: 'CN', observedAt: new Date(NOW - 60_000).toISOString(), value: 42 }] } },
      meta: { 'seed-meta:corporate': { fetchedAt: NOW - 10 * 60_000, status: 'ok' } },
      now: NOW,
      previous: first,
    });

    assert.equal(healthy.status, 'healthy');
    assert.equal(healthy.degradedStreak, 0);
    assert.equal(healthy.degradedProblemKey, null);
    assert.equal(healthy.lastHealthyAt, NOW);
  });
});

describe('China coverage evaluator', () => {
  it('separates fresh transport from missing China content', () => {
    const result = evaluate(
      singleEntry(),
      { 'data:test': { rows: [{ countryCode: 'US', observedAt: '2026-07-13T11:30:00Z' }] } },
      { 'seed-meta:test': { fetchedAt: NOW - 10 * 60_000, status: 'ok' } },
    );

    assert.equal(result.entries[0].transport.status, 'fresh');
    assert.equal(result.entries[0].content.status, 'missing');
    assert.equal(result.entries[0].status, 'degraded');
    assert.deepEqual(result.entries[0].reasonCodes, [CHINA_COVERAGE_REASON_CODES.CHINA_ROW_MISSING]);
    assert.equal(result.status, 'degraded');
  });

  it('classifies missing and empty fixtures without exposing raw payloads', () => {
    const missing = evaluate(singleEntry());
    assert.equal(missing.entries[0].status, 'unavailable');
    assert.deepEqual(missing.entries[0].reasonCodes, [
      CHINA_COVERAGE_REASON_CODES.TRANSPORT_MISSING,
      CHINA_COVERAGE_REASON_CODES.CHINA_ROW_MISSING,
    ]);

    const empty = evaluate(
      singleEntry(),
      { 'data:test': { rows: [{ countryCode: 'CN', observedAt: '2026-07-13T11:30:00Z', value: null }] } },
      { 'seed-meta:test': { fetchedAt: NOW - 10 * 60_000, status: 'ok' } },
    );
    assert.equal(empty.entries[0].content.status, 'empty');
    assert.ok(empty.entries[0].reasonCodes.includes(CHINA_COVERAGE_REASON_CODES.CHINA_ROW_EMPTY));
    assert.doesNotMatch(JSON.stringify(empty), /"rows"|"value"/);
  });

  it('does not let a fresh fetch hide stale source content', () => {
    const result = evaluate(
      singleEntry(),
      { 'data:test': { rows: [{ countryCode: 'CN', observedAt: '2026-07-12T00:00:00Z', value: 7 }] } },
      { 'seed-meta:test': { fetchedAt: NOW - 5 * 60_000, status: 'ok' } },
    );

    assert.equal(result.entries[0].transport.status, 'fresh');
    assert.equal(result.entries[0].content.status, 'stale');
    assert.ok(result.entries[0].reasonCodes.includes(CHINA_COVERAGE_REASON_CODES.CONTENT_STALE));
  });

  it('uses the IMF WEO forecast-year freshness convention for China macro', () => {
    const imfEntry = CHINA_COVERAGE_ENTRIES.find((entry) => entry.id === 'economic.imf-macro');
    const result = evaluate(
      imfEntry,
      { 'economic:imf:macro:v2': { countries: { CN: { latestYear: 2026, inflationPct: 1.2 } } } },
      { 'seed-meta:economic:imf-macro': { fetchedAt: NOW - 5 * 60_000, status: 'ok' } },
    );

    assert.equal(result.entries[0].transport.status, 'fresh');
    assert.equal(result.entries[0].content.status, 'fresh');
    assert.equal(result.entries[0].status, 'healthy');
  });

  it('treats future-dated transport and content timestamps as stale', () => {
    const result = evaluate(
      singleEntry(),
      { 'data:test': { rows: [{ countryCode: 'CN', observedAt: NOW + 5 * 60_000, value: 7 }] } },
      { 'seed-meta:test': { fetchedAt: NOW + 5 * 60_000, status: 'ok' } },
    );

    assert.equal(result.entries[0].transport.status, 'stale');
    assert.equal(result.entries[0].transport.ageMin, -5);
    assert.equal(result.entries[0].content.status, 'stale');
    assert.equal(result.entries[0].content.ageMin, -5);
    assert.ok(result.entries[0].reasonCodes.includes(CHINA_COVERAGE_REASON_CODES.TRANSPORT_STALE));
    assert.ok(result.entries[0].reasonCodes.includes(CHINA_COVERAGE_REASON_CODES.CONTENT_STALE));
  });

  it('treats intermediate timestamp-path containers as substantive content', () => {
    const entry = singleEntry({
      content: {
        key: 'data:test',
        maxAgeMin: 400 * 1_440,
        probe: { kind: 'object', timestampPaths: [['sources', '*']] },
      },
    });
    const result = evaluate(
      entry,
      { 'data:test': { sources: { jodi: '2026-06', eia: '2026-05' } } },
      { 'seed-meta:test': { fetchedAt: NOW - 5 * 60_000, status: 'ok' } },
    );

    assert.equal(result.entries[0].content.status, 'fresh');
    assert.equal(result.entries[0].status, 'healthy');
  });

  it('reports partial required coverage with the missing member count', () => {
    const entry = singleEntry({
      content: {
        key: 'data:test',
        maxAgeMin: 180,
        probe: {
          kind: 'array-coverage',
          path: ['rows'],
          field: 'iata',
          values: ['PEK', 'PVG', 'CAN'],
          timestampPaths: [['updatedAt']],
        },
      },
    });
    const result = evaluate(
      entry,
      { 'data:test': { rows: [
        { iata: 'PEK', updatedAt: NOW - 5 * 60_000, value: 1 },
        { iata: 'PVG', updatedAt: NOW - 5 * 60_000, value: 1 },
      ] } },
      { 'seed-meta:test': { fetchedAt: NOW - 5 * 60_000, status: 'ok' } },
    );

    assert.equal(result.entries[0].content.status, 'partial');
    assert.equal(result.entries[0].content.required, 3);
    assert.equal(result.entries[0].content.present, 2);
    assert.ok(result.entries[0].reasonCodes.includes(CHINA_COVERAGE_REASON_CODES.CHINA_COVERAGE_PARTIAL));
  });

  it('keeps planned entries explicit without degrading launched coverage', () => {
    const planned = singleEntry({ id: 'macro.china-snapshot', launchStatus: 'planned' });
    const result = evaluate(planned);
    assert.equal(result.status, 'healthy');
    assert.equal(result.entries[0].status, 'planned');
    assert.deepEqual(result.entries[0].reasonCodes, [CHINA_COVERAGE_REASON_CODES.NOT_LAUNCHED]);
  });

  it('reports a stable reason when a China contract is blocked', () => {
    const blocked = CHINA_COVERAGE_ENTRIES.find((entry) => entry.id === 'energy.jodi-oil');
    const result = evaluate(blocked);

    assert.equal(result.entries[0].status, 'blocked');
    assert.deepEqual(result.entries[0].reasonCodes, [
      CHINA_COVERAGE_REASON_CODES.NOT_LAUNCHED,
      CHINA_COVERAGE_REASON_CODES.CHINA_UPSTREAM_ROW_UNAVAILABLE,
    ]);
  });

  it('renders a bounded human-readable audit without raw upstream data', () => {
    const result = evaluate(
      singleEntry(),
      { 'data:test': { rows: [{ countryCode: 'CN', observedAt: '2026-07-13T11:30:00Z', value: 42 }] } },
      { 'seed-meta:test': { fetchedAt: NOW - 10 * 60_000, status: 'ok' } },
    );
    const output = formatChinaCoverageHuman(result);
    assert.match(output, /China coverage: HEALTHY/);
    assert.match(output, /test\.china-row/);
    assert.doesNotMatch(output, /42|"rows"/);
  });
});

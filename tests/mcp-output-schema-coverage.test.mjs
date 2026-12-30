import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';

import { validate } from './helpers/json-schema-mini.mjs';
import {
  buildProducerBackedMarketFixture,
  buildProducerBackedPhysicalComparisonFixture,
} from './helpers/mcp-producer-fixtures.mjs';
import {
  extractPhysicalPremiumRegimeTransition,
  extractRegulatoryAction,
} from '../scripts/seed-cross-source-signals.mjs';
import { PHYSICAL_DIVERGENCE_CONTRACT } from '../shared/physical-divergence-contract.js';
import { jsonResponse } from '../api/_json-response.js';
import { documentedOutputSchema } from './helpers/mcp-output-schema.mjs';
import { THREAT_CATEGORIES } from '../shared/jev-classify.js';
import { mergeFuelCountry } from '../scripts/seed-fuel-prices.mjs';

const VALID_KEY = 'wm_test_key_output_schema';
const originalEnv = { ...process.env };

async function freshMod() {
  return import(`../api/mcp.ts?t=${Date.now()}-${Math.random()}`);
}

function collectInvalidToolSchemas(tools, fields = ['inputSchema', 'outputSchema']) {
  const ajv = new Ajv2020({
    allErrors: true,
    allowUnionTypes: true,
    strict: true,
    strictRequired: false,
    validateFormats: false,
  });
  const failures = [];

  for (const tool of tools) {
    for (const field of fields) {
      const schema = tool[field];
      if (!schema || typeof schema !== 'object') {
        failures.push(`${tool.name}.${field}: missing or non-object schema`);
      } else {
        try {
          ajv.compile(schema);
        } catch (error) {
          failures.push(`${tool.name}.${field}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  }

  return failures;
}

describe('api/mcp.ts — per-tool outputSchema coverage (v1.7.0)', () => {
  let mod;

  beforeEach(async () => {
    process.env.WORLDMONITOR_VALID_KEYS = VALID_KEY;
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    mod = await freshMod();
  });

  afterEach(() => {
    Object.keys(process.env).forEach(k => {
      if (!(k in originalEnv)) delete process.env[k];
    });
    Object.assign(process.env, originalEnv);
  });

  it('accepts old coverage headlines and full classification while constraining the new nested field', () => {
    const tool = mod.__testing__.TOOL_REGISTRY.find(item => item.name === 'get_country_coverage');
    const check = new Ajv2020({ strict: false }).compile(tool.outputSchema);
    const headline = { title: 'Controlled article', source: 'Publisher', url: 'https://example.org/a', publishedAt: '2026-10-17T00:00:00Z', publishedAtMs: 1792195200000 };
    const response = { countryCode: 'NO', countryName: 'Norway', windowHours: 168, generatedAt: '2026-10-17T00:00:00Z', headlines: [headline], events: [], sources: [], degraded: false, containment: 'bbox' };
    assert.equal(check(response), true, JSON.stringify(check.errors));
    const categories = ['conflict', 'protest', 'disaster', 'diplomatic', 'economic', 'terrorism', 'cyber', 'health', 'environmental', 'military', 'crime', 'infrastructure', 'tech', 'general'];
    assert.deepEqual(categories, THREAT_CATEGORIES);
    const levels = ['THREAT_LEVEL_UNSPECIFIED', 'THREAT_LEVEL_LOW', 'THREAT_LEVEL_MEDIUM', 'THREAT_LEVEL_HIGH', 'THREAT_LEVEL_CRITICAL'];
    const threat = { level: 'THREAT_LEVEL_HIGH', category: 'conflict', confidence: 0.8, source: 'keyword' };
    const withThreat = value => ({ ...response, headlines: [{ ...headline, threat: value }] });
    for (const category of categories) for (const level of levels) {
      assert.equal(check(withThreat({ ...threat, category, level })), true, JSON.stringify(check.errors));
    }
    for (const value of [null, {}, { ...threat, level: 'FUTURE' }, { ...threat, category: 'invented' }, { ...threat, confidence: -0.1 }, { ...threat, confidence: 1.1 }, { ...threat, source: 'invented' }]) {
      assert.equal(check(withThreat(value)), false, JSON.stringify(value));
    }
  });

  // --------------------------------------------------------------------
  // Test 1 — every tool declares a non-empty outputSchema
  // --------------------------------------------------------------------
  // For cache tools (those with no `_execute`), the envelope helper
  // `cacheEnvelope(dataProperties)` always produces a top-level
  // `properties: { cached_at, stale, data }` — so a "≥1 top-level key"
  // check would pass even for `cacheEnvelope({})` with an empty data map.
  // Drill into `properties.data.properties` for envelope-style tools to
  // catch that foot-gun and ensure the load-bearing per-tool data shape is
  // actually described.
  it('every tool in TOOL_REGISTRY declares a non-empty outputSchema with at least one properties key (and, for cache tools, at least one data.properties key)', () => {
    const registry = mod.__testing__.TOOL_REGISTRY ?? [];
    assert.ok(registry.length > 0, 'TOOL_REGISTRY extraction must not be empty');
    assert.equal(
      new Set(registry.map((tool) => tool.name)).size,
      registry.length,
      'TOOL_REGISTRY tool identities must be unique',
    );
    const failures = [];
    for (const tool of registry) {
      const schema = tool.outputSchema;
      if (!schema || typeof schema !== 'object') {
        failures.push(`${tool.name}: outputSchema missing or non-object`);
        continue;
      }
      const props = schema.properties;
      if (!props || typeof props !== 'object' || Object.keys(props).length === 0) {
        failures.push(`${tool.name}: outputSchema.properties is empty`);
        continue;
      }
      // Cache tool ⇔ no `_execute`. For these, the top-level shape is the
      // uniform envelope; the per-tool description lives in data.properties.
      const isCacheTool = tool._execute === undefined;
      if (isCacheTool) {
        const dataProps = props.data?.properties;
        if (!dataProps || typeof dataProps !== 'object' || Object.keys(dataProps).length === 0) {
          failures.push(`${tool.name}: cache tool outputSchema.properties.data.properties is empty (cacheEnvelope was called with an empty data map)`);
        }
      }
    }
    assert.deepEqual(failures, [], `tools missing outputSchema:\n  ${failures.join('\n  ')}`);
  });

  it('get_food_stocks publishes the FAOSTAT domestic-supply contract on MCP and REST', () => {
    const tool = mod.__testing__.TOOL_REGISTRY.find((entry) => entry.name === 'get_food_stocks');
    assert.ok(tool, 'get_food_stocks tool not found in registry');
    const mcpRecord = tool.outputSchema.properties.records.items.properties;
    assert.match(mcpRecord.totalUseTmt.description, /FAOSTAT.*domestic-supply/is);
    assert.match(mcpRecord.consumptionTmt.description, /FAOSTAT.*domestic-supply/is);
    assert.match(mcpRecord.source.description, /FAOSTAT\s+Food\s+Balances.*production.*domestic-supply/is);

    const specPath = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      'docs',
      'api',
      'ResilienceService.openapi.json',
    );
    const openApi = JSON.parse(readFileSync(specPath, 'utf8'));
    const restRecord = openApi.components.schemas.FoodStockRecord.properties;
    assert.match(restRecord.totalUseTmt.description, /FAOSTAT.*domestic-supply/is);
    assert.match(restRecord.consumptionTmt.description, /FAOSTAT.*domestic-supply/is);
    assert.match(restRecord.source.description, /FAOSTAT\s+Food\s+Balances.*production.*domestic-supply/is);
  });

  // #11877: fuel prices are per litre; both schemas must say so and match the seeded fields.
  it('get_economic_data fuel-prices declares the seeded per-litre fields on MCP and REST', () => {
    const tool = mod.__testing__.TOOL_REGISTRY.find((entry) => entry.name === 'get_economic_data');
    const country = tool.outputSchema.properties.data.properties['fuel-prices'].properties.countries.items.properties;
    const seeded = new Map();
    mergeFuelCountry(seeded, {
      code: 'GB', name: 'United Kingdom', currency: 'GBP', flag: '',
      gasoline: { localPrice: 1.35, grade: 'E10', source: 'gov.uk/desnz', observedAt: '2026-11-30' }, diesel: null,
    }, { GBP: 1.27 });
    const row = seeded.get('GB');
    for (const key of ['code', 'name', 'currency', 'gasoline', 'diesel']) assert.ok(country[key], `MCP schema missing ${key}`);
    for (const key of Object.keys(row.gasoline)) {
      if (key !== 'source') assert.ok(country.gasoline.properties[key], `MCP schema missing gasoline.${key}`);
    }
    assert.match(country.gasoline.properties.usdPrice.description, /US dollars per litre/);
    assert.match(country.diesel.properties.localPrice.description, /per litre/);

    const specPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'api', 'EconomicService.openapi.json');
    const openApi = JSON.parse(readFileSync(specPath, 'utf8'));
    assert.match(openApi.components.schemas.FuelPrice.properties.usdPrice.description, /USD\/litre/);
  });

  // --------------------------------------------------------------------
  // Test 2 — every captured fixture validates against its tool's schema
  // --------------------------------------------------------------------
  // tests/fixtures/jmespath-samples/README.md maps each fixture file to a tool.
  // Drift between declared schema and the real response shape fails by tool.
  const FIXTURES = [
    { file: 'fat-get-market-data.response.json', tool: 'get_market_data' },
    { file: 'medium-get-conflict-events.response.json', tool: 'get_conflict_events' },
    { file: 'thin-get-chokepoint-status.response.json', tool: 'get_chokepoint_status' },
  ];
  for (const { file, tool: toolName } of FIXTURES) {
    it(`${toolName} declared outputSchema validates the captured fixture (${file})`, () => {
      const fixtureDir = path.dirname(fileURLToPath(import.meta.url));
      const fixturePath = path.join(fixtureDir, 'fixtures', 'jmespath-samples', file);
      const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
      const tool = mod.__testing__.TOOL_REGISTRY.find(t => t.name === toolName);
      assert.ok(tool, `tool ${toolName} not found in registry`);
      const errors = validate(tool.outputSchema, fixture);
      assert.deepEqual(errors, [], `fixture ${file} fails schema:\n  ${errors.join('\n  ')}`);
    });
  }

  it('get_market_data schema validates a deterministic producer-backed fixture', () => {
    const fixtureDir = path.dirname(fileURLToPath(import.meta.url));
    const captured = JSON.parse(readFileSync(
      path.join(fixtureDir, 'fixtures', 'jmespath-samples', 'fat-get-market-data.response.json'),
      'utf8',
    ));
    const tool = mod.__testing__.TOOL_REGISTRY.find(t => t.name === 'get_market_data');
    assert.ok(tool, 'tool get_market_data not found in registry');
    const errors = validate(tool.outputSchema, buildProducerBackedMarketFixture(captured));
    assert.deepEqual(errors, [], `producer-backed market fixture fails schema:\n  ${errors.join('\n  ')}`);
  });

  it('get_market_data schema validates every producer-backed divergence state', () => {
    const fixtureDir = path.dirname(fileURLToPath(import.meta.url));
    const captured = JSON.parse(readFileSync(
      path.join(fixtureDir, 'fixtures', 'jmespath-samples', 'fat-get-market-data.response.json'),
      'utf8',
    ));
    const tool = mod.__testing__.TOOL_REGISTRY.find(t => t.name === 'get_market_data');
    assert.ok(tool, 'tool get_market_data not found in registry');
    for (const state of ['ok', 'insufficient_history', 'stale_input', 'missing_input']) {
      const fixture = buildProducerBackedMarketFixture(captured);
      const comparison = buildProducerBackedPhysicalComparisonFixture(state);
      fixture.data['physical-premium'] = comparison.premium;
      fixture.data['physical-divergence'] = comparison.divergence;
      const errors = validate(tool.outputSchema, fixture);
      assert.deepEqual(errors, [], `${state} producer fixture fails schema:\n  ${errors.join('\n  ')}`);
    }
  });

  it('get_news_intelligence schema validates every newly documented transition type', () => {
    const now = Date.now();
    const physicalAsOf = new Date(now).toISOString().slice(0, 10);
    const paperAsOf = new Date(now).toISOString();
    const physical = extractPhysicalPremiumRegimeTransition({
      'market:physical-divergence:v1': {
        readings: ['gold', 'silver'].map((metal) => ({
          metal,
          state: 'ok',
          physicalAsOf,
          paperAsOf,
          provenance: { fxAsOf: paperAsOf },
        })),
        transitions: [{
          id: `physical-premium:gold:normal-elevated:${now}`,
          metal: 'gold',
          fromRegime: 'normal',
          toRegime: 'elevated',
          detectedAt: now,
          methodologyVersion: 'physical-divergence-v2',
        }],
      },
    });
    const regulatory = extractRegulatoryAction({
      'regulatory:actions:v1': {
        actions: [{
          id: 'regulatory-test',
          tier: 'high',
          agency: 'Test authority',
          title: 'Test action',
          publishedAt: paperAsOf,
        }],
      },
    });
    const tool = mod.__testing__.TOOL_REGISTRY.find(t => t.name === 'get_news_intelligence');
    assert.ok(tool, 'tool get_news_intelligence not found in registry');
    const fixture = {
      cached_at: paperAsOf,
      stale: false,
      data: {
        'cross-source-signals': {
          signals: [...physical, ...regulatory],
          evaluatedAt: now,
          compositeCount: 0,
        },
      },
    };
    const errors = validate(tool.outputSchema, fixture);
    assert.deepEqual(errors, [], `producer-backed news fixture fails schema:\n  ${errors.join('\n  ')}`);
  });

  it('interactive cache-tool schemas declare the authoritative fields consumed by their apps', () => {
    const dataProperties = (toolName) => {
      const tool = mod.__testing__.TOOL_REGISTRY.find(t => t.name === toolName);
      assert.ok(tool, `tool ${toolName} not found in registry`);
      return tool.outputSchema.properties.data.properties;
    };

    const newsData = dataProperties('get_news_intelligence');
    const newsTool = mod.__testing__.TOOL_REGISTRY.find(t => t.name === 'get_news_intelligence');
    const newsStory = newsData.insights.properties.topStories.items.properties;
    const crossSourceSignal = newsData['cross-source-signals'].properties.signals.items.properties;
    assert.match(newsTool.description, /physical-premium regime transitions/);
    assert.ok(crossSourceSignal.type.enum.includes(
      'CROSS_SOURCE_SIGNAL_TYPE_PHYSICAL_PREMIUM_REGIME_TRANSITION',
    ));
    assert.ok(crossSourceSignal.type.enum.includes('CROSS_SOURCE_SIGNAL_TYPE_REGULATORY_ACTION'));
    const divergenceSchema = dataProperties('get_market_data')['physical-divergence'].properties;
    assert.equal(divergenceSchema.readings.items.properties.historyKey.type, 'string');
    assert.deepEqual(
      divergenceSchema.readings.items.properties.reason.enum,
      PHYSICAL_DIVERGENCE_CONTRACT.readingReasonValues,
    );
    assert.deepEqual(
      divergenceSchema.composite.properties.reason.enum,
      PHYSICAL_DIVERGENCE_CONTRACT.compositeReasonValues,
    );
    assert.deepEqual(divergenceSchema.composite.properties.weights.items.properties.metal.enum, ['gold', 'silver']);
    assert.equal(
      divergenceSchema.composite.properties.weights.items.properties.methodologyVersion.type,
      'string',
    );
    for (const field of [
      'id', 'type', 'theater', 'summary', 'severity', 'severityScore', 'detectedAt',
      'contributingTypes', 'signalCount',
    ]) {
      assert.ok(crossSourceSignal[field], `cross-source signal schema must declare ${field}`);
    }
    assert.ok(newsStory.primaryTitle, 'news schema must declare primaryTitle');
    assert.ok(newsStory.primarySource, 'news schema must declare primarySource');
    assert.ok(newsStory.threatLevel, 'news schema must declare threatLevel');
    assert.deepEqual(newsStory.sourceProvenance.required, [
      'risk', 'type', 'riskDeclared', 'typeDeclared', 'riskReviewed', 'typeReviewed', 'knownBiases', 'summary',
      'homeCountry', 'audience', 'language', 'ownershipClass',
    ]);
    assert.deepEqual(newsStory.sourceProvenance.properties.audience.enum, ['domestic', 'international', 'diaspora', null]);
    assert.deepEqual(newsStory.sourceProvenance.properties.risk.enum, [
      'low', 'medium', 'high', 'unknown',
    ]);
    assert.deepEqual(newsStory.sourceProvenance.properties.type.enum, [
      'wire', 'gov', 'intel', 'mainstream', 'market', 'tech', 'other', 'unknown',
    ]);
    assert.ok(newsStory.sourceProvenance.properties.stateAffiliated);
    assert.deepEqual(newsStory.sourceProvenance.properties.knownBiases.items, { type: 'string' });
    assert.match(newsStory.sourceProvenance.properties.knownBiases.description, /not assessed, not neutral/);
    assert.equal(newsStory.sourceProvenance.properties.summary.type, 'string');
    assert.deepEqual(newsStory.countryCode.type, ['string', 'null']);
    assert.equal(newsStory.title, undefined, 'news schema must not advertise the drifted title field');
    assert.equal(newsStory.summary, undefined, 'news schema must not advertise the drifted summary field');

    // #4925 item 3: get_news_intelligence is a cache tool, so the raw
    // news:insights:v1 blob is served and _postFilter only narrows and caps.
    // Every field below is written by scripts/seed-insights.mjs and already
    // reaches the client; the schema simply did not admit to them, which left
    // an agent unable to weigh how well-corroborated a story is.
    for (const field of [
      'uniqueSourceCount', 'sources', 'memberTitles', 'lastUpdated', 'sourceTier',
      'entityCorroboration', 'corroborationSourceCount',
      'upstreamImportanceScore', 'effectiveImportanceScore', 'credibilityScore',
    ]) {
      assert.ok(newsStory[field], `news schema must declare ${field} (served by scripts/seed-insights.mjs)`);
    }
    assert.equal(
      newsStory.sources.items.type,
      'string',
      'topStories[].sources is a list of outlet names, not the citation records get_world_brief serves under the same key',
    );

    // The two brief tools emit corroboration too, and had no served-shape
    // enforcement at all before #4925. Assert the declarations here so a
    // schema-versus-emit divergence is caught even if the behavioural suites
    // (mcp-world-brief-corroboration, mcp-country-brief-grounding) are edited.
    const rpcTool = (toolName) => {
      const tool = mod.__testing__.TOOL_REGISTRY.find(t => t.name === toolName);
      assert.ok(tool, `tool ${toolName} not found in registry`);
      return tool;
    };

    const worldStory = rpcTool('get_world_brief').outputSchema.properties.topStories.items.properties;
    for (const field of [
      'title', 'sourceCount', 'uniqueSourceCount', 'corroborationSourceCount',
      'entityCorroboration', 'sourceTier', 'sources',
    ]) {
      assert.ok(worldStory[field], `get_world_brief topStories must declare ${field}`);
    }
    assert.equal(
      worldStory.memberTitles,
      undefined,
      'get_world_brief deliberately omits memberTitles on output-budget grounds; declaring it would promise bytes the projector does not send',
    );

    const grounding = rpcTool('get_country_brief').outputSchema.properties.groundingStories.items.properties;
    for (const field of ['title', 'source', 'corroborationCount', 'mentionCount', 'storyPhase']) {
      assert.ok(grounding[field], `get_country_brief groundingStories must declare ${field}`);
    }
    assert.deepEqual(grounding.storyPhase.enum, [
      'STORY_PHASE_UNSPECIFIED', 'STORY_PHASE_BREAKING', 'STORY_PHASE_DEVELOPING',
      'STORY_PHASE_SUSTAINED', 'STORY_PHASE_FADING',
    ]);

    const disasters = dataProperties('get_natural_disasters');
    const earthquake = disasters.earthquakes.properties.earthquakes.items.properties;
    assert.ok(earthquake.occurredAt, 'earthquake schema must declare occurredAt');
    assert.ok(earthquake.depthKm, 'earthquake schema must declare depthKm');
    assert.ok(earthquake.location.properties.latitude, 'earthquake latitude must be nested under location');
    assert.equal(earthquake.time, undefined, 'earthquake schema must not advertise the drifted time field');
    assert.equal(earthquake.latitude, undefined, 'earthquake schema must not advertise a flat latitude');

    const fire = disasters.fires.properties.fireDetections.items.properties;
    assert.ok(fire.location.properties.longitude, 'fire longitude must be nested under location');
    assert.ok(fire.region, 'fire schema must declare region');
    assert.deepEqual(fire.confidence.enum, [
      'FIRE_CONFIDENCE_HIGH',
      'FIRE_CONFIDENCE_NOMINAL',
      'FIRE_CONFIDENCE_LOW',
      'FIRE_CONFIDENCE_UNSPECIFIED',
    ]);
    assert.equal(fire.latitude, undefined, 'fire schema must not advertise a flat latitude');

    const markets = dataProperties('get_prediction_markets')['markets-bootstrap'].properties;
    for (const bucket of ['geopolitical', 'tech', 'finance']) {
      const market = markets[bucket].items.properties;
      assert.deepEqual(
        { type: market.yesPrice.type, minimum: market.yesPrice.minimum, maximum: market.yesPrice.maximum },
        { type: 'number', minimum: 0, maximum: 100 },
        `${bucket} must declare yesPrice on its authoritative 0-100 scale`,
      );
      assert.equal(market.probability, undefined, `${bucket} must not advertise the drifted probability field`);
    }

    // get_market_data advertised `changePercent` on all five quote
    // lists and `flow` on ETF rows; the seeders write `change` (a percent --
    // scripts/shared/market-quote-provider.mjs maps Finnhub `dp`) and
    // `estFlow` (scripts/seed-etf-flows.mjs). Every agent projecting per the
    // schema's own hint got null for every row.
    const marketData = dataProperties('get_market_data');
    const quoteLists = [
      ['stocks-bootstrap', 'quotes'],
      ['commodities-bootstrap', 'quotes'],
      ['crypto', 'quotes'],
      ['gulf-quotes', 'quotes'],
      ['sectors', 'sectors'],
    ];
    for (const [section, list] of quoteLists) {
      const row = marketData[section].properties[list].items.properties;
      assert.ok(row.change, `${section}.${list}[] must declare the served \`change\` key`);
      assert.equal(
        row.changePercent, undefined,
        `${section}.${list}[] must not advertise the drifted changePercent field`,
      );
    }
    const etfRow = marketData['etf-flows'].properties.etfs.items.properties;
    assert.ok(etfRow.estFlow, 'etf-flows.etfs[] must declare the served `estFlow` key');
    assert.equal(etfRow.flow, undefined, 'etf-flows.etfs[] must not advertise the drifted flow field');
  });

  // --------------------------------------------------------------------
  // Test 2c — no declared list-item field is absent from EVERY captured row
  // --------------------------------------------------------------------
  // Test 2 validates the fixture against the schema, which is a one-way check:
  // JSON Schema `properties` without `required` admits a payload that omits a
  // declared key entirely, so "schema promises changePercent, seeder writes
  // change" validated clean in both directions for this tool's whole life.
  //
  // This is the missing direction. Scoped to ARRAY ROWS because list rows are
  // homogeneous -- a declared row field served on 0 of N rows is a phantom the
  // agent will project to null, whereas envelope-level flags (`rateLimited`,
  // `currentValuationCount`, `unavailable`) are legitimately omit-when-absent
  // and are deliberately not covered here.
  //
  // Pre-existing phantoms outside this fix's blast radius are listed explicitly
  // rather than silently skipped, so the count can only go down. Each is the
  // same defect class -- schema key never written by the producer:
  const KNOWN_PHANTOM_ROW_FIELDS = new Set([
    // Serves `locationName` (+ latitude/longitude) -- scripts/lib/middle-east-strikes.cjs (ais-relay).
    'get_conflict_events.data.iran-events.events[].country',
    'get_conflict_events.data.iran-events.events[].location',
    // Serves staticBaseline/dynamicScore/combinedScore, never a flat `score`.
    'get_conflict_events.data.scores.ciiScores[].score',
    // Baseline rows serve id/name/mbd/lat/lon; `relayId` is also read by the
    // tool's own `chokepoint` filter, so aligning it is a behaviour decision,
    // not a rename.
    'get_chokepoint_status.data.chokepoint-baselines.chokepoints[].relayId',
  ]);

  // Walks the schema alongside the values actually observed at each node, so
  // the row check runs wherever a fixture supplies rows -- not just at paths
  // this test hardcodes.
  function collectPhantomRowFields(schema, values, path, out) {
    if (!schema || typeof schema !== 'object') return;
    const objects = values.filter((v) => v && typeof v === 'object' && !Array.isArray(v));
    const arrays = values.filter(Array.isArray);

    if (schema.properties && objects.length > 0) {
      for (const [key, subSchema] of Object.entries(schema.properties)) {
        const observed = objects.map((o) => o[key]).filter((v) => v !== undefined && v !== null);
        if (observed.length > 0) collectPhantomRowFields(subSchema, observed, `${path}.${key}`, out);
      }
    }
    if (schema.items && arrays.length > 0) {
      const rows = arrays.flat().filter((r) => r && typeof r === 'object' && !Array.isArray(r));
      if (rows.length === 0) return;
      const served = new Set();
      for (const row of rows) for (const key of Object.keys(row)) served.add(key);
      for (const key of Object.keys(schema.items.properties ?? {})) {
        if (!served.has(key)) out.push({ field: `${path}[].${key}`, rows: rows.length });
      }
      collectPhantomRowFields(schema.items, rows, `${path}[]`, out);
    }
  }

  for (const { file, tool: toolName } of FIXTURES) {
    it(`${toolName} declares no list-item field that is absent from every captured row (${file})`, () => {
      const fixtureDir = path.dirname(fileURLToPath(import.meta.url));
      const fixture = JSON.parse(
        readFileSync(path.join(fixtureDir, 'fixtures', 'jmespath-samples', file), 'utf8'),
      );
      const tool = mod.__testing__.TOOL_REGISTRY.find(t => t.name === toolName);
      assert.ok(tool, `tool ${toolName} not found in registry`);

      const found = [];
      collectPhantomRowFields(tool.outputSchema, [fixture], toolName, found);
      const unexpected = found.filter(({ field }) => !KNOWN_PHANTOM_ROW_FIELDS.has(field));
      assert.deepEqual(
        unexpected.map(({ field, rows }) => `${field} (served on 0 of ${rows} rows)`),
        [],
        `${toolName} advertises row fields the captured payload never serves — an agent projecting ` +
        'them gets null for every row. Align the schema to the producer, or the producer to the schema.',
      );

      // A fixed phantom must leave the allowlist, or the list rots into cover
      // for the next regression.
      const stillListed = new Set(found.map(({ field }) => field));
      const staleAllowlist = [...KNOWN_PHANTOM_ROW_FIELDS]
        .filter(field => field.startsWith(`${toolName}.`) && !stillListed.has(field));
      assert.deepEqual(
        staleAllowlist, [],
        'KNOWN_PHANTOM_ROW_FIELDS entries are no longer phantom — delete them from the allowlist',
      );
    });
  }

  // --------------------------------------------------------------------
  // Test 3 — tools/list leaves outputSchema out; describe_tool carries it
  // --------------------------------------------------------------------
  // The Claude Connectors Directory refused the listing on 2026-12-11 because
  // tools/list was 775 KB against a 250 KB limit, 515 KB of it output schemas
  // (constants.ts TOOL_LIST_MAX_BYTES). tools/list therefore ships none, and
  // describe_tool returns the full schema for every tool, on every protocol
  // floor (clients ignore unknown fields per spec, so nothing is conditional).
  async function describeOnWire(name) {
    const res = await mod.default(new Request('https://worldmonitor.app/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-WorldMonitor-Key': VALID_KEY },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'describe_tool', arguments: { tool_name: name } } }),
    }));
    assert.equal(res.status, 200);
    return JSON.parse((await res.json()).result.content[0].text);
  }

  it('tools/list omits outputSchema and describe_tool carries it for every tool, regardless of MCP_PROTOCOL_FLOOR_2025_06_18', async () => {
    const res = await mod.default(new Request('https://worldmonitor.app/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-WorldMonitor-Key': VALID_KEY },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }));
    assert.equal(res.status, 200);
    const body = await res.json();
    const tools = body.result?.tools ?? [];
    assert.deepEqual(tools, mod.TOOL_LIST_RESPONSE, 'tools/list must preserve the registry wire value exactly');
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      mod.LISTED_TOOL_REGISTRY.map((tool) => tool.name).sort(),
      'tools/list names must match LISTED_TOOL_REGISTRY exactly',
    );
    const listedWithSchema = tools.filter((t) => t.outputSchema !== undefined).map((t) => t.name);
    assert.deepEqual(listedWithSchema, [], `tools/list must not ship outputSchema:\n  ${listedWithSchema.join('\n  ')}`);
    const missing = [];
    for (const { name } of tools) {
      const described = await describeOnWire(name);
      const outputSchema = described.outputSchema;
      if (!outputSchema || typeof outputSchema !== 'object'
        || !documentedOutputSchema(described).properties || Object.keys(documentedOutputSchema(described).properties).length === 0) missing.push(name);
    }
    assert.deepEqual(missing, [], `describe_tool missing outputSchema:\n  ${missing.join('\n  ')}`);
  });

  it('tools/list emits valid inputSchema values and describe_tool valid outputSchema values for every tool', async () => {
    const res = await mod.default(new Request('https://worldmonitor.app/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-WorldMonitor-Key': VALID_KEY },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }));
    assert.equal(res.status, 200);

    const body = await res.json();
    const tools = body.result?.tools;
    assert.ok(Array.isArray(tools) && tools.length > 0, 'tools/list must emit a non-empty tools array');
    const failures = collectInvalidToolSchemas(tools, ['inputSchema']);
    const described = [];
    for (const { name } of tools) described.push({ name, ...(await describeOnWire(name)) });
    failures.push(...collectInvalidToolSchemas(described, ['inputSchema', 'outputSchema']));

    assert.deepEqual(failures, [], `tools/list or describe_tool emitted invalid JSON Schemas:\n  ${failures.join('\n  ')}`);
  });

  it('jsonResponse preserves scalar-array schema types at the MCP tools/list depth limit', async () => {
    let outputSchema = { type: ['string', 'null'] };
    for (let depth = 0; depth < 16; depth += 1) {
      outputSchema = { type: 'array', items: outputSchema };
    }

    const res = jsonResponse({
      jsonrpc: '2.0',
      id: 1,
      result: {
        tools: [{
          name: 'nested_scalar_array',
          inputSchema: { type: 'object' },
          outputSchema,
        }],
      },
    }, 200);
    const body = await res.json();
    const failures = collectInvalidToolSchemas(body.result.tools);
    let nestedSchema = body.result.tools[0].outputSchema;
    for (let depth = 0; depth < 16; depth += 1) {
      nestedSchema = nestedSchema.items;
    }

    assert.deepEqual(failures, [], `tools/list emitted invalid JSON Schemas:\n  ${failures.join('\n  ')}`);
    assert.deepEqual(nestedSchema.type, ['string', 'null']);
  });

  it('jsonResponse preserves nested values beyond the former depth limit', async () => {
    let value = [{ nested: true }];
    for (let depth = 0; depth < 21; depth += 1) {
      value = { nested: value };
    }

    assert.deepEqual(await jsonResponse(value, 200).json(), value);
  });

  it('describes mineral production records and portfolios returned by the handler', async () => {
    const { projectMineralProduction } = await import('../server/worldmonitor/supply-chain/v1/get-mineral-production.ts');
    const schema = mod.__testing__.TOOL_REGISTRY.find(t => t.name === 'get_mineral_production').outputSchema;
    const check = new Ajv2020({ strict: false }).compile(schema);
    const stage = { year: 2025, unit: 'metric tons', hhi: 2500, withheldCount: 1, countries: [
      { iso2: 'CL', country: 'Chile', output: 10, share: 50, estimated: true },
      { iso2: 'US', country: 'United States', withheld: true },
    ] };
    const seed = { fetchedAt: '2026-02-06T00:00:00Z', dataYear: 2025, commodities: {
      copper: { id: 'copper', label: 'Copper', sources: ['usgs-mcs'], stages: { mine: stage, refinery: stage } },
    } };
    for (const iso2 of ['', 'CL', 'US', 'AU']) {
      for (const filter of ['', 'mine', 'refinery']) {
        const result = projectMineralProduction(seed, { commodity: '', iso2, stage: filter });
        assert.equal(check(result), true, JSON.stringify(check.errors));
      }
    }
    assert.equal(check(projectMineralProduction(null, { commodity: '', iso2: '', stage: '' })), true);
    // These paths used to be prose-only arrays: prove their nested fields are advertised.
    const record = schema.properties.commodities.items.properties;
    const holding = schema.properties.countries.items.properties.holdings.items.properties;
    for (const stageName of ['mine', 'refinery']) {
      const snapshot = record[stageName].properties;
      assert.equal(snapshot.worldTotal.type, 'number');
      assert.equal(snapshot.countries.items.properties.output.type, 'number');
      const result = projectMineralProduction(seed, { commodity: '', iso2: '', stage: stageName });
      result.commodities[0][stageName].countries[0].share = '50';
      assert.equal(check(result), false, 'country share must be numeric');
    }
    assert.equal(holding.output.type, 'number');
    const portfolio = projectMineralProduction(seed, { commodity: '', iso2: 'CL', stage: '' });
    portfolio.countries[0].holdings[0].output = '10';
    assert.equal(check(portfolio), false, 'portfolio output must be numeric');
  });

  // --------------------------------------------------------------------
  // Test 4 — buildPublicTool returns a deep-clone, NOT a reference into the
  // module-level outputSchema literal. Mutating the returned object must not
  // corrupt the registry's source-of-truth schema for the next caller.
  // --------------------------------------------------------------------
  it('buildPublicTool deep-clones outputSchema', () => {
    const tool = mod.__testing__.TOOL_REGISTRY.find(t => t.name === 'get_market_data');
    const pub = mod.buildPublicTool(tool, { compressDescriptions: false });
    assert.notEqual(pub.outputSchema, tool.outputSchema, 'should not be the same object');
    // Mutate the public copy and confirm the registry value is unchanged.
    pub.outputSchema.poisoned = true;
    assert.equal('poisoned' in tool.outputSchema, false, 'mutation leaked back into TOOL_REGISTRY');
  });

  // --------------------------------------------------------------------
  // Test 5 — verbatim-passthrough parity against the generated OpenAPI spec.
  //
  // Every tool below ends its `_execute` in `return res.json()`, so the
  // gateway response reaches the caller byte-for-byte. The gateway
  // `JSON.stringify`s the proto-generated struct with no case conversion,
  // which makes docs/api/*.openapi.json the response contract for this class.
  // A declared outputSchema property that does not exist there is advertised
  // fiction.
  //
  // This is the seam that was missing when get_country_risk shipped a schema
  // sharing ZERO field names with its response: it promised snake_case
  // `country_code` / a numeric `cii` / `components{unrest,conflict,security,
  // news}` / `travelAdvisory` / `sanctionsExposure` against a camelCase
  // `countryCode` / `cii: CiiScore` / `cii.components{ciiContribution,
  // geoConvergence, militaryActivity, newsActivity}` / `advisoryLevel` /
  // `sanctionsActive`+`sanctionsCount` wire shape. Every read came back null,
  // so the MCP-Apps widget rendered active OFAC sanctions as "None" and an
  // all-upstreams-down response as a calm country. The RPC arm of
  // mcp-tool-output-contracts could not catch it: it stubs `_execute` with a
  // minimal shape derived from the same declaration, so the fiction validated
  // against itself.
  //
  // Tools that reshape inside `_execute` are deliberately out of scope — the
  // gateway response is not what they return.
  // --------------------------------------------------------------------
  const VERBATIM_PASSTHROUGH_TOOLS = [
    'get_country_history',
    'get_media_perspective',
    'analyze_news_headlines',
    'analyze_situation',
    'get_chokepoint_dependencies',
    'get_country_coverage',
    'get_defense_industrial_base',
    'get_fred_series',
    'get_demographics_capability',
    'get_food_stocks',
    'get_intel_timeline',
    'get_mineral_production',
    'get_resilience_indicators',
    'get_similar_events',
    'get_five_factor_scorecard',
    'get_supply_vulnerabilities',
    'search_flights',
    'search_intel_history',
  ];

  // Pre-existing instances of the same defect, recorded rather than hidden.
  // Each entry pins the EXACT drift, not merely "drifts somehow": a bare
  // non-empty check would let a tool delete one fabricated field, add a
  // different one, and stay "justified" — shipping new fiction on a tool the
  // guard nominally covers. Movement in either direction reds instead, so an
  // entry cannot rot into a blanket exemption.
  const KNOWN_DRIFT = new Map([]);

  function loadOpenApiOperations() {
    const specsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'api');
    const operations = new Map();
    for (const file of readdirSync(specsDir).filter(f => f.endsWith('.openapi.json'))) {
      const spec = JSON.parse(readFileSync(path.join(specsDir, file), 'utf8'));
      for (const [route, methods] of Object.entries(spec.paths ?? {})) {
        for (const [method, op] of Object.entries(methods ?? {})) {
          operations.set(`${method.toUpperCase()} ${route}`, { op, spec });
        }
      }
    }
    return operations;
  }

  function deref(schema, spec) {
    const seen = new Set();
    while (schema?.$ref) {
      if (seen.has(schema.$ref)) return null;
      seen.add(schema.$ref);
      schema = spec.components?.schemas?.[schema.$ref.replace('#/components/schemas/', '')];
    }
    return schema ?? null;
  }

  // Resolve the 200 JSON response schema through its $ref chain and return its
  // properties, each dereferenced so a $ref'd field carries a type and its own
  // nested properties. Arrays are resolved through `items` as well: flight
  // responses carry their load-bearing contract inside array elements. `unresolved`
  // names any $ref that did not resolve: those would otherwise become untyped
  // `{}` and silently turn a real mismatch into a pass, so the caller asserts
  // the list is empty rather than shrinking coverage quietly.
  function wireResponseProperties({ op, spec }) {
    const schema = deref(op?.responses?.['200']?.content?.['application/json']?.schema, spec);
    if (!schema?.properties) return null;
    const unresolved = [];
    const resolve = (node, path) => {
      const target = deref(node, spec);
      if (!target) {
        unresolved.push(path || '<root>');
        return {};
      }
      const out = {};
      if (target.type === 'array' && target.items) {
        out.type = 'array';
        out.items = resolve(target.items, `${path}[]`);
        return { ...target, ...out };
      }
      for (const [key, sub] of Object.entries(target.properties ?? {})) {
        const here = path ? `${path}.${key}` : key;
        out[key] = resolve(sub, here);
      }
      return { ...target, properties: out };
    };
    return { properties: resolve(schema, '').properties ?? {}, unresolved };
  }

  // Deep union of two resolved property maps: a field present in either
  // response is on the wire, at any depth.
  function unionWireProperties(left, right) {
    const out = { ...left };
    for (const [key, node] of Object.entries(right)) {
      const prior = out[key];
      if (!prior) {
        out[key] = node;
        continue;
      }
      const merged = { ...prior, ...node };
      if (prior.properties || node.properties) merged.properties = unionWireProperties(prior.properties ?? {}, node.properties ?? {});
      if (prior.items?.properties && node.items?.properties) {
        merged.items = { ...prior.items, ...node.items, properties: unionWireProperties(prior.items.properties, node.items.properties) };
      }
      out[key] = merged;
    }
    return out;
  }

  // The two comparisons the population loop and the positive control below
  // both run through, so a control cannot pass against a copy of the rule.
  // Both recurse through objects and arrays: the load-bearing content of the
  // get_country_risk schema is nested (cii.combinedScore, cii.components.*),
  // and flight contracts put their fields under array items. A top-level-only
  // check would leave both subtrees unanchored.
  function declaredButNotOnWire(outputSchema, wireProps, path = '') {
    const drift = [];
    for (const [key, declared] of Object.entries(outputSchema?.properties ?? {})) {
      const here = path ? `${path}.${key}` : key;
      const wire = wireProps[key];
      if (!wire) { drift.push(here); continue; }
      if (declared?.type === 'array' && wire.type === 'array') {
        if (declared.items && wire.items) {
          drift.push(...declaredButNotOnWire({ properties: declared.items.properties }, wire.items.properties, `${here}[]`));
        }
        continue;
      }
      if (declared?.properties && wire.properties) {
        drift.push(...declaredButNotOnWire(declared, wire.properties, here));
      }
    }
    return drift;
  }

  // Name parity alone would have missed half the get_country_risk bug: `cii`
  // exists on the wire, but as a CiiScore object against a declared
  // ['number','null']. Compare types wherever both sides state one.
  function declaredTypeMismatches(outputSchema, wireProps, path = '') {
    const mismatches = [];
    for (const [key, declared] of Object.entries(outputSchema?.properties ?? {})) {
      const here = path ? `${path}.${key}` : key;
      const wire = wireProps[key];
      if (!wire) continue;
      const wireType = wire.type;
      if (wireType && declared?.type) {
        // `null` is a legitimate declaration widening: proto scalars are absent
        // rather than null, but a tool may still admit null for a missing field.
        const declaredTypes = (Array.isArray(declared.type) ? declared.type : [declared.type])
          .filter(t => t !== 'null');
        const compatible = declaredTypes.length === 0 || declaredTypes.some(t => t === wireType
          || (t === 'number' && wireType === 'integer')
          || (t === 'integer' && wireType === 'number'));
        if (!compatible) {
          mismatches.push(`${here}: declared ${JSON.stringify(declared.type)}, wire is ${JSON.stringify(wireType)}`);
        }
      }
      if (declared?.type === 'array' && wire.type === 'array' && declared.items && wire.items) {
        mismatches.push(...declaredTypeMismatches(
          { properties: declared.items.properties },
          wire.items.properties,
          `${here}[]`,
        ));
        continue;
      }
      if (declared?.properties && wire.properties) {
        mismatches.push(...declaredTypeMismatches(declared, wire.properties, here));
      }
    }
    return mismatches;
  }

  // The missing direction. Declared-but-not-on-wire catches invented fields;
  // this catches a REMOVED one. `upstreamUnavailable` is the field this whole
  // guard exists to protect — drop it from the schema and an agent silently
  // loses the outage-versus-calm distinction, with every other check green.
  const SAFETY_FLAG = /degraded|unavailable|stale|error|partial/i;
  function undeclaredSafetyFlags(outputSchema, wireProps) {
    const declared = new Set(Object.keys(outputSchema?.properties ?? {}));
    return Object.keys(wireProps).filter(k => SAFETY_FLAG.test(k) && !declared.has(k));
  }

  for (const toolName of VERBATIM_PASSTHROUGH_TOOLS) {
    it(`${toolName} declares only fields its OpenAPI response actually carries`, () => {
      const tool = mod.__testing__.TOOL_REGISTRY.find(t => t.name === toolName);
      assert.ok(tool, `tool ${toolName} not found in registry`);
      assert.equal(typeof tool._execute, 'function', `${toolName} is listed as an RPC passthrough but has no _execute`);
      assert.ok(
        (tool._apiPaths ?? []).length >= 1,
        `${toolName} must declare at least one _apiPaths entry to be checked against its OpenAPI operations`,
      );

      // A tool that picks one of several operations per call (search_flights,
      // get_five_factor_scorecard) is checked against the union of their
      // responses: every declared field must appear in at least one of them.
      const wires = tool._apiPaths.map((apiPath) => {
        const entry = loadOpenApiOperations().get(apiPath.replace(/\s+/g, ' ').trim());
        assert.ok(entry, `${toolName}: no OpenAPI operation for "${apiPath}"`);
        const one = wireResponseProperties(entry);
        assert.ok(one, `${toolName}: OpenAPI operation "${apiPath}" declares no resolvable 200 JSON response schema`);
        return one;
      });
      const wire = {
        properties: wires.reduce((merged, one) => unionWireProperties(merged, one.properties), {}),
        unresolved: wires.flatMap((one) => one.unresolved),
      };
      // An unresolvable $ref would become an untyped {} and quietly make that
      // property unverifiable — shrink coverage loudly, never silently.
      assert.deepEqual(
        wire.unresolved, [],
        `${toolName}: OpenAPI response has unresolvable $refs, so these fields cannot be checked: ${JSON.stringify(wire.unresolved)}`,
      );

      const drift = declaredButNotOnWire(tool.outputSchema, wire.properties);
      const mismatches = declaredTypeMismatches(tool.outputSchema, wire.properties);
      // Safety flags are never part of a name/type exemption. A known drift
      // entry may pin legacy data fields, but it must not bypass the outage
      // discriminator check that protects downstream readers.
      assert.deepEqual(
        undeclaredSafetyFlags(tool.outputSchema, wire.properties), [],
        `${toolName}'s response carries a degraded-state flag its outputSchema never declares. An agent cannot ` +
          'distinguish "no data" from "everything is fine" without it.',
      );
      const known = KNOWN_DRIFT.get(toolName);
      if (known) {
        assert.deepEqual(
          drift.slice().sort(), known.names.slice().sort(),
          `${toolName}'s recorded drift moved (${known.why}). Update or delete its KNOWN_DRIFT entry — an entry that ` +
            'no longer describes the actual drift is no longer a justified exemption.',
        );
        assert.deepEqual(
          mismatches.slice().sort(), known.types.slice().sort(),
          `${toolName}'s recorded type drift moved (${known.why}). Update or delete its KNOWN_DRIFT entry.`,
        );
        return;
      }
      assert.deepEqual(
        drift, [],
        `${toolName} declares outputSchema properties that its response does not carry: ${JSON.stringify(drift)}\n` +
          `  wire properties: ${JSON.stringify(Object.keys(wire.properties))}\n` +
          '  `_execute` returns res.json() verbatim, so an agent reading these gets null.',
      );
      assert.deepEqual(
        mismatches, [],
        `${toolName} declares outputSchema property types its response contradicts:\n  ${mismatches.join('\n  ')}`,
      );

    });
  }

  // The list above is hand-written, so an omission is silent: a new tool that
  // returns the gateway response verbatim would simply never be checked, which
  // is how this defect class survives. Derive the candidate set mechanically
  // and require the list to match it exactly, so adding such a tool without
  // enrolling it fails here instead of shipping unguarded.
  // Matches a tail-position `return res.json()` — the whole definition of
  // "verbatim". Read against the TRANSPILED function body, which drops the
  // trailing semicolon (`return res.json()}`), so both forms are accepted. If
  // a future transpiler reshapes this further the set collapses toward empty
  // and the assertion fails loudly rather than quietly covering nothing.
  const RETURNS_RESPONSE_VERBATIM = /return\s+(?:res|response)\.json\(\)\s*;?\s*\}\s*$/;

  it('VERBATIM_PASSTHROUGH_TOOLS enrolls every RPC tool that returns the gateway response verbatim', () => {
    const candidates = mod.__testing__.TOOL_REGISTRY
      .filter(t => typeof t._execute === 'function'
        && RETURNS_RESPONSE_VERBATIM.test(t._execute.toString())
        // A tool with no declared OpenAPI operation has no contract to check against.
        && (t._apiPaths ?? []).length >= 1)
      .map(t => t.name)
      .sort();

    // Floor first: without it, the way to clear a red from a transpiler
    // reshape is to empty the hand list too, at which point deepEqual([], [])
    // passes and every per-tool guard above vanishes with nothing failing.
    assert.ok(
      candidates.length >= 10,
      `only ${candidates.length} verbatim-passthrough tools were derived from the registry — the detection regex ` +
        'has stopped matching. Fix the regex; do NOT empty VERBATIM_PASSTHROUGH_TOOLS to match, which would ' +
        'silently delete every per-tool parity check.',
    );
    assert.deepEqual(
      [...VERBATIM_PASSTHROUGH_TOOLS].sort(),
      candidates,
      'VERBATIM_PASSTHROUGH_TOOLS is out of step with the registry — add the newly-listed tool(s) so their ' +
        'declared outputSchema is checked against the OpenAPI response, or remove any that no longer ' +
        'return res.json() verbatim.',
    );
  });

  // Verbatim-by-SPREAD: `_execute` returns `{ ...res.json(), <extra keys> }`,
  // so every response field still passes through unchanged and the same defect
  // class applies — but the tail-position regex above can never enrol it.
  // `get_country_brief` is exactly this, and it carried the same bug
  // (`country_code` against a camelCase wire, plus a declared `framework` and
  // `provider` the response never had). Guarding only the literal-return form
  // would leave the second half of that fix unprotected.
  //
  // `adds` lists the keys `_execute` or MCP dispatch layers on top; they are legitimately
  // absent from the wire, so they are subtracted before comparing.
  const SPREAD_PASSTHROUGH_TOOLS = new Map([
    ['open_news_dashboard', { adds: ['requestedView', 'panelRequest', 'headlineAnalysis'] }],
    ['get_country_brief', { adds: ['digestCoverage', 'groundingStories', 'sources[].sourceProvenance', 'panelRequest'] }],
    ['get_country_risk', { adds: ['ciiHistory', 'panelRequest'] }],
    // The live tariff tools add what answered and where it stops (buildCoverage).
    ['get_bilateral_tariff', { adds: ['coverage'] }],
    ['get_tariff_averages', { adds: ['coverage'] }],
    ['get_us_import_duty', { adds: ['coverage'] }],
  ]);

  for (const [toolName, { adds }] of SPREAD_PASSTHROUGH_TOOLS) {
    it(`${toolName} declares only fields its OpenAPI response carries, plus its own additions`, () => {
      const tool = mod.__testing__.TOOL_REGISTRY.find(t => t.name === toolName);
      assert.ok(tool, `tool ${toolName} not found in registry`);
      assert.equal(typeof tool._execute, 'function', `${toolName} must be an RPC tool with an _execute to spread its response`);
      assert.equal(
        (tool._apiPaths ?? []).length, 1,
        `${toolName} must declare exactly one _apiPaths entry to be checked against a single OpenAPI operation`,
      );

      const entry = loadOpenApiOperations().get(tool._apiPaths[0].replace(/\s+/g, ' ').trim());
      assert.ok(entry, `${toolName}: no OpenAPI operation for "${tool._apiPaths[0]}"`);
      const wire = wireResponseProperties(entry);
      assert.ok(wire, `${toolName}: OpenAPI operation declares no resolvable 200 JSON response schema`);
      assert.deepEqual(wire.unresolved, [], `${toolName}: OpenAPI response has unresolvable $refs`);

      // The same outage-discriminator check the verbatim loop runs: moving a
      // tool here must not drop it.
      assert.deepEqual(
        undeclaredSafetyFlags(tool.outputSchema, wire.properties), [],
        `${toolName}'s response carries a degraded-state flag its outputSchema never declares. An agent cannot ` +
          'distinguish "no data" from "everything is fine" without it.',
      );

      const drift = declaredButNotOnWire(tool.outputSchema, wire.properties)
        .filter(name => !adds.includes(name));
      assert.deepEqual(
        drift, [],
        `${toolName} declares outputSchema properties that neither its response nor its own _execute provides: ` +
          `${JSON.stringify(drift)}\n  wire properties: ${JSON.stringify(Object.keys(wire.properties))}\n` +
          `  _execute adds: ${JSON.stringify(adds)}`,
      );
      assert.deepEqual(
        declaredTypeMismatches(tool.outputSchema, wire.properties), [],
        `${toolName} declares outputSchema property types its response contradicts`,
      );

      // Every declared addition must really be an addition — an `adds` entry
      // that the wire now carries is a stale carve-out hiding real coverage.
      const stale = adds.filter(name => name in wire.properties);
      assert.deepEqual(
        stale, [],
        `${toolName}: ${JSON.stringify(stale)} now exist(s) on the wire, so listing them as _execute additions ` +
          'exempts real fields from the check — remove them from `adds`.',
      );
    });
  }

  // The spread map is hand-written too, so deleting an entry silently drops
  // that tool's wire-parity checks. Derive the tail-position spread form
  // (`return { ...body, ... }` or `return { ...await response.json(), ... }`)
  // from the same `_execute.toString()` source the verbatim derivation reads,
  // and require each candidate to be enrolled. This is containment, not
  // equality: get_country_brief spreads mid-function and is enrolled by hand.
  const RETURNS_RESPONSE_SPREAD = /return\s*\{\s*\.\.\.(?:body|await\s+response\.json\(\))[\s\S]*?\}\s*;?\s*\}\s*$/;

  it('SPREAD_PASSTHROUGH_TOOLS enrolls every RPC tool that returns the gateway response by spread', () => {
    const candidates = mod.__testing__.TOOL_REGISTRY
      .filter(t => typeof t._execute === 'function'
        && (t._apiPaths ?? []).length === 1
        && RETURNS_RESPONSE_SPREAD.test(t._execute.toString()))
      .map(t => t.name)
      .sort();

    // Floor: if the regex stops matching, the set collapses and the
    // containment check below passes vacuously.
    for (const name of ['get_bilateral_tariff', 'get_tariff_averages', 'get_us_import_duty']) {
      assert.ok(
        candidates.includes(name),
        `${name} was not derived as a spread-passthrough tool — the detection regex has stopped matching. ` +
          `Fix the regex; derived: ${JSON.stringify(candidates)}`,
      );
    }
    for (const name of candidates) {
      assert.ok(
        SPREAD_PASSTHROUGH_TOOLS.has(name),
        `${name} returns its gateway response by spread but is not in SPREAD_PASSTHROUGH_TOOLS, so its declared ` +
          'outputSchema is never checked against the OpenAPI response — enroll it with the keys _execute adds.',
      );
    }
  });

  // Positive control: the assertion above is an "expect nothing" check over a
  // population, which stays green if the comparison itself is broken. Prove it
  // can fail by running a schema with a fabricated field through the same
  // function the loop uses.
  it('the drift comparisons flag a fabricated field and a contradicted type (positive control)', () => {
    const wireProps = {
      countryCode: { type: 'string' },
      cii: { type: 'object' },
      sanctionsActive: { type: 'boolean' },
    };

    const faithful = {
      properties: {
        countryCode: { type: 'string' },
        cii: { type: ['object', 'null'] },
        sanctionsActive: { type: 'boolean' },
      },
    };
    assert.deepEqual(declaredButNotOnWire(faithful, wireProps), [], 'a schema matching the wire must report no drift');
    assert.deepEqual(declaredTypeMismatches(faithful, wireProps), [], 'a nullable object against an object wire type is compatible');

    // The shape get_country_risk actually shipped: three invented names plus a
    // `cii` that exists but was declared a number.
    const shipped = {
      properties: {
        country_code: { type: 'string' },
        cii: { type: ['number', 'null'] },
        components: { type: 'object' },
        sanctionsExposure: { type: ['object', 'array', 'null'] },
      },
    };
    assert.deepEqual(
      declaredButNotOnWire(shipped, wireProps),
      ['country_code', 'components', 'sanctionsExposure'],
      'the invented names must be reported as drift',
    );
    assert.deepEqual(
      declaredTypeMismatches(shipped, wireProps),
      ['cii: declared ["number","null"], wire is "object"'],
      'a name that exists but whose declared type contradicts the wire must still be reported',
    );
  });

  // The comparisons recurse, and a recursion that silently stops descending
  // looks identical to a clean pass. Prove it reaches nested properties.
  it('the drift comparisons descend into nested properties (positive control)', () => {
    const wireProps = {
      cii: {
        type: 'object',
        properties: {
          combinedScore: { type: 'number' },
          components: { type: 'object', properties: { ciiContribution: { type: 'number' } } },
        },
      },
    };
    const faithful = {
      properties: {
        cii: {
          type: 'object',
          properties: {
            combinedScore: { type: 'number' },
            components: { type: 'object', properties: { ciiContribution: { type: 'number' } } },
          },
        },
      },
    };
    assert.deepEqual(declaredButNotOnWire(faithful, wireProps), []);
    assert.deepEqual(declaredTypeMismatches(faithful, wireProps), []);

    // A fabricated name and a contradicted type, both two levels down — the
    // depth at which get_country_risk's real content lives.
    const drifted = {
      properties: {
        cii: {
          type: 'object',
          properties: {
            combinedScore: { type: 'string' },
            components: { type: 'object', properties: { unrest: { type: 'number' } } },
          },
        },
      },
    };
    assert.deepEqual(
      declaredButNotOnWire(drifted, wireProps),
      ['cii.components.unrest'],
      'a fabricated nested field must be reported with its full path',
    );
    assert.deepEqual(
      declaredTypeMismatches(drifted, wireProps),
      ['cii.combinedScore: declared "string", wire is "number"'],
      'a nested type contradiction must be reported with its full path',
    );
  });

  it('the drift comparisons descend into array item properties (positive control)', () => {
    const wireProps = {
      flights: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            durationMinutes: { type: 'number' },
            legs: { type: 'array' },
          },
        },
      },
    };
    const drifted = {
      properties: {
        flights: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              durationMinutes: { type: 'string' },
              airline: { type: 'string' },
            },
          },
        },
      },
    };
    assert.deepEqual(
      declaredButNotOnWire(drifted, wireProps),
      ['flights[].airline'],
      'array item names must be reported with their full path',
    );
    assert.deepEqual(
      declaredTypeMismatches(drifted, wireProps),
      ['flights[].durationMinutes: declared "string", wire is "number"'],
      'array item type contradictions must be reported with their full path',
    );
  });

  it('undeclaredSafetyFlags reports a dropped degraded-state flag (positive control)', () => {
    const wireProps = {
      countryCode: { type: 'string' },
      upstreamUnavailable: { type: 'boolean' },
      degraded: { type: 'boolean' },
    };
    assert.deepEqual(
      undeclaredSafetyFlags({ properties: { countryCode: {}, upstreamUnavailable: {}, degraded: {} } }, wireProps),
      [],
      'a schema declaring every safety flag must report nothing',
    );
    assert.deepEqual(
      undeclaredSafetyFlags({ properties: { countryCode: {} } }, wireProps),
      ['upstreamUnavailable', 'degraded'],
      'dropping the outage flags must be reported — that is the half of the fix that matters most',
    );
  });
});

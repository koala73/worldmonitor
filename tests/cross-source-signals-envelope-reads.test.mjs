// Regression test for issue #5870: seed-cross-source-signals read its source
// keys with a bare JSON.parse and no envelope unwrap.
//
// Most of those keys are written by contract-mode seeders, which store
// `{ _seed, data }` (scripts/_seed-utils.mjs:499). So `d['<key>']` was the
// envelope, every extractor's `payload.<field>` was undefined, and the signal
// silently never fired — the seeder still exited 0 and published, just with
// fewer signals than it should. Same failure shape as the one
// tests/regional-snapshot-envelope-unwrap.test.mjs pins one layer down.
//
// The existing suites could not catch this: their vm harness deleted
// readAllSourceKeys and fed extractors hand-built bare fixtures, i.e. the
// pre-envelope world, at exactly the seam where the defect lives.
//
// Every fixture below is annotated with the writer file:line it was derived
// from. Enveloped fixtures additionally assert that the pre-fix shape (the raw
// envelope handed straight to the extractor) produces nothing, so the bug
// itself stays pinned and cannot be reintroduced silently.

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  EXTRACTORS,
  SOURCE_KEYS,
  aggregateCrossSourceSignals,
  detectCompositeEscalation,
  extractCommodityShock,
  extractCyberEscalation,
  extractDisplacementSurge,
  extractInternalDisplacementSurge,
  extractEarthquakeSignificant,
  extractForecastDeterioration,
  extractGpsJamming,
  extractInfrastructureOutage,
  extractMarketStress,
  extractMediaToneDeterioration,
  extractMilitaryFlightSurge,
  extractOrefAlertCluster,
  extractPhysicalPremiumRegimeTransition,
  extractRadiationAnomaly,
  extractRegulatoryAction,
  extractRiskScoreSpike,
  extractSanctionsSurge,
  extractShippingDisruption,
  extractThermalSpike,
  extractUnrestSurge,
  extractVixSpike,
  extractWeatherExtreme,
  extractWildfireEscalation,
  normalizeTheater,
  readAllSourceKeys,
} from '../scripts/seed-cross-source-signals.mjs';
import { CII_RISK_SCORE_CACHE_KEYS } from '../scripts/_cii-risk-cache-keys.mjs';
import { unwrapEnvelope } from '../scripts/_seed-envelope-source.mjs';

const REDIS_URL = 'https://cross-source-signals.test.upstash.io';
const HOUR = 3600 * 1000;
const now = Date.now();
const iso = (msAgo = 0) => new Date(now - msAgo).toISOString();

function freshPhysicalReadings(at = now) {
  const physicalAsOf = new Date(at).toISOString().slice(0, 10);
  const paperAsOf = new Date(at).toISOString();
  return ['gold', 'silver'].map((metal) => ({
    metal,
    state: 'ok',
    physicalAsOf,
    paperAsOf,
    provenance: { fxAsOf: paperAsOf },
  }));
}

function seedEnvelope(data, fetchedAt = now) {
  return {
    _seed: {
      fetchedAt,
      sourceVersion: 'test-v1',
      schemaVersion: 1,
      recordCount: 1,
    },
    data,
  };
}

// Drive a value through exactly what readAllSourceKeys does to a Redis string,
// so a fixture can never accidentally exercise a shape the reader cannot
// produce.
function asReadByTheSeeder(storedValue) {
  return unwrapEnvelope(JSON.parse(JSON.stringify(storedValue))).data;
}

describe('readAllSourceKeys envelope handling', () => {
  const originalFetch = globalThis.fetch;
  const originalUrl = process.env.UPSTASH_REDIS_REST_URL;
  const originalToken = process.env.UPSTASH_REDIS_REST_TOKEN;

  before(() => {
    process.env.UPSTASH_REDIS_REST_URL = REDIS_URL;
    process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  });

  after(() => {
    globalThis.fetch = originalFetch;
    if (originalUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
    else process.env.UPSTASH_REDIS_REST_URL = originalUrl;
    if (originalToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
    else process.env.UPSTASH_REDIS_REST_TOKEN = originalToken;
  });

  // Stub the Upstash pipeline: `byKey` maps a source key to the raw string
  // Redis would return; anything unlisted comes back as a null result.
  function stubPipeline(byKey) {
    const requests = [];
    globalThis.fetch = async (url, init) => {
      assert.equal(url, `${REDIS_URL}/pipeline`);
      assert.equal(init.method, 'POST');
      const commands = JSON.parse(init.body);
      requests.push(commands);
      return {
        ok: true,
        json: async () => commands.map(([, key]) => ({ result: byKey[key] ?? null })),
      };
    };
    return requests;
  }

  it('reads UK and IDMC in one pipeline without fetching annual displacement stocks', async () => {
    const uk = FIXTURES.find((f) => f.key === 'displacement:border-uk:v1');
    const idmc = FIXTURES.find((f) => f.key === 'displacement:idmc-idu:v1');
    const requests = stubPipeline({
      [uk.key]: JSON.stringify(seedEnvelope(uk.payload)),
      [idmc.key]: JSON.stringify(seedEnvelope(idmc.payload)),
    });

    const data = await readAllSourceKeys();
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0], SOURCE_KEYS.map((key) => ['GET', key]));
    const keys = requests[0].map(([, key]) => key);
    assert.ok(!keys.some((key) => key.startsWith('displacement:summary:v1:')));
    assert.ok(keys.includes(uk.key));
    assert.ok(keys.includes(idmc.key));
    assert.deepEqual(data, { [uk.key]: uk.payload, [idmc.key]: idmc.payload });
  });

  it('unwraps a contract-mode envelope down to its payload', async () => {
    const payload = { earthquakes: [{ id: 'us1', magnitude: 7.1 }] };
    stubPipeline({ 'seismology:earthquakes:v1': JSON.stringify(seedEnvelope(payload)) });

    const data = await readAllSourceKeys();
    assert.deepEqual(data['seismology:earthquakes:v1'], payload);
  });

  it('passes a legacy bare payload through unchanged', async () => {
    const payload = { hexes: [{ region: 'Eastern Europe', level: 'high' }], fetchedAt: 1_700_000_000_000 };
    stubPipeline({ 'intelligence:gpsjam:v2': JSON.stringify(payload) });

    const data = await readAllSourceKeys();
    assert.deepEqual(data['intelligence:gpsjam:v2'], payload);
  });

  // gdelt:intel:tone:* is the one live payload shaped like half an envelope: a
  // top-level `data` array plus a `fetchedAt`, but no `_seed`. unwrapEnvelope
  // only unwraps when `_seed.fetchedAt` is a number, so it must pass through —
  // unwrapping it would hand the tone extractor a bare array and kill the one
  // signal path that works today.
  it('does not unwrap a legacy payload that has its own top-level data field', async () => {
    const tone = { data: [{ date: '2026-07-20', value: -2.4 }], fetchedAt: iso() };
    stubPipeline({ 'gdelt:intel:tone:military': JSON.stringify(tone) });

    const data = await readAllSourceKeys();
    assert.deepEqual(data['gdelt:intel:tone:military'], tone);
  });

  it('skips malformed JSON instead of registering the raw string as a found key', async () => {
    stubPipeline({ 'unrest:events:v1': '{"events":[' });

    const data = await readAllSourceKeys();
    assert.equal('unrest:events:v1' in data, false);
  });

  it('skips an envelope whose payload is null', async () => {
    stubPipeline({ 'infra:outages:v1': JSON.stringify(seedEnvelope(null)) });

    const data = await readAllSourceKeys();
    assert.equal('infra:outages:v1' in data, false);
  });

  it('skips a preserved contract envelope after its source freshness budget', async () => {
    const staleFetchedAt = now - 31 * 60_000;
    stubPipeline({
      'seismology:earthquakes:v1': JSON.stringify(seedEnvelope({
        earthquakes: [{ id: 'stale-us1', magnitude: 7.1, occurredAt: now - HOUR }],
      }, staleFetchedAt)),
    });

    const data = await readAllSourceKeys();
    assert.equal('seismology:earthquakes:v1' in data, false);
  });

  it('retains shipping through three missed ticks and rejects it after the 19h budget', async (t) => {
    t.mock.method(Date, 'now', () => now);
    const key = 'supply_chain:shipping:v2';
    for (const [ageMin, present] of [[720, true], [1080, true], [1140, true], [1141, false]]) {
      stubPipeline({ [key]: JSON.stringify(seedEnvelope({ indices: [] }, now - ageMin * 60_000)) });
      const data = await readAllSourceKeys();
      assert.equal(key in data, present, `shipping at ${ageMin} minutes`);
    }
  });

  it('keeps recent OREF waves when the quiet-history envelope is older than 15 minutes', async () => {
    const payload = {
      history: [{ timestamp: iso(HOUR), alerts: [{ data: ['Tel Aviv'] }] }],
    };
    stubPipeline({
      'relay:oref:history:v1': JSON.stringify(seedEnvelope(payload, now - 2 * HOUR)),
    });

    const data = await readAllSourceKeys();
    assert.deepEqual(data['relay:oref:history:v1'], payload);
  });

  it('returns no keys when every pipeline slot is empty', async () => {
    stubPipeline({});

    const data = await readAllSourceKeys();
    assert.deepEqual(Object.keys(data), []);
  });

  it('fetches the geospatial military surge key instead of inferring theater from operator nationality', () => {
    assert.ok(SOURCE_KEYS.includes('military:surges:stale:v1'));
    assert.equal(SOURCE_KEYS.includes('military:flights:stale:v1'), false);
  });
});

// ── Per-extractor fixture matrix ─────────────────────────────────────────────
// `enveloped` mirrors how the writer actually stores the key: true when its
// seeder passes declareRecords to runSeed (contract mode, _seed-utils.mjs:1758),
// false for the keys still written with a raw SET.

const FIXTURES = [
  {
    extractor: extractThermalSpike,
    expectTheater: 'Eastern Europe',
    expectDetectedAt: (p) => Date.parse(p.clusters[0].lastDetectedAt),
    key: 'thermal:escalation:v1',
    enveloped: true, // seed-thermal-escalation.mjs:53 declareRecords
    // Cluster shape: scripts/lib/thermal-escalation.mjs:308.
    payload: {
      clusters: [{
        id: 'ua:cell-49-36:2026073012',
        countryCode: 'UA',
        countryName: 'Ukraine',
        regionLabel: 'Ukraine',
        status: 'THERMAL_STATUS_SPIKE',
        zScore: 3.1,
        totalFrp: 210.4,
        firstDetectedAt: iso(6 * HOUR),
        lastDetectedAt: iso(2 * HOUR),
      }],
    },
  },
  {
    extractor: extractGpsJamming,
    expectTheater: 'Eastern Europe',
    expectDetectedAt: (p) => Date.parse(p.fetchedAt),
    key: 'intelligence:gpsjam:v2',
    enveloped: false, // fetch-gpsjam.mjs writes with a raw SET
    // Hex shape: scripts/_gpsjam-parse.mjs:83.
    payload: {
      hexes: [{ lat: 48.5, lon: 35.1, level: 'high', region: 'ukraine-russia', pct: 24.5, npAvg: 0.3 }],
      fetchedAt: iso(HOUR),
    },
  },
  {
    extractor: extractMilitaryFlightSurge,
    expectTheater: 'East Asia',
    expectDetectedAt: (p) => p.surges[0].assessedAt,
    key: 'military:surges:stale:v1',
    enveloped: false, // seed-military-flights.mjs:1388 raw redisSet
    // Surge shape: scripts/_military-surges.mjs:124.
    payload: {
      surges: [{
        id: 'fighter-taiwan-theater',
        theaterId: 'taiwan-theater',
        surgeType: 'fighter',
        currentCount: 8,
        baselineCount: 3,
        surgeMultiple: 2.7,
        postureLevel: 'elevated',
        strikeCapable: true,
        assessedAt: now,
      }],
      fetchedAt: now,
    },
  },
  {
    extractor: extractUnrestSurge,
    expectTheater: 'Middle East',
    key: 'unrest:events:v1',
    enveloped: true, // seed-unrest-events.mjs:525 declareRecords
    // Event shape: scripts/seed-unrest-events.mjs:211.
    payload: {
      events: ['Beirut', 'Mount Lebanon', 'North'].map((region, i) => ({
        id: `acled-${i}`,
        city: 'Beirut',
        country: 'Lebanon',
        region,
        location: { latitude: 33.88, longitude: 35.49 },
        occurredAt: now - (i + 1) * HOUR,
      })),
    },
  },
  {
    extractor: extractOrefAlertCluster,
    expectTheater: 'Middle East',
    expectDetectedAt: (p) => Date.parse(p.history[0].timestamp),
    key: 'relay:oref:history:v1',
    enveloped: true, // ais-relay.cjs:1401 envelopeWrite
    // OREF history shape: scripts/ais-relay.cjs:1352.
    payload: {
      history: [{
        timestamp: iso(3 * HOUR),
        alerts: [{
          id: '1-0-20260730120000',
          cat: '1',
          title: 'Missiles',
          data: ['Tel Aviv', 'Ramat Gan'],
        }],
      }],
      historyCount24h: 2,
      totalHistoryCount: 2,
      activeAlertCount: 0,
      persistedAt: iso(),
    },
  },
  {
    extractor: extractVixSpike,
    expectTheater: 'Global Markets',
    key: 'market:stocks-bootstrap:v1',
    enveloped: true, // seed-market-quotes.mjs:121 declareRecords
    // Quote shape: scripts/seed-market-quotes.mjs:64.
    payload: { quotes: [{ symbol: '^VIX', display: 'VIX', price: 32.4, change: 4.1 }] },
  },
  {
    extractor: extractCommodityShock,
    expectTheater: 'Persian Gulf',
    key: 'market:commodities-bootstrap:v1',
    enveloped: true, // seed-commodity-quotes.mjs:230 declareRecords
    payload: { quotes: [{ symbol: 'CL=F', display: 'Crude Oil', price: 91.2, change: 7.4 }] },
  },
  {
    extractor: extractCyberEscalation,
    expectTheater: 'Global',
    expectDetectedAt: (p) => p.threats[0].lastSeenAt,
    key: 'cyber:threats-bootstrap:v2',
    enveloped: true, // seed-cyber-threats.mjs:665 extraKeys + declareRecords
    // Threat shape: scripts/seed-cyber-threats.mjs:578 toProto.
    payload: {
      threats: [{
        id: 'otx-1',
        type: 'CYBER_THREAT_TYPE_APT',
        country: 'Ukraine',
        severity: 'CRITICALITY_LEVEL_CRITICAL',
        malwareFamily: 'Sandworm',
        firstSeenAt: now - 3 * HOUR,
        lastSeenAt: now - HOUR,
      }],
    },
  },
  {
    extractor: extractShippingDisruption,
    expectTheater: 'Global',
    key: 'supply_chain:shipping:v2',
    enveloped: true, // seed-supply-chain-trade.mjs:796 declareRecords
    // Index shape: scripts/seed-supply-chain-trade.mjs:129.
    payload: {
      indices: [{
        indexId: 'WCIDCOMP',
        name: 'Drewry World Container Index',
        currentValue: 3820,
        previousValue: 3100,
        changePct: 23.2,
        unit: 'USD/FEU',
        history: [],
        spikeAlert: true,
      }],
      fetchedAt: iso(),
      upstreamUnavailable: false,
    },
  },
  {
    extractor: extractSanctionsSurge,
    expectTheater: 'Eastern Europe',
    key: 'sanctions:pressure:v1',
    enveloped: true, // seed-sanctions-pressure.mjs:550 declareRecords
    payload: {
      totalCount: 412,
      newEntryCount: 12,
      countries: [{ countryName: 'Russia', count: 180 }],
    },
  },
  {
    extractor: extractEarthquakeSignificant,
    expectTheater: 'East Asia',
    expectDetectedAt: (p) => p.earthquakes[0].occurredAt,
    key: 'seismology:earthquakes:v1',
    enveloped: true, // seed-earthquakes.mjs:98 declareRecords
    // Quake shape: scripts/seed-earthquakes.mjs:79.
    payload: {
      earthquakes: [{
        id: 'us7000abcd',
        place: '120km E of Honshu, Japan',
        magnitude: 7.2,
        occurredAt: now - 4 * HOUR,
      }],
    },
  },
  {
    extractor: extractRadiationAnomaly,
    expectTheater: 'East Asia',
    expectDetectedAt: (p) => p.observations[0].observedAt,
    key: 'radiation:observations:v1',
    enveloped: true, // seed-radiation-watch.mjs:465 declareRecords
    // Observation shape: scripts/seed-radiation-watch.mjs:172.
    payload: {
      observations: [{
        id: 'jp-fukushima-1',
        anchorId: 'jp-fukushima',
        locationName: 'Fukushima',
        country: 'Japan',
        value: 48.2,
        unit: 'nSv/h',
        observedAt: now - 2 * HOUR,
        baselineValue: 30.1,
        delta: 18.1,
        zScore: 3.4,
        severity: 'RADIATION_SEVERITY_SPIKE',
      }],
    },
  },
  {
    extractor: extractInfrastructureOutage,
    expectTheater: 'Middle East',
    expectDetectedAt: (p) => p.outages[0].detectedAt,
    key: 'infra:outages:v1',
    enveloped: true, // seed-internet-outages.mjs:246 declareRecords
    // Outage shape: scripts/seed-internet-outages.mjs:111.
    payload: {
      outages: [{
        id: 'ioda-1',
        detectedAt: now - 90 * 60_000,
        country: 'Iran',
        region: '',
        severity: 'OUTAGE_SEVERITY_MAJOR',
        endedAt: 0,
      }],
    },
  },
  {
    extractor: extractWildfireEscalation,
    expectTheater: 'Eastern Europe',
    expectDetectedAt: (p) => p.fireDetections[0].detectedAt,
    key: 'wildfire:fires:v1',
    enveloped: true, // seed-fire-detections.mjs:121 declareRecords
    // Detection shape: scripts/seed-fire-detections.mjs:93. Five in one region
    // clears the per-theater floor.
    payload: {
      fireDetections: Array.from({ length: 5 }, (_, i) => ({
        id: `48.1-37.${i}-2026-07-30-0312`,
        location: { latitude: 48.1, longitude: 37.5 + i / 10 },
        brightness: 392.4,
        frp: 145.2,
        confidence: 'FIRE_CONFIDENCE_HIGH',
        satellite: 'N',
        detectedAt: now - 3 * HOUR,
        region: 'Ukraine',
        dayNight: 'D',
        possibleExplosion: true,
      })),
      pagination: undefined,
    },
  },
  {
    extractor: extractForecastDeterioration,
    expectTheater: 'Eastern Europe',
    key: 'forecast:predictions:v2',
    enveloped: true, // seed-forecasts.mjs:17260 declareRecords
    payload: {
      predictions: [{
        id: 'fc-1',
        title: 'Escalation along the Black Sea corridor',
        region: 'Eastern Europe',
        probability: 0.72,
        trend: 'rising',
      }],
    },
  },
  {
    extractor: extractMarketStress,
    expectTheater: 'Global Markets',
    key: 'market:stocks-bootstrap:v1',
    enveloped: true, // seed-market-quotes.mjs:121 declareRecords
    payload: { quotes: [{ symbol: '^GSPC', display: 'S&P 500', price: 5120, change: -3.4 }] },
  },
  {
    extractor: extractWeatherExtreme,
    expectTheater: 'North America',
    key: 'weather:alerts:v1',
    enveloped: true, // seed-weather-alerts.mjs:67 declareRecords
    // Alert shape: scripts/seed-weather-alerts.mjs:44.
    payload: {
      alerts: [{
        id: 'nws-1',
        event: 'Tornado Warning',
        severity: 'Extreme',
        areaDesc: 'Kern County, CA; Tulare County, CA',
      }],
    },
  },
  {
    extractor: extractMediaToneDeterioration,
    expectTheater: 'Global',
    key: 'gdelt:intel:tone:military',
    enveloped: false, // seed-gdelt-intel.mjs:613 writeExtraKey without envelopeMeta
    payload: {
      data: [
        { date: iso(72 * HOUR), value: -0.5 },
        { date: iso(36 * HOUR), value: -1.2 },
        { date: iso(HOUR), value: -2.4 },
      ],
      fetchedAt: iso(HOUR),
    },
  },
  {
    extractor: extractRiskScoreSpike,
    expectTheater: 'Eastern Europe',
    key: CII_RISK_SCORE_CACHE_KEYS.stale,
    enveloped: false, // written by get-risk-scores.ts via setCachedJson, not a seeder
    payload: {
      ciiScores: [{ region: 'UA', combinedScore: 84.2, trend: 'TREND_DIRECTION_RISING' }],
      degraded: false,
      stale: true,
    },
  },
  {
    extractor: extractRegulatoryAction,
    expectTheater: 'Global Markets',
    expectDetectedAt: (p) => Date.parse(p.actions[0].publishedAt),
    key: 'regulatory:actions:v1',
    enveloped: false, // seed-regulatory-actions.mjs:311 runSeed without declareRecords
    payload: {
      actions: [{
        id: 'sec-1',
        agency: 'SEC',
        title: 'SEC Charges Issuer',
        publishedAt: iso(2 * HOUR),
        tier: 'high',
      }],
      recordCount: 1,
    },
  },
  {
    extractor: extractPhysicalPremiumRegimeTransition,
    expectTheater: 'Global Markets',
    expectDetectedAt: (p) => p.transitions[0].detectedAt,
    key: 'market:physical-divergence:v1',
    enveloped: false,
    payload: {
      methodologyVersion: 'physical-divergence-v2',
      readings: freshPhysicalReadings(),
      transitions: [{
        id: `physical-premium:gold:normal-elevated:${now - HOUR}`,
        metal: 'gold',
        fromRegime: 'normal',
        toRegime: 'elevated',
        detectedAt: now - HOUR,
        methodologyVersion: 'physical-divergence-v2',
      }],
    },
  },
  {
    // seed-border-uk.mjs via lib/border-route-sources.mjs:51,127 (contract mode).
    extractor: extractDisplacementSurge,
    expectTheater: 'Western Europe',
    expectDetectedAt: (p) => Date.parse(p.routes[0].asOf),
    key: 'displacement:border-uk:v1',
    enveloped: true,
    payload: {
      routes: [{
        id: 'english-channel', name: 'English Channel small-boat arrivals', kind: 'arrival',
        measure: 'daily', countryCode: 'GB', asOf: iso(24 * HOUR).slice(0, 10),
        latestCount: 1000, last7Days: 7000, surge: true,
      }],
    },
  },
  {
    // seed-idmc-idu-displacement.mjs (contract mode). detectedAt is the latest
    // displacement date: IDMC publishes weeks late, so the read clock would lie.
    extractor: extractInternalDisplacementSurge,
    expectTheater: 'East Asia',
    expectDetectedAt: (p) => Date.parse(`${p.countries[0].latestDisplacementDate}T00:00:00Z`),
    key: 'displacement:idmc-idu:v1',
    enveloped: true,
    payload: {
      source: 'IDMC Internal Displacement Updates (via HDX)',
      windowFrom: '2026-04-24',
      missingCountries: [],
      countries: [{
        countryCode: 'PHL', countryName: 'Philippines', displaced30d: 759032, conflict30d: 51276, disaster30d: 707756,
        events30d: 13, newlyReported7d: 0, latestDisplacementDate: '2026-10-01', baselineMonthly: 189566, surge: true,
      }],
      events: [],
    },
  },
];

describe('every extractor fires on the shape its writer actually publishes', () => {
  for (const { extractor, key, enveloped, payload, expectTheater, expectDetectedAt } of FIXTURES) {
    it(`${extractor.name} fires on a ${enveloped ? 'contract-mode' : 'legacy bare'} ${key}`, () => {
      const stored = enveloped ? seedEnvelope(payload) : payload;
      const signals = extractor({ [key]: asReadByTheSeeder(stored) });
      assert.ok(signals.length >= 1, `${extractor.name} produced no signal`);
      assert.ok(signals.every((s) => Number.isFinite(s.severityScore) && s.severityScore > 0));
      assert.ok(signals.every((s) => Number.isFinite(s.detectedAt) && s.detectedAt > 0));

      // Pinned rather than "non-empty": a theater that quietly collapses to
      // 'Global' is how the military-flight signal sat outside every composite,
      // and only an exact assertion catches that.
      assert.equal(signals[0].theater, expectTheater);

      // Only asserted where the extractor sources its stamp from the payload.
      // Without this, reverting to a field the writer never published still
      // passes: detectedAt just falls back to the run clock.
      if (expectDetectedAt) {
        assert.equal(signals[0].detectedAt, expectDetectedAt(payload),
          `${extractor.name} did not carry the timestamp its payload published`);
      }
      if (extractor === extractPhysicalPremiumRegimeTransition) {
        assert.equal(signals.length, 1, 'one stored regime transition must emit exactly one signal');
        assert.deepEqual({
          id: signals[0].id,
          type: signals[0].type,
          theater: signals[0].theater,
          severity: signals[0].severity,
          severityScore: signals[0].severityScore,
          detectedAt: signals[0].detectedAt,
        }, {
          id: payload.transitions[0].id,
          type: 'CROSS_SOURCE_SIGNAL_TYPE_PHYSICAL_PREMIUM_REGIME_TRANSITION',
          theater: 'Global Markets',
          severity: 'CROSS_SOURCE_SIGNAL_SEVERITY_MEDIUM',
          severityScore: 2,
          detectedAt: payload.transitions[0].detectedAt,
        });
      }
    });
  }

  // The bug itself, pinned: before the unwrap the extractors were handed the
  // envelope, and this is what that produced.
  for (const { extractor, key, enveloped, payload } of FIXTURES.filter((f) => f.enveloped)) {
    it(`${extractor.name} produces nothing from the raw envelope (the pre-fix shape)`, () => {
      void enveloped;
      assert.deepEqual(extractor({ [key]: seedEnvelope(payload) }), []);
    });
  }
});

it('physical premium transitions expire after the 48-hour emission cooldown', () => {
  const now = Date.now();
  const signals = extractPhysicalPremiumRegimeTransition({
    'market:physical-divergence:v1': {
      readings: freshPhysicalReadings(now),
      transitions: [{
        id: 'physical-premium:gold:normal-elevated:stale',
        metal: 'gold',
        fromRegime: 'normal',
        toRegime: 'elevated',
        detectedAt: now - 48 * HOUR,
      }],
    },
  });

  assert.deepEqual(signals, []);
});

it('rejects non-canonical physical premium transitions', () => {
  const now = Date.now();
  const base = {
    id: `physical-premium:gold:normal-elevated:${now}`,
    metal: 'gold',
    fromRegime: 'normal',
    toRegime: 'elevated',
    detectedAt: now,
    methodologyVersion: 'physical-divergence-v2',
  };
  for (const transition of [
    { ...base, fromRegime: '<script>' },
    { ...base, methodologyVersion: 'future-method' },
    { ...base, id: 'attacker-controlled' },
    {
      ...base,
      detectedAt: now + HOUR,
      id: `physical-premium:gold:normal-elevated:${now + HOUR}`,
    },
  ]) {
    assert.deepEqual(extractPhysicalPremiumRegimeTransition({
      'market:physical-divergence:v1': {
        readings: freshPhysicalReadings(now),
        transitions: [transition],
      },
    }), []);
  }
});

it('rejects a recent transition when the transitioning metal input clock is stale', () => {
  const readings = freshPhysicalReadings(now);
  readings[0].paperAsOf = new Date(now - 37 * HOUR).toISOString();
  assert.deepEqual(extractPhysicalPremiumRegimeTransition({
    'market:physical-divergence:v1': {
      readings,
      transitions: [{
        id: `physical-premium:gold:normal-elevated:${now - HOUR}`,
        metal: 'gold',
        fromRegime: 'normal',
        toRegime: 'elevated',
        detectedAt: now - HOUR,
        methodologyVersion: 'physical-divergence-v2',
      }],
    },
  }), []);
});

// #7425: transitions are per-metal. Silver still ramping (or failing independently)
// must not suppress a valid gold regime transition — the composite's all-or-nothing
// rule is a separate contract and must stay untouched.
it('still emits a gold transition when silver is insufficient_history', () => {
  const detectedAt = now - HOUR;
  const readings = freshPhysicalReadings(now);
  readings[1].state = 'insufficient_history';
  delete readings[1].physicalAsOf;
  delete readings[1].paperAsOf;
  delete readings[1].provenance;
  const [signal] = extractPhysicalPremiumRegimeTransition({
    'market:physical-divergence:v1': {
      readings,
      transitions: [{
        id: `physical-premium:gold:normal-elevated:${detectedAt}`,
        metal: 'gold',
        fromRegime: 'normal',
        toRegime: 'elevated',
        detectedAt,
        methodologyVersion: 'physical-divergence-v2',
      }],
    },
  });
  assert.equal(signal?.id, `physical-premium:gold:normal-elevated:${detectedAt}`);
  assert.equal(signal?.type, 'CROSS_SOURCE_SIGNAL_TYPE_PHYSICAL_PREMIUM_REGIME_TRANSITION');
});

it('does not emit transitions from missing or malformed input clocks', () => {
  const transition = {
    id: `physical-premium:gold:normal-elevated:${now - HOUR}`,
    metal: 'gold',
    fromRegime: 'normal',
    toRegime: 'elevated',
    detectedAt: now - HOUR,
    methodologyVersion: 'physical-divergence-v2',
  };
  for (const mutate of [
    (reading) => { reading.physicalAsOf = ''; },
    (reading) => { reading.physicalAsOf = '2026-02-31'; },
    (reading) => { reading.paperAsOf = 'not-an-instant'; },
    (reading) => { reading.provenance.fxAsOf = ''; },
  ]) {
    const readings = freshPhysicalReadings(now);
    mutate(readings[0]);
    assert.deepEqual(extractPhysicalPremiumRegimeTransition({
      'market:physical-divergence:v1': { readings, transitions: [transition] },
    }), []);
  }
});

it('fails closed when a divergence reading has an unknown state', () => {
  const readings = freshPhysicalReadings(now);
  readings[0].state = 'future_state';
  assert.throws(
    () => extractPhysicalPremiumRegimeTransition({
      'market:physical-divergence:v1': { readings, transitions: [] },
    }),
    /Unknown physical divergence state/,
  );
});

// #6448 requires an unknown state to surface rather than silently map to "normal". Publishing
// an aggregate that merely omits the physical signal is exactly that silent mapping: the
// consumer cannot tell "this source reported nothing" from "this build could not read it".
// A genuinely flaky extractor is still contained — see the warn path in the same catch.
it('fails the production aggregate when a present divergence reading has no known state', async () => {
  for (const state of ['future_state', undefined, null]) {
    const readings = freshPhysicalReadings(now);
    readings[0].state = state;
    await assert.rejects(
      aggregateCrossSourceSignals({
        readSourceData: async () => ({
          'market:physical-divergence:v1': { readings, transitions: [] },
          'seismology:earthquakes:v1': {
            earthquakes: [{
              id: 'kept-quake',
              place: '120km E of Honshu, Japan',
              magnitude: 7.2,
              occurredAt: now - HOUR,
            }],
          },
        }),
      }),
      /Unknown physical divergence state/,
    );
  }
});

it('pins every physical premium transition severity tier', () => {
  const expected = {
    normal: [1.5, 'CROSS_SOURCE_SIGNAL_SEVERITY_MEDIUM'],
    elevated: [2, 'CROSS_SOURCE_SIGNAL_SEVERITY_MEDIUM'],
    stressed: [3, 'CROSS_SOURCE_SIGNAL_SEVERITY_HIGH'],
    extreme: [4, 'CROSS_SOURCE_SIGNAL_SEVERITY_CRITICAL'],
  };
  for (const [toRegime, [severityScore, severity]] of Object.entries(expected)) {
    const detectedAt = now - HOUR;
    const fromRegime = toRegime === 'normal' ? 'elevated' : 'normal';
    const [signal] = extractPhysicalPremiumRegimeTransition({
      'market:physical-divergence:v1': {
        readings: freshPhysicalReadings(now),
        transitions: [{
          id: `physical-premium:gold:${fromRegime}-${toRegime}:${detectedAt}`,
          metal: 'gold',
          fromRegime,
          toRegime,
          detectedAt,
          methodologyVersion: 'physical-divergence-v2',
        }],
      },
    });
    assert.equal(signal.severityScore, severityScore);
    assert.equal(signal.severity, severity);
  }
});

describe('newly readable sources preserve semantics and time', () => {
  it('does not turn a high-probability ceasefire into forecast deterioration', () => {
    assert.deepEqual(extractForecastDeterioration({
      'forecast:predictions:v2': {
        predictions: [{
          id: 'ceasefire',
          title: 'Will the Sudan conflict reach a ceasefire by Q3?',
          region: 'Africa',
          probability: 0.85,
          trend: 'rising',
        }],
      },
    }), []);
  });

  it('still emits a high-probability failed ceasefire as deterioration', () => {
    const signals = extractForecastDeterioration({
      'forecast:predictions:v2': {
        predictions: [{
          id: 'ceasefire-failure',
          title: 'Will the Sudan ceasefire fail by Q3?',
          region: 'Africa',
          probability: 0.85,
          trend: 'rising',
        }],
      },
    });
    assert.equal(signals.length, 1);
  });

  it('does not invert renewed ceasefires or resumed peace talks', () => {
    for (const title of [
      'Will the ceasefire agreement be renewed?',
      'Will peace talks resume this quarter?',
    ]) {
      assert.deepEqual(extractForecastDeterioration({
        'forecast:predictions:v2': {
          predictions: [{ id: title, title, region: 'Africa', probability: 0.8 }],
        },
      }), []);
    }
  });

  it('does treat resumed hostilities as deterioration', () => {
    const signals = extractForecastDeterioration({
      'forecast:predictions:v2': {
        predictions: [{
          id: 'hostilities-resume',
          title: 'Will hostilities resume after the ceasefire?',
          region: 'Africa',
          probability: 0.8,
        }],
      },
    });
    assert.equal(signals.length, 1);
  });

  it('does not invert a forecast that renewed fighting will end', () => {
    assert.deepEqual(extractForecastDeterioration({
      'forecast:predictions:v2': {
        predictions: [{
          id: 'fighting-ends',
          title: 'Will renewed fighting end this month?',
          region: 'Africa',
          probability: 0.8,
        }],
      },
    }), []);
  });

  it('does not revive a week-old earthquake as a current critical signal', () => {
    assert.deepEqual(extractEarthquakeSignificant({
      'seismology:earthquakes:v1': {
        earthquakes: [{
          id: 'old-quake',
          place: 'Japan',
          magnitude: 7.2,
          occurredAt: now - 6 * 24 * HOUR,
        }],
      },
    }), []);
  });

  it('does not revive an outage that already ended', () => {
    assert.deepEqual(extractInfrastructureOutage({
      'infra:outages:v1': {
        outages: [{
          id: 'ended-outage',
          country: 'Iran',
          severity: 'OUTAGE_SEVERITY_TOTAL',
          detectedAt: now - 9 * 24 * HOUR,
          endedAt: now - 8 * 24 * HOUR,
        }],
      },
    }), []);
  });

  it('maps every military surge theater id to a composite-compatible theater', () => {
    const expected = {
      'iran-theater': 'Middle East',
      'taiwan-theater': 'East Asia',
      'baltic-theater': 'Eastern Europe',
      'blacksea-theater': 'Eastern Europe',
      'korea-theater': 'East Asia',
      'south-china-sea': 'East Asia',
      'east-med-theater': 'Middle East',
      'israel-gaza-theater': 'Middle East',
      'yemen-redsea-theater': 'Red Sea',
    };
    for (const [theaterId, theater] of Object.entries(expected)) {
      assert.equal(normalizeTheater(theaterId.replace(/-/g, ' ')), theater);
    }
  });

  it('ranks military surges before applying the three-signal cap', () => {
    const signals = extractMilitaryFlightSurge({
      'military:surges:stale:v1': {
        fetchedAt: now,
        surges: [
          { id: 'weak-1', theaterId: 'iran-theater', surgeType: 'fighter', surgeMultiple: 1.1, assessedAt: now },
          { id: 'weak-2', theaterId: 'taiwan-theater', surgeType: 'fighter', surgeMultiple: 1.2, assessedAt: now },
          { id: 'weak-3', theaterId: 'baltic-theater', surgeType: 'fighter', surgeMultiple: 1.3, assessedAt: now },
          { id: 'strong', theaterId: 'yemen-redsea-theater', surgeType: 'fighter', surgeMultiple: 2.0, assessedAt: now },
        ],
      },
    });
    assert.equal(signals.length, 3);
    assert.equal(signals[0].id, 'mil-surge:strong');
  });

  it('does not revive old wildfire or cyber records with the run clock', () => {
    const old = now - 20 * 24 * HOUR;
    assert.deepEqual(extractWildfireEscalation({
      'wildfire:fires:v1': {
        fireDetections: Array.from({ length: 5 }, (_, i) => ({
          id: `old-fire-${i}`,
          region: 'Ukraine',
          possibleExplosion: true,
          detectedAt: old,
        })),
      },
    }), []);
    assert.deepEqual(extractCyberEscalation({
      'cyber:threats-bootstrap:v2': {
        threats: [{
          id: 'old-ioc',
          country: 'Ukraine',
          severity: 'CRITICALITY_LEVEL_CRITICAL',
          firstSeenAt: old,
          lastSeenAt: old,
        }],
      },
    }), []);
  });

  it('does not treat travel advisories as kinetic OREF alerts', () => {
    assert.deepEqual(extractOrefAlertCluster({
      'intelligence:advisories-bootstrap:v1': {
        advisories: [{ country: 'Syria', level: 'do-not-travel' }],
      },
    }), []);
  });

  it('maps weather countries to canonical theaters and keeps the strongest two', () => {
    const signals = extractWeatherExtreme({
      'weather:alerts:v1': {
        alerts: [
          { id: 'nws-1', severity: 'Extreme', countryCode: 'US' },
          { id: 'swic-jp', severity: 'Extreme', countryCode: 'JP', source: 'swic' },
          ...Array.from({ length: 3 }, (_, index) => ({
            id: `swic-in-${index}`,
            severity: 'Extreme',
            countryCode: 'IN',
            source: 'swic',
          })),
          ...Array.from({ length: 5 }, (_, index) => ({
            id: `swic-kz-${index}`,
            severity: 'Extreme',
            countryCode: 'KZ',
            source: 'swic',
          })),
        ],
      },
    });

    assert.deepEqual(
      signals.map((signal) => signal.theater),
      ['Central Asia', 'South Asia'],
      'the cap must use canonical theaters and retain the highest alert counts',
    );
    assert.ok(signals[0].severityScore > signals[1].severityScore);
    assert.equal(signals.every((s) => s.type === 'CROSS_SOURCE_SIGNAL_TYPE_WEATHER_EXTREME'), true);
    assert.equal(signals.every((s) => s.id.startsWith('weather:')), true);
  });

  it('lets SWIC weather join other signal categories in the same canonical theater', () => {
    const [weather] = extractWeatherExtreme({
      'weather:alerts:v1': {
        alerts: [{ id: 'swic-in', severity: 'Extreme', countryCode: 'IN', source: 'swic' }],
      },
    });
    const composites = detectCompositeEscalation([
      weather,
      {
        id: 'forecast-south-asia',
        type: 'CROSS_SOURCE_SIGNAL_TYPE_FORECAST_DETERIORATION',
        theater: 'South Asia',
        severityScore: 2,
      },
      {
        id: 'unrest-south-asia',
        type: 'CROSS_SOURCE_SIGNAL_TYPE_UNREST_SURGE',
        theater: 'South Asia',
        severityScore: 2,
      },
    ]);

    assert.equal(weather.theater, 'South Asia');
    assert.equal(composites.length, 1);
    assert.equal(composites[0].theater, 'South Asia');
  });
});

describe('extractor registry stays covered', () => {
  it('every registered extractor has a fixture', () => {
    const covered = new Set(FIXTURES.map((f) => f.extractor));
    const uncovered = EXTRACTORS.filter((e) => !covered.has(e)).map((e) => e.name);
    assert.deepEqual(uncovered, []);
  });

  it('every fixture key is registered in SOURCE_KEYS', () => {
    const unregistered = FIXTURES.map((f) => f.key).filter((key) => !SOURCE_KEYS.includes(key));
    assert.deepEqual(unregistered, []);
  });

  it('the media-tone fallback key is gone now that the fallback is gone', () => {
    assert.equal(SOURCE_KEYS.includes('intelligence:gdelt-intel:v1'), false);
  });
});

describe('extractDisplacementSurge ignores annual stocks', () => {
  // displacement:summary:v1:<year> publishes summary.countries[] — an annual
  // UNHCR stock with no flow, delta or trend field (seed-displacement-summary.mjs:175).
  // Only operational arrivals can trigger this signal. See #5870.
  it('emits nothing for a realistic annual stock payload', () => {
    const payload = {
      summary: {
        year: 2026,
        globalTotals: { refugees: 43_000_000, asylumSeekers: 6_900_000, idps: 68_000_000, stateless: 4_400_000, total: 122_300_000 },
        countries: [{ code: 'SYR', name: 'Syria', refugees: 6_400_000, idps: 7_200_000, totalDisplaced: 13_600_000 }],
        topFlows: [],
      },
    };
    assert.deepEqual(extractDisplacementSurge({
      [`displacement:summary:v1:${new Date().getUTCFullYear()}`]: asReadByTheSeeder(seedEnvelope(payload)),
    }), []);
  });
});

describe('IDMC internal displacement surges', () => {
  const country = (overrides) => ({
    countryCode: 'PHL', countryName: 'Philippines', displaced30d: 759032, latestDisplacementDate: '2026-10-01',
    baselineMonthly: 189566, surge: true, ...overrides,
  });
  const read = (countries) => extractInternalDisplacementSurge({ 'displacement:idmc-idu:v1': { countries } });

  it('names the lag, the 30-day total and the multiple of the usual month', () => {
    const [signal] = read([country({})]);
    assert.equal(signal.id, 'displacement-idu:PHL');
    assert.equal(signal.type, 'CROSS_SOURCE_SIGNAL_TYPE_DISPLACEMENT_SURGE');
    assert.equal(signal.summary, 'Philippines: 759,032 people displaced inside the country in 30 days (4.0x its monthly average), latest 2026-10-01 (IDMC, published with a lag of weeks)');
    assert.equal('displaced30d' in signal, false, 'the sort field never reaches the published signal');
  });

  it('stays silent for non-surges, unknown codes, small totals and undated or future rows', () => {
    for (const patch of [{ surge: false }, { countryCode: 'XXX' }, { displaced30d: 4999 }, { latestDisplacementDate: '' }, { latestDisplacementDate: '2999-01-01' }]) {
      assert.deepEqual(read([country(patch)]), [], JSON.stringify(patch));
    }
    assert.deepEqual(extractInternalDisplacementSurge({}), []);
  });

  it('stamps detectedAt at UTC midnight of a real latest date, including a leap day', () => {
    for (const latestDisplacementDate of ['2026-02-28', '2024-02-29']) {
      const [signal] = read([country({ latestDisplacementDate })]);
      assert.equal(signal.detectedAt, Date.parse(`${latestDisplacementDate}T00:00:00.000Z`));
      assert.match(signal.summary, new RegExp(`latest ${latestDisplacementDate} \\(IDMC`));
    }
  });

  it('stays silent when the latest date is not a real calendar day', () => {
    for (const latestDisplacementDate of ['2026-02-30', '2025-02-29', '2026-04-31', '2026-13-01']) {
      assert.deepEqual(read([country({ latestDisplacementDate })]), [], latestDisplacementDate);
    }
  });

  it('keeps the five largest surges', () => {
    const codes = ['PHL', 'ETH', 'VNM', 'CMR', 'THA', 'GHA'];
    const signals = read(codes.map((code, i) => country({ countryCode: code, countryName: code, displaced30d: 10_000 * (i + 1) })));
    assert.deepEqual(signals.map((s) => s.id), ['GHA', 'THA', 'CMR', 'VNM', 'ETH'].map((c) => `displacement-idu:${c}`));
  });

  it('runs on every aggregation and reads the IDMC key', () => {
    assert.ok(EXTRACTORS.includes(extractInternalDisplacementSurge));
    assert.ok(SOURCE_KEYS.includes('displacement:idmc-idu:v1'));
  });
});

describe('operational cross-border arrival surges', () => {
  it('fires for a fresh source-confirmed arrival surge and stays silent for flat, stale, stock and encounter data', () => {
    const asOf = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const route = { id: 'english-channel', name: 'Channel', kind: 'arrival', countryCode: 'GB', asOf, surge: true, last7Days: 7000 };
    const data = { 'displacement:border-uk:v1': { routes: [route] } };
    const signals = extractDisplacementSurge(data);
    assert.equal(signals.length, 1);
    assert.equal(signals[0].type, 'CROSS_SOURCE_SIGNAL_TYPE_DISPLACEMENT_SURGE');
    assert.equal(signals[0].detectedAt, Date.parse(asOf));
    assert.ok(Number.isFinite(signals[0].severityScore));
    assert.match(signals[0].summary, /7,000 arrivals/);
    for (const patch of [{ surge: false }, { kind: 'encounter' }, { kind: 'outflow' }, { asOf: '2020-01-01' }]) {
      assert.deepEqual(extractDisplacementSurge({ 'displacement:border-uk:v1': { routes: [{ ...route, ...patch }] } }), []);
    }
  });
});

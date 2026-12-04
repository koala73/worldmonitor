import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { __testing__ } from '../api/health.js';
import { assessFunnelDiversity, buildFunnelHealthMeta } from '../scripts/_forecast-funnel.mjs';

describe('forecast resolution health registration', () => {
  it('pairs probability trail and archive keys with their producer clocks', () => {
    for (const [name, key, meta, minutes] of [
      ['forecastProbabilityTrail', 'forecast:probability-trail:v1', 'seed-meta:forecast:probability-trail', 150],
      ['forecastArchive', 'forecast:archive:v1', 'seed-meta:forecast:archive', 2160],
    ]) {
      assert.equal(__testing__.STANDALONE_KEYS[name], key);
      const activationKey = `seed-activated:${key.replace(/:v1$/, '')}`;
      assert.deepEqual(__testing__.SEED_META[name], { key: meta, maxStaleMin: minutes, activationKey,
        cutover: { mode: 'activation-marker', fromKey: null, issue: 9353, activationKey } });
    }
  });
  it('absorbs one hourly run killed by a deploy, and alarms after two', () => {
    // seed-forecasts runs at minute 0 every hour. A deploy that replaces the
    // service mid-run (SIGTERM 30 s in, on 2026-12-02 and 12-03) leaves about
    // two hours between successful writes, which a 90 min budget always paged.
    const now = Date.parse('2026-12-03T04:00:00Z');
    for (const name of ['forecasts', 'forecastsBootstrap', 'forecastProbabilityTrail']) {
      const key = __testing__.STANDALONE_KEYS[name] ?? __testing__.BOOTSTRAP_KEYS[name];
      const classify = ageMinutes => __testing__.classifyKey(name, key, { allowOnDemand: true }, {
        keyStrens: new Map([[key, 100]]), keyErrors: new Map(), keyMetaErrors: new Map(), now,
        activationStates: new Map([[name, true]]),
        keyMetaValues: new Map([[__testing__.SEED_META[name].key, JSON.stringify({
          fetchedAt: now - ageMinutes * 60_000, recordCount: 10, status: 'ok',
        })]]),
      }).status;
      assert.equal(classify(125), 'OK', `${name} after one killed run`);
      assert.equal(classify(151), 'STALE_SEED', `${name} after two missed runs`);
    }
  });
  it('activates the new probes once and distinguishes an empty archive from missing data', () => {
    const now = Date.parse('2026-10-18T00:00:00Z');
    const classify = (name, present, active, ageMinutes = 1) => __testing__.classifyKey(name,
      __testing__.STANDALONE_KEYS[name], { allowOnDemand: true }, {
        keyStrens: new Map(present ? [[__testing__.STANDALONE_KEYS[name], 100]] : []),
        keyErrors: new Map(), keyMetaErrors: new Map(), now,
        activationStates: new Map([[name, active]]),
        keyMetaValues: new Map(present ? [[__testing__.SEED_META[name].key, JSON.stringify({
          fetchedAt: now - ageMinutes * 60_000, recordCount: 0, status: 'ok',
        })]] : []),
      });
    for (const name of ['forecastProbabilityTrail', 'forecastArchive']) {
      assert.equal(__testing__.ACTIVATION_MARKERS[name], __testing__.SEED_META[name].activationKey);
      assert.equal(classify(name, false, false).status, 'EMPTY_ON_DEMAND');
      assert.equal(classify(name, false, true).status, 'EMPTY');
    }
    assert.equal(classify('forecastArchive', true, true).status, 'OK');
    assert.equal(classify('forecastArchive', true, true, 2161).status, 'STALE_SEED');
  });
  it('classifies the resolution ledger and scorecard as standalone health checks', () => {
    assert.equal(__testing__.STANDALONE_KEYS.forecastResolutions, 'forecast:resolutions:v1');
    assert.equal(__testing__.STANDALONE_KEYS.forecastScorecard, 'forecast:scorecard:v1');
    assert.equal(__testing__.SEED_META.forecastResolutions.key, 'seed-meta:forecast:resolutions');
    assert.equal(__testing__.SEED_META.forecastScorecard.key, 'seed-meta:forecast:scorecard');
  });

  it('registers the prediction-market settlement feed seed-meta (#5525)', () => {
    // The settlement feed is written every resolver run by updateMarketSettlements;
    // without health registration a broken venue path only surfaces as 14d-late VOIDs.
    assert.equal(__testing__.SEED_META.forecastMarketsResolution.key, 'seed-meta:prediction:markets-resolution');
    assert.equal(__testing__.SEED_META.forecastMarketsResolution.maxStaleMin, 2160);
  });

  it('registers the funnel-diversity guardrail (#5233) as a standalone health check', () => {
    // data key + companion seed-meta must stay paired: seed-meta freshness is
    // what reports a generator that stopped writing.
    assert.equal(__testing__.STANDALONE_KEYS.forecastFunnel, 'forecast:funnel:health:v1');
    assert.equal(__testing__.SEED_META.forecastFunnel.key, 'seed-meta:forecast:funnel:health:v1');
    // absent-key window (before the first generator run ships it) must be
    // tolerated as warn, never a hard EMPTY crit.
    assert.ok(__testing__.EMPTY_DATA_OK_KEYS.has('forecastFunnel'));
  });

  it('keeps forecast input feeds visible in strict health monitoring', () => {
    assert.equal(__testing__.STANDALONE_KEYS.temporalAnomalies, 'temporal:anomalies:v1');
    assert.equal(__testing__.SEED_META.temporalAnomalies.key, 'seed-meta:temporal:anomalies');
    assert.equal(__testing__.SEED_META.temporalAnomalies.maxStaleMin, 45);
    assert.equal(__testing__.STANDALONE_KEYS.acledIntel, 'conflict:acled:v1:all:0:0');
    assert.equal(__testing__.SEED_META.acledIntel.key, 'seed-meta:conflict:acled-intel');
    assert.equal(__testing__.SEED_META.acledIntel.maxStaleMin, 38);
    assert.equal(__testing__.BOOTSTRAP_KEYS.fredBatch, 'economic:fred:v1:FEDFUNDS:0');

    const forecastFredInputs = {
      forecastFredWalcl: 'economic:fred:v1:WALCL:0',
      forecastFredT10y2y: 'economic:fred:v1:T10Y2Y:0',
      forecastFredUnrate: 'economic:fred:v1:UNRATE:0',
      forecastFredCpiaucsl: 'economic:fred:v1:CPIAUCSL:0',
      forecastFredDgs10: 'economic:fred:v1:DGS10:0',
      forecastFredVixcls: 'economic:fred:v1:VIXCLS:0',
      forecastFredGdp: 'economic:fred:v1:GDP:0',
      forecastFredM2sl: 'economic:fred:v1:M2SL:0',
      forecastFredDcoilwtico: 'economic:fred:v1:DCOILWTICO:0',
    };

    for (const [name, dataKey] of Object.entries(forecastFredInputs)) {
      assert.equal(__testing__.STANDALONE_KEYS[name], dataKey, `${name} data key`);
      assert.equal(__testing__.SEED_META[name]?.key, `seed-meta:${dataKey}`, `${name} seed-meta key`);
      assert.equal(__testing__.SEED_META[name]?.maxStaleMin, 1500, `${name} maxStaleMin`);
    }
  });

  it('treats a missing ACLED/GDELT conflict feed as a strict health problem', () => {
    const entry = __testing__.classifyKey(
      'acledIntel',
      __testing__.STANDALONE_KEYS.acledIntel,
      { allowOnDemand: true },
      {
        keyStrens: new Map(),
        keyErrors: new Map(),
        keyMetaValues: new Map(),
        keyMetaErrors: new Map(),
        now: 1_700_000_000_000,
      },
    );

    assert.equal(entry.status, 'EMPTY');
  });

  it('treats a missing temporal-anomalies forecast feed as a strict health problem', () => {
    const entry = __testing__.classifyKey(
      'temporalAnomalies',
      __testing__.STANDALONE_KEYS.temporalAnomalies,
      { allowOnDemand: true },
      {
        keyStrens: new Map(),
        keyErrors: new Map(),
        keyMetaValues: new Map(),
        keyMetaErrors: new Map(),
        now: 1_700_000_000_000,
      },
    );

    assert.equal(entry.status, 'EMPTY');
  });

  it('treats a freshly computed zero-anomaly snapshot as healthy coverage', () => {
    const now = 1_700_000_000_000;
    const entry = __testing__.classifyKey(
      'temporalAnomalies',
      __testing__.STANDALONE_KEYS.temporalAnomalies,
      { allowOnDemand: true },
      {
        keyStrens: new Map([[__testing__.STANDALONE_KEYS.temporalAnomalies, 96]]),
        keyErrors: new Map(),
        keyMetaValues: new Map([[
          'seed-meta:temporal:anomalies',
          JSON.stringify({ fetchedAt: now - 60_000, recordCount: 2 }),
        ]]),
        keyMetaErrors: new Map(),
        now,
      },
    );

    assert.equal(entry.status, 'OK');
  });
});

// The load-bearing claims of the funnel guardrail (#5233) driven through
// classifyKey — not just constant presence — so a future refactor of the
// EMPTY_DATA_OK_KEYS / seedError paths can't silently regress them.
describe('funnel-diversity guardrail health classification', () => {
  const NOW = 1_700_000_000_000;
  const DATA_KEY = 'forecast:funnel:health:v1';
  const META_KEY = 'seed-meta:forecast:funnel:health:v1';

  function classify(ctxOverrides) {
    return __testing__.classifyKey('forecastFunnel', DATA_KEY, { allowOnDemand: true }, {
      keyStrens: new Map(),
      keyErrors: new Map(),
      keyMetaValues: new Map(),
      keyMetaErrors: new Map(),
      now: NOW,
      ...ctxOverrides,
    });
  }

  it('reports a run that published a collapsed funnel as OK (#8990)', () => {
    // The generator ran, so health stays OK; the collapse is output quality.
    const assessment = assessFunnelDiversity(['market', 'supply_chain'].map((domain) => ({ domain })));
    assert.equal(assessment.collapsed, true);
    const entry = classify({
      keyStrens: new Map([[DATA_KEY, 120]]),
      keyMetaValues: new Map([[META_KEY, JSON.stringify(buildFunnelHealthMeta(assessment, NOW - 60_000))]]),
    });
    assert.equal(entry.status, 'OK');
  });

  it('tolerates the absent-key window (before the cron ships it) as warn, never a crit EMPTY', () => {
    const entry = classify({}); // no data, no meta
    assert.notEqual(__testing__.STATUS_COUNTS[entry.status], 'crit');
    assert.equal(entry.status, 'STALE_SEED');
  });

  it('reports a fresh, diverse funnel as OK', () => {
    const entry = classify({
      keyStrens: new Map([[DATA_KEY, 120]]),
      keyMetaValues: new Map([[META_KEY, JSON.stringify({
        fetchedAt: NOW - 60_000, recordCount: 6, status: 'ok',
      })]]),
    });
    assert.equal(entry.status, 'OK');
  });

  it('does not false-crit an empty (recordCount 0) run while the seed is fresh', () => {
    const entry = classify({
      keyStrens: new Map([[DATA_KEY, 40]]),
      keyMetaValues: new Map([[META_KEY, JSON.stringify({
        fetchedAt: NOW - 60_000, recordCount: 0, status: 'ok',
      })]]),
    });
    assert.notEqual(__testing__.STATUS_COUNTS[entry.status], 'crit');
  });
});

describe('judged lane health classification (#8877)', () => {
  const key = 'forecast:resolutions:v1';
  const metaKey = 'seed-meta:forecast:resolutions';
  const now = 1_790_000_000_000;
  for (const [producerStatus, expected] of [['error', 'SEED_ERROR'], ['ok', 'OK']]) {
    it(`classifies a ${producerStatus} lane through the normal health monitor`, () => {
      assert.equal(__testing__.STANDALONE_KEYS.forecastResolutions, key);
      assert.equal(__testing__.SEED_META.forecastResolutions.key, metaKey);
      const entry = __testing__.classifyKey('forecastResolutions', key, { allowOnDemand: true }, {
        keyStrens: new Map([[key, 200]]), keyErrors: new Map(), keyMetaErrors: new Map(), now,
        keyMetaValues: new Map([[metaKey, JSON.stringify({
          fetchedAt: now, recordCount: 1, status: producerStatus,
          reasons: producerStatus === 'error' ? ['coverage_unverified_with_overdue_entries'] : [],
        })]]),
      });
      assert.equal(entry.status, expected);
    });
  }
});

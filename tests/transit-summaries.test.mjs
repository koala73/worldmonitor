import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { detectTrafficAnomaly, THREAT_LEVEL } from '../server/worldmonitor/supply-chain/v1/_scoring.mjs';
import { summarizePortwatchHistory } from '../shared/chokepoint-traffic-anomaly.js';
import {
  CANONICAL_CHOKEPOINTS,
  corridorRiskNameToId,
} from '../server/worldmonitor/supply-chain/v1/_chokepoint-ids.ts';
import { CHOKEPOINTS } from '../server/worldmonitor/supply-chain/v1/get-chokepoint-status.ts';
import { CHOKEPOINT_THREAT_LEVELS } from '../shared/chokepoint-threat-levels.js';
import { readTransitWindow } from '../shared/chokepoint-transit-window.js';

function transitStore() {
  const rows = new Map();
  return async (_script, _keys, [now, window, _ttl, batch]) => {
    for (const event of JSON.parse(batch)) rows.set(JSON.stringify(event), event[3]);
    return [...rows].filter(([, ts]) => ts > now - window && ts <= now)
      .sort((a, b) => a[1] - b[1]).map(([member]) => member);
  };
}
import { CORRIDOR_RISK_NAME_MAP, deriveCorridorRiskLevel } from '../shared/corridor-risk.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');
const relaySrc = readFileSync(resolve(root, 'scripts/ais-relay.cjs'), 'utf-8');
const handlerSrc = readFileSync(resolve(root, 'server/worldmonitor/supply-chain/v1/get-chokepoint-status.ts'), 'utf-8');

function makeDays(count, dailyTotal, startOffset) {
  const days = [];
  for (let i = 0; i < count; i++) {
    const d = new Date(Date.now() - (startOffset + i) * 86400000);
    days.push({
      date: d.toISOString().slice(0, 10),
      tanker: 0,
      cargo: dailyTotal,
      other: 0,
      total: dailyTotal,
    });
  }
  return days;
}

// ---------------------------------------------------------------------------
// 1. seedTransitSummaries relay source analysis
// ---------------------------------------------------------------------------
describe('seedTransitSummaries (relay)', () => {
  // The source-shape assertions that used to sit here were superseded by the
  // behavioural harness below, which runs the real seedTransitSummaries body
  // and asserts on the writes it produces. Per this suite's own note, those
  // regexes stayed green through the 2026-07 incident where the scheduler was
  // wired correctly and never populated Redis.


  it('is triggered after CorridorRisk seed completes', () => {
    const corridorBlock = relaySrc.match(/\[CorridorRisk\] Seeded[\s\S]{0,200}seedTransitSummaries/);
    assert.ok(corridorBlock, 'seedTransitSummaries should be called after CorridorRisk seed');
  });

  it('keeps the key TTL at least 6 seed intervals long (survives missed pings)', () => {
    // Evaluate both constants rather than pinning their digits: the invariant
    // is the RELATIONSHIP between them, so re-cadencing the loop without
    // lengthening the TTL is what has to fail. A `[3-9]\d{3}` style regex
    // passes for any four-digit TTL no matter what the interval became.
    const evalConst = (name) => {
      const m = relaySrc.match(new RegExp(`const ${name} = ([^;]+);`));
      assert.ok(m, `${name} not found in relay source`);
      return Number(new Function(`return (${m[1]})`)());
    };
    const intervalMs = evalConst('TRANSIT_SUMMARY_INTERVAL_MS');
    const ttlSeconds = evalConst('TRANSIT_SUMMARY_TTL');

    assert.ok(Number.isFinite(intervalMs) && intervalMs > 0, 'interval must be a positive number');
    assert.ok(
      ttlSeconds * 1000 >= intervalMs * 6,
      `TTL ${ttlSeconds}s must cover 6 intervals of ${intervalMs / 1000}s`,
    );
  });

  it('empty-portwatch early return is non-silent (logs key + reason, not a bare `return;`)', () => {
    // Regression guard for the 2026-07 incident: this early return fired on
    // every 10-min tick for 4d20h with zero log output (UPSTASH_ENABLED was
    // false in-container), so the dead scheduler was invisible until a live
    // audit caught it via the never-populated Redis key. A bare early
    // `return;` here must never come back.
    const fnBody = relaySrc.match(/async function seedTransitSummaries\(\)\s*\{([\s\S]*?)\n\}/)?.[1] || '';
    assert.doesNotMatch(fnBody, /length === 0\) return;/);
    assert.match(fnBody, /console\.warn\(`\[TransitSummary\] Skipped — \$\{PORTWATCH_REDIS_KEY\}/);
    // The logged reason must distinguish "Upstash disabled" from "read
    // failed" from "key genuinely empty" — three different root causes that
    // all look identical from the caller's perspective otherwise.
    assert.match(fnBody, /!UPSTASH_ENABLED/);
    assert.match(fnBody, /pwFailureReason/);
  });

  // ---------------------------------------------------------------------------
  // Behavioral seeding — runs the real seedTransitSummaries body (extracted
  // from source, not reimplemented) in a sandbox with mocked
  // envelopeRead/envelopeWrite/upstashSet. No network, no real Upstash. The
  // regex assertions above only prove the source SHAPE is wired correctly —
  // they still pass even if the scheduler silently never populates Redis
  // (the exact 2026-07 incident class). These tests actually invoke the
  // function and assert on the writes it produces.
  // ---------------------------------------------------------------------------

  function extractConstLine(name) {
    const m = relaySrc.match(new RegExp(`const ${name} = [^;]+;`));
    assert.ok(m, `${name} definition not found in relaySrc`);
    return m[0];
  }

  function extractObjectConst(name) {
    const m = relaySrc.match(new RegExp(`const ${name} = \\{[\\s\\S]*?\\n\\};`));
    assert.ok(m, `${name} definition not found in relaySrc`);
    return m[0];
  }

  const seedFnBody = relaySrc.match(/async function seedTransitSummaries\(\)\s*\{([\s\S]*?)\n\}/)?.[1];
  assert.ok(seedFnBody, 'seedTransitSummaries body not found');

  // Assembled in dependency order from real extracted source snippets, not
  // hand-copied literals — a future rename/edit in ais-relay.cjs breaks this
  // extraction (loud) instead of silently testing stale duplicated code.
  //
  // `detectTrafficAnomaly`, `summarizePortwatchHistory` and
  // `CHOKEPOINT_THREAT_LEVELS` are injected as the real imported modules rather
  // than sliced out of the relay: the relay requires them from shared/, so
  // there is nothing to extract and nothing to hold in sync.
  const seedHarnessSrc = [
    extractConstLine('PORTWATCH_REDIS_KEY'),
    extractConstLine('CORRIDOR_RISK_REDIS_KEY'),
    extractConstLine('TRANSIT_SUMMARY_REDIS_KEY'),
    extractConstLine('TRANSIT_SUMMARY_HISTORY_KEY_PREFIX'),
    extractConstLine('TRANSIT_SUMMARY_TTL'),
    extractConstLine('TRANSIT_WINDOW_MS'),
    extractObjectConst('RELAY_NAME_TO_ID'),
    'let latestCorridorRiskData = null;',
    `async function seedTransitSummaries() {${seedFnBody}\n}`,
    'return seedTransitSummaries;',
  ].join('\n');

  // The sibling writer. Both seeders read the SAME chokepointCrossings map and
  // both ship inside one get-chokepoint-status bundle, so they must agree on
  // whether today's counts exist. Extracted the same way as the harness above.
  const transitsFnBody = relaySrc.match(/async function seedChokepointTransits\(\)\s*\{([\s\S]*?)\n\}/)?.[1];
  assert.ok(transitsFnBody, 'seedChokepointTransits body not found');

  function extractArrayConst(name) {
    const m = relaySrc.match(new RegExp(`const ${name} = \\[[\\s\\S]*?\\n\\];`));
    assert.ok(m, `${name} definition not found in relaySrc`);
    return m[0];
  }

  const transitsHarnessSrc = [
    extractArrayConst('CHOKEPOINTS'),
    extractObjectConst('RELAY_NAME_TO_ID'),
    extractConstLine('TRANSIT_WINDOW_MS'),
    extractConstLine('CHOKEPOINT_TRANSIT_KEY'),
    extractConstLine('CHOKEPOINT_TRANSIT_TTL'),
    `async function seedChokepointTransits() {${transitsFnBody}\n}`,
    'return seedChokepointTransits;',
  ].join('\n');

  // Evaluated once in test scope so the cross-writer invariant below can walk
  // the real relay-name -> canonical-id mapping rather than a hand-copied list.
  // eslint-disable-next-line no-new-func
  const RELAY_NAME_TO_ID = new Function(
    `${extractObjectConst('RELAY_NAME_TO_ID')}\nreturn RELAY_NAME_TO_ID;`,
  )();

  function buildSeedChokepointTransits({
    envelopeWrite,
    // The relay's upstashSet resolves true on OK and false on failure.
    upstashSet = async () => true,
    chokepointCrossings = new Map(),
    log = () => {},
    upstashEval = transitStore(),
    transitTracker = { flush: async () => new Set() },
  }) {
    // eslint-disable-next-line no-new-func
    const factory = new Function(
      'envelopeWrite', 'upstashSet', 'console', 'chokepointCrossings', 'readTransitWindow', 'upstashEval', 'transitTracker',
      transitsHarnessSrc,
    );
    return factory(envelopeWrite, upstashSet, { log, warn: () => {} }, chokepointCrossings, readTransitWindow, upstashEval, transitTracker);
  }

  // Fresh sandbox per call — `latestCorridorRiskData` resets like a cold
  // relay restart instead of leaking state between tests.
  function buildSeedTransitSummaries({
    envelopeRead,
    envelopeWrite,
    upstashSet,
    upstashEnabled = true,
    warn = () => {},
    log = () => {},
    chokepointCrossings = new Map(),
    upstashEval = transitStore(),
    transitTracker = { flush: async () => new Set() },
  }) {
    // eslint-disable-next-line no-new-func
    const factory = new Function(
      'envelopeRead', 'envelopeWrite', 'upstashSet', 'console', 'UPSTASH_ENABLED', 'chokepointCrossings',
      'detectTrafficAnomaly', 'summarizePortwatchHistory', 'CHOKEPOINT_THREAT_LEVELS', 'readTransitWindow', 'upstashEval', 'transitTracker',
      seedHarnessSrc,
    );
    return factory(
      envelopeRead, envelopeWrite, upstashSet, { warn, log }, upstashEnabled, chokepointCrossings,
      detectTrafficAnomaly, summarizePortwatchHistory, CHOKEPOINT_THREAT_LEVELS, readTransitWindow, upstashEval, transitTracker,
    );
  }

  const ALL_CANONICAL_IDS = [
    'suez', 'malacca_strait', 'hormuz_strait', 'bab_el_mandeb', 'panama',
    'taiwan_strait', 'cape_of_good_hope', 'gibraltar', 'bosphorus',
    'korea_strait', 'dover_strait', 'kerch_strait', 'lombok_strait',
  ];

  it('the AIS publisher keeps last-good counts when pending gate observations cannot persist', async () => {
    const writes = [];
    const deps = {
      envelopeRead: async () => ({ hormuz_strait: { history: [] } }),
      envelopeWrite: async (...args) => { writes.push(args); return true; },
      upstashSet: async (...args) => { writes.push(args); return true; },
      transitTracker: { flush: async () => { throw new Error('gate storage unavailable'); } },
    };
    await assert.rejects(buildSeedChokepointTransits(deps)(), /gate storage unavailable/);
    assert.deepEqual(writes, []);
  });

  it('capacity loss suppresses only the affected waterway in both publishers', async () => {
    const now = Date.now();
    const writes = new Map();
    const deps = {
      envelopeRead: async () => ({ hormuz_strait: { history: [] }, suez: { history: [] } }),
      envelopeWrite: async (key, value) => { writes.set(key, value); return true; },
      upstashSet: async (key, value) => { writes.set(key, value); return true; },
      transitTracker: { flush: async () => new Set(['Strait of Hormuz']) },
      chokepointCrossings: new Map([
        ['Strait of Hormuz', [{ mmsi: '1', type: 'tanker', ts: now - 1000 }]],
        ['Suez Canal', [{ mmsi: '2', type: 'cargo', ts: now - 1000 }]],
      ]),
    };
    await buildSeedChokepointTransits(deps)();
    await buildSeedTransitSummaries(deps)();
    const transits = writes.get('supply_chain:chokepoint_transits:v1').transits;
    assert.equal(transits['Strait of Hormuz'].available, false);
    assert.equal(transits['Suez Canal'].total, 1);
    const summaries = writes.get('supply_chain:transit-summaries:v1').summaries;
    assert.equal(summaries.hormuz_strait.todayTotal, null);
    assert.equal(summaries.suez.todayTotal, 1);
    assert.ok(writes.get('seed-meta:supply_chain:chokepoint_transits').transitCoverage.missing.includes('hormuz_strait'));
  });

  it('both publishers recover counts after restart and health counts only measured canonical waterways', async () => {
    const upstashEval = transitStore();
    const now = Date.now();
    const crossings = new Map([
      ['Strait of Hormuz', [{ mmsi: '111111111', type: 'tanker', ts: now - 1000 }]],
      ['Black Sea', [{ mmsi: '222222222', type: 'cargo', ts: now - 1000 }]],
    ]);
    const writes = new Map();
    const envelopeWrite = async (key, data) => { writes.set(key, data); return true; };
    const upstashSet = async (key, data) => { writes.set(key, data); return true; };
    await buildSeedChokepointTransits({ envelopeWrite, upstashSet, upstashEval, chokepointCrossings: crossings })();
    await buildSeedChokepointTransits({ envelopeWrite, upstashSet, upstashEval })();
    await buildSeedTransitSummaries({
      envelopeRead: async key => key === 'supply_chain:portwatch:v1' ? { hormuz_strait: { history: [] } } : null,
      envelopeWrite, upstashSet, upstashEval,
    })();
    assert.equal(writes.get('supply_chain:transit-summaries:v1').summaries.hormuz_strait.todayTotal, 1);
    assert.equal(writes.get('supply_chain:chokepoint_transits:v1').transits['Strait of Hormuz'].total, 1);
    const meta = writes.get('seed-meta:supply_chain:chokepoint_transits');
    assert.equal(meta.recordCount, 1, 'the Black Sea area is not one of the 13 canonical waterways');
    assert.equal(meta.transitCoverage.total, 13);
    assert.equal(meta.transitCoverage.missing.length, 12);
    assert.ok(!meta.transitCoverage.missing.includes('hormuz_strait'));
  });

  it('the AIS publisher keeps last-good counts when the durable window cannot be read', async () => {
    const envelopeWrite = async () => assert.fail('must not publish without durable history');
    const upstashSet = async () => assert.fail('must not refresh metadata');
    const upstashEval = async () => null;
    await assert.rejects(buildSeedChokepointTransits({ envelopeWrite, upstashSet, upstashEval })(), /transit window/);
  });

  for (const [failure, deps] of Object.entries({
    'tracker flush fails': { transitTracker: { flush: async () => { throw new Error('gate storage unavailable'); } } },
    'window read fails': { upstashEval: async () => null },
  })) {
    it(`publishes PortWatch history and counts with unavailable AIS counts when the ${failure}`, async () => {
      const history = makeDays(7, 120, 0);
      const writes = new Map();
      await buildSeedTransitSummaries({
        envelopeRead: async key => key === 'supply_chain:portwatch:v1' ? { suez: { history } } : null,
        envelopeWrite: async (key, value) => { writes.set(key, value); return true; },
        upstashSet: async (key, value) => { writes.set(key, value); return true; },
        ...deps,
      })();
      const { summaries } = writes.get('supply_chain:transit-summaries:v1');
      assert.equal(summaries.suez.dataAvailable, true);
      assert.equal(summaries.suez.officialLatestTotal, 120);
      assert.equal(summaries.suez.officialLatestDate, history[0].date);
      for (const summary of Object.values(summaries)) {
        for (const field of ['todayTotal', 'todayTanker', 'todayCargo', 'todayOther']) assert.equal(summary[field], null);
      }
      assert.deepEqual(writes.get('supply_chain:transit-summaries:history:v1:suez').history, history);
      assert.equal(writes.get('seed-meta:supply_chain:transit-summaries').recordCount, 1);
    });
  }

  it('populated portwatch actually produces the compact summary key, all 13 per-id history keys, and a seed-meta write', async () => {
    const fakePortwatch = {
      suez: { history: makeDays(40, 120, 0), wowChangePct: 4.2 },
      hormuz_strait: { history: makeDays(3, 10, 0), wowChangePct: -1 },
    };
    const writes = [];
    const metaWrites = [];
    const warnings = [];
    const seed = buildSeedTransitSummaries({
      envelopeRead: async key => (key === 'supply_chain:portwatch:v1' ? fakePortwatch : null),
      envelopeWrite: async (key, data, ttlSeconds, meta) => { writes.push({ key, data, ttlSeconds, meta }); return true; },
      upstashSet: async (key, data, ttlSeconds) => { metaWrites.push({ key, data, ttlSeconds }); },
      warn: msg => warnings.push(msg),
    });

    await seed();

    const summaryWrites = writes.filter(w => w.key === 'supply_chain:transit-summaries:v1');
    assert.equal(summaryWrites.length, 1, 'expected exactly one write to the compact summary key');
    const { summaries } = summaryWrites[0].data;
    assert.deepEqual(Object.keys(summaries).sort(), [...ALL_CANONICAL_IDS].sort());
    assert.equal(summaries.suez.dataAvailable, true);
    assert.equal(summaries.hormuz_strait.dataAvailable, true);
    // Chokepoint missing from this cycle's portwatch payload still publishes
    // a row instead of vanishing (partial-coverage regression). AIS is also
    // empty in this harness, so todayTotal stays absent rather than a filled 0.
    assert.equal(summaries.panama.dataAvailable, false);
    assert.equal(summaries.panama.todayTotal, null);
    assert.equal(summaryWrites[0].meta.recordCount, 2, 'recordCount must reflect pwCovered, not the always-13 shape');
    // The count alone is unattributable after the fact. On 2026-08-25 portwatch
    // dropped exactly two chokepoints for ~4.5 hours; every cycle logged an
    // identical `11/13` and named neither, and the upstream had recovered before
    // anyone could look. The shortfall warning must say WHICH.
    const shortfall = warnings.find((line) => line.includes('coverage shortfall'));
    assert.ok(shortfall, 'a partial portwatch cycle must warn');
    assert.match(shortfall, /2\/13/, 'the count is still reported');
    for (const missing of ALL_CANONICAL_IDS.filter((id) => id !== 'suez' && id !== 'hormuz_strait')) {
      assert.ok(
        shortfall.includes(missing),
        `the shortfall warning must name every missing chokepoint; ${missing} was absent from: ${shortfall}`,
      );
    }
    assert.ok(!shortfall.includes('suez'), 'a covered chokepoint must not be listed as missing');
    assert.equal(summaryWrites[0].ttlSeconds, 3600);

    const historyWrites = writes.filter(w => w.key.startsWith('supply_chain:transit-summaries:history:v1:'));
    assert.equal(historyWrites.length, 13, 'one history write per canonical chokepoint, covered or not');
    const suezHistory = historyWrites.find(w => w.key === 'supply_chain:transit-summaries:history:v1:suez');
    assert.deepEqual(suezHistory.data.history, fakePortwatch.suez.history);
    assert.equal(suezHistory.data.chokepointId, 'suez');
    const panamaHistory = historyWrites.find(w => w.key === 'supply_chain:transit-summaries:history:v1:panama');
    assert.deepEqual(panamaHistory.data.history, []);

    assert.equal(metaWrites.length, 1, 'seed-meta must actually be written so health checks see it');
    assert.equal(metaWrites[0].key, 'seed-meta:supply_chain:transit-summaries');
    assert.equal(metaWrites[0].data.recordCount, 2);
    assert.equal(metaWrites[0].ttlSeconds, 604800);
  });

  it('does not publish a fake 0 todayTotal next to a PortWatch WoW when the AIS window is empty', async () => {
    // #7457 data layer: todayTotal is an in-memory AIS 24h count; wowChangePct
    // is PortWatch. dataAvailable only means PortWatch history exists. An empty
    // AIS window must stay absent, not become a published zero-traffic reading.
    const fakePortwatch = {
      hormuz_strait: { history: makeDays(40, 80, 0), wowChangePct: 12.9 },
      suez: { history: makeDays(40, 120, 0), wowChangePct: 2.8 },
      panama: { history: makeDays(40, 30, 0), wowChangePct: -10.1 },
      bab_el_mandeb: { history: makeDays(40, 40, 0), wowChangePct: 0 },
    };
    const writes = [];
    const seed = buildSeedTransitSummaries({
      envelopeRead: async key => (key === 'supply_chain:portwatch:v1' ? fakePortwatch : null),
      envelopeWrite: async (key, data, ttlSeconds, meta) => { writes.push({ key, data, ttlSeconds, meta }); return true; },
      upstashSet: async () => {},
    });

    await seed();

    const { summaries } = writes.find(w => w.key === 'supply_chain:transit-summaries:v1').data;
    for (const id of ['hormuz_strait', 'suez', 'panama', 'bab_el_mandeb']) {
      assert.equal(summaries[id].todayTotal, null, `${id} empty AIS window must not zero-fill todayTotal`);
      assert.equal(summaries[id].todayTanker, null);
      assert.equal(summaries[id].todayCargo, null);
      assert.equal(summaries[id].todayOther, null);
      assert.equal(summaries[id].dataAvailable, true);
    }
    assert.equal(summaries.hormuz_strait.wowChangePct, 12.9);
    assert.equal(summaries.suez.wowChangePct, 2.8);
    assert.equal(summaries.panama.wowChangePct, -10.1);
    assert.equal(summaries.bab_el_mandeb.wowChangePct, 0, 'a real PortWatch WoW of 0 must still publish');
  });

  it('publishes AIS todayTotal when the 24h crossing window has ships', async () => {
    const now = Date.now();
    const fakePortwatch = {
      suez: { history: makeDays(40, 120, 0), wowChangePct: 2.8 },
      hormuz_strait: { history: makeDays(40, 80, 0), wowChangePct: 12.9 },
    };
    const writes = [];
    const seed = buildSeedTransitSummaries({
      envelopeRead: async key => (key === 'supply_chain:portwatch:v1' ? fakePortwatch : null),
      envelopeWrite: async (key, data, ttlSeconds, meta) => { writes.push({ key, data, ttlSeconds, meta }); return true; },
      upstashSet: async () => {},
      chokepointCrossings: new Map([
        ['Suez Canal', [
          { mmsi: '111111111', ts: now - 1_000, type: 'cargo' },
          { mmsi: '222222222', ts: now - 2_000, type: 'tanker' },
          { mmsi: '333333333', ts: now - 3_000, type: 'other' },
          { ts: now - 25 * 60 * 60 * 1000, type: 'cargo' },
        ]],
      ]),
    });

    await seed();

    const { summaries } = writes.find(w => w.key === 'supply_chain:transit-summaries:v1').data;
    assert.equal(summaries.suez.todayTotal, 3);
    assert.equal(summaries.suez.todayTanker, 1);
    assert.equal(summaries.suez.todayCargo, 1);
    assert.equal(summaries.suez.todayOther, 1);
    assert.equal(summaries.suez.wowChangePct, 2.8);
    assert.equal(summaries.hormuz_strait.todayTotal, null, 'a chokepoint with no AIS crossings stays absent');
  });

  it('fails the transit tick when the coverage metadata write is dropped', async () => {
    const seedTransits = buildSeedChokepointTransits({
      envelopeWrite: async () => true,
      upstashSet: async () => false,
    });
    await assert.rejects(seedTransits(), /Transit coverage metadata write failed/);
  });

  it('makes both AIS writers agree on whether today has a count', async () => {
    // #7457 second half. seedTransitSummaries leaves todayTotal null for an
    // empty window, but seedChokepointTransits writes total: recent.length
    // unconditionally. Both keys ship in ONE get-chokepoint-status bundle
    // (api/mcp/registry/cache-tools.ts exposes 'transit-summaries' and
    // 'chokepoint_transits' as sub-datasets), so before the `available` flag a
    // single response said Suez was both "unknown" and "0" and the answer
    // depended on which half the reader picked.
    const now = Date.now();
    const crossings = new Map([
      ['Suez Canal', [
        { mmsi: '111111111', ts: now - 1_000, type: 'cargo' },
        { mmsi: '222222222', ts: now - 2_000, type: 'tanker' },
      ]],
      // Present in the map but entirely outside the 24h window: the empty-window
      // case, which must read as absent on BOTH sides rather than as zero traffic.
      ['Strait of Hormuz', [{ ts: now - 25 * 60 * 60 * 1000, type: 'cargo' }]],
    ]);

    const summaryWrites = [];
    const seedSummaries = buildSeedTransitSummaries({
      envelopeRead: async key => (key === 'supply_chain:portwatch:v1'
        ? { suez: { history: makeDays(40, 120, 0), wowChangePct: 2.8 }, hormuz_strait: { history: makeDays(40, 80, 0), wowChangePct: 12.9 } }
        : null),
      envelopeWrite: async (key, data) => { summaryWrites.push({ key, data }); return true; },
      upstashSet: async () => {},
      chokepointCrossings: new Map(crossings),
    });

    const transitWrites = [];
    const seedTransits = buildSeedChokepointTransits({
      envelopeWrite: async (key, data) => { transitWrites.push({ key, data }); return true; },
      chokepointCrossings: new Map(crossings),
    });

    await seedSummaries();
    await seedTransits();

    const { summaries } = summaryWrites.find(w => w.key === 'supply_chain:transit-summaries:v1').data;
    const { transits } = transitWrites.find(w => w.key === 'supply_chain:chokepoint_transits:v1').data;

    // Measured window: both sides say present, with the same count.
    assert.equal(summaries.suez.todayTotal, 2);
    assert.equal(transits['Suez Canal'].total, 2);
    assert.equal(transits['Suez Canal'].available, true);

    // Empty window: both sides say absent. The sibling keeps its documented
    // {tanker, cargo, other, total} numeric shape, so `available` is what
    // carries the distinction there.
    assert.equal(summaries.hormuz_strait.todayTotal, null);
    assert.equal(transits['Strait of Hormuz'].total, 0);
    assert.equal(transits['Strait of Hormuz'].available, false);

    // The invariant itself, over every chokepoint in the bundle: a null
    // todayTotal and an `available: true` can never coexist for one waterway.
    const idByRelayName = new Map(Object.entries(RELAY_NAME_TO_ID));
    let checked = 0;
    for (const [relayName, row] of Object.entries(transits)) {
      const cpId = idByRelayName.get(relayName);
      if (!cpId || !summaries[cpId]) continue;
      checked++;
      assert.equal(
        row.available,
        summaries[cpId].todayTotal != null,
        `${relayName}: chokepoint_transits.available must match transit-summaries presence`,
      );
    }
    assert.ok(checked >= 13, `expected every canonical chokepoint compared, got ${checked}`);
  });

  it('ingests generated prose without publishing it in corridor, transit or notification payloads', async () => {
    const capture = JSON.parse(readFileSync(resolve(root, 'tests/fixtures/chokepoints-routing-advice-2026-09-10.json'), 'utf8'));
    const captured = capture.body.chokepoints.find(cp => cp.id === 'hormuz_strait').transitSummary;
    const corridorBody = relaySrc.match(/async function seedCorridorRisk\(\)\s*\{([\s\S]*?)\n\}/)?.[1];
    assert.ok(corridorBody);
    const source = [
      extractConstLine('CORRIDOR_RISK_BASE_URL'),
      extractConstLine('CORRIDOR_RISK_TTL'),
      'let corridorRiskSeedInFlight = false;',
      `async function seedCorridorRisk() {${corridorBody}\n}`,
      seedHarnessSrc.replace('return seedTransitSummaries;', 'return { seedCorridorRisk, seedTransitSummaries };'),
    ].join('\n');
    for (const advice of [captured.riskReportAction, undefined, null, { route: 'Suez', cost: '$50-80K' }]) {
      const writes = new Map();
      const notifications = [];
      const seed = new Function(
        'fetch', 'envelopeRead', 'envelopeWrite', 'upstashSet', 'console', 'UPSTASH_ENABLED',
        'chokepointCrossings', 'detectTrafficAnomaly', 'summarizePortwatchHistory', 'CHOKEPOINT_THREAT_LEVELS',
        'CORRIDOR_RISK_NAME_MAP', 'deriveCorridorRiskLevel', 'CHROME_UA', 'publishNotificationEvent', 'readTransitWindow', 'upstashEval', 'transitTracker',
        'notifyPolicy',
        source,
      )(
        async () => Response.json([{ name: 'Strait of Hormuz', score: 80, incident_count_7d: 628,
          disruption_pct: 100, risk_summary: advice, risk_report: { action: advice } }]),
        async key => key === 'supply_chain:portwatch:v1'
          ? Object.fromEntries(ALL_CANONICAL_IDS.map(id => [id, { history: [], wowChangePct: -26.7 }]))
          : null,
        async (key, data) => { writes.set(key, data); return true; },
        async () => {}, { log() {}, warn(message) { assert.fail(message); } }, true,
        new Map(), detectTrafficAnomaly, summarizePortwatchHistory, CHOKEPOINT_THREAT_LEVELS,
        CORRIDOR_RISK_NAME_MAP, deriveCorridorRiskLevel, 'test-agent',
        async event => { notifications.push(event); },
        readTransitWindow, transitStore(), { flush: async () => new Set() },
        createRequire(import.meta.url)('../scripts/lib/notification-publish-policy.cjs'),
      );
      await seed.seedCorridorRisk();
      await seed.seedTransitSummaries();
      const corridor = writes.get('supply_chain:corridorrisk:v1').hormuz_strait;
      const summary = writes.get('supply_chain:transit-summaries:v1').summaries.hormuz_strait;
      for (const entry of [corridor, summary]) {
        assert.equal(entry.riskSummary, '');
        assert.equal(entry.riskReportAction, '');
        assert.equal(entry.riskLevel, 'critical');
        assert.equal(entry.incidentCount7d, 628);
        assert.equal(entry.disruptionPct, 100);
      }
      assert.equal(summary.todayTotal, null);
      assert.equal(summary.dataAvailable, true);
      assert.equal(notifications.length, 0);
      assert.doesNotMatch(JSON.stringify([...writes.values(), notifications]), /REROUTE|50-80K|Salalah/);
    }
  });

  it('withholds legacy corridor prose on restart while retaining structured risk and absent counts', async () => {
    const capture = JSON.parse(readFileSync(resolve(root, 'tests/fixtures/chokepoints-routing-advice-2026-09-10.json'), 'utf8'));
    const risk = capture.body.chokepoints.find(cp => cp.id === 'hormuz_strait').transitSummary;
    const writes = [];
    const seed = buildSeedTransitSummaries({
      envelopeRead: async key => key === 'supply_chain:portwatch:v1'
        ? { hormuz_strait: { history: [], wowChangePct: -26.7 } }
        : { hormuz_strait: risk },
      envelopeWrite: async (key, data) => { writes.push({ key, data }); return true; },
      upstashSet: async () => {},
    });
    await seed();
    const summary = writes.find(w => w.key === 'supply_chain:transit-summaries:v1').data.summaries.hormuz_strait;
    assert.equal(summary.riskReportAction, '');
    assert.equal(summary.riskSummary, '');
    assert.equal(summary.riskLevel, 'critical');
    assert.equal(summary.incidentCount7d, 628);
    assert.equal(summary.todayTotal, null);
    assert.equal(summary.dataAvailable, true);
  });

  it('publishes the official IMF PortWatch figures next to the relay count and withholds them without PortWatch history', async () => {
    // Production 2026-10-22: the relay's AIS zone-exit count said Hormuz had 38
    // "transits" while PortWatch's published tail was 3,7,3,2,7,0,4 against a
    // 87.4-a-day year-earlier baseline. The summary must carry the official
    // figures so the public page can headline them; a chokepoint without a
    // baseline keeps its latest day, and one without history keeps nothing.
    const now = Date.now();
    const hormuzTail = [3, 7, 3, 2, 7, 0, 4].map((total, index) => ({
      date: new Date(Date.UTC(2026, 9, 12 + index)).toISOString().slice(0, 10),
      tanker: 0, cargo: total, other: 0, total,
    }));
    const fakePortwatch = {
      hormuz_strait: {
        // Fixed dates ending the day before the tail, so the tail stays the
        // latest week whatever day the suite runs (Date.now() filler overtook
        // it from 2026-10-30).
        history: [
          ...Array.from({ length: 30 }, (_, i) => ({
            date: new Date(Date.UTC(2026, 9, 11 - i)).toISOString().slice(0, 10),
            tanker: 0, cargo: 80, other: 0, total: 80,
          })),
          ...hormuzTail,
        ],
        wowChangePct: -10.3,
        baseline: { avgDaily: 87.4, days: 365, from: '2024-10-22', to: '2025-10-21' },
      },
      suez: { history: makeDays(40, 38, 0), wowChangePct: 2.8, baseline: null },
      panama: { history: makeDays(3, 30, 0), wowChangePct: 0 },
    };
    const writes = [];
    const seed = buildSeedTransitSummaries({
      envelopeRead: async key => (key === 'supply_chain:portwatch:v1' ? fakePortwatch : null),
      envelopeWrite: async (key, data) => { writes.push({ key, data }); return true; },
      upstashSet: async () => {},
      chokepointCrossings: new Map([
        ['Strait of Hormuz', Array.from({ length: 38 }, (_, i) => ({ mmsi: String(100000000 + i), ts: now - 1_000 - i, type: 'tanker' }))],
      ]),
    });

    await seed();

    const { summaries } = writes.find(w => w.key === 'supply_chain:transit-summaries:v1').data;
    const hormuz = summaries.hormuz_strait;
    assert.equal(hormuz.todayTotal, 38, 'the relay count is still published for its own consumers');
    assert.equal(hormuz.officialLatestDate, '2026-10-18');
    assert.equal(hormuz.officialLatestTotal, 4);
    assert.equal(hormuz.officialAvg7d, 3.7);
    assert.equal(hormuz.baselineAvgDaily, 87.4);
    assert.equal(hormuz.baselineFrom, '2024-10-22');
    assert.equal(hormuz.baselineTo, '2025-10-21');
    assert.equal(hormuz.wowChangePct, -10.3);

    // No baseline stored: the latest day and 7-day mean still publish.
    assert.equal(summaries.suez.officialLatestTotal, 38);
    assert.equal(summaries.suez.officialAvg7d, 38);
    assert.equal(summaries.suez.baselineAvgDaily, null);
    assert.equal(summaries.suez.baselineFrom, null);
    assert.equal(summaries.suez.baselineTo, null);

    // Three days of history: a latest day but no 7-day mean.
    assert.equal(summaries.panama.officialLatestTotal, 30);
    assert.equal(summaries.panama.officialAvg7d, null);

    // No PortWatch row at all: every official field is null, never 0.
    for (const id of ALL_CANONICAL_IDS.filter(cp => !(cp in fakePortwatch))) {
      assert.equal(summaries[id].dataAvailable, false);
      for (const field of ['officialLatestDate', 'officialLatestTotal', 'officialAvg7d', 'baselineAvgDaily', 'baselineFrom', 'baselineTo']) {
        assert.equal(summaries[id][field], null, `${id}.${field}`);
      }
    }
    // The summary stays compact: no history array rides along with the figures.
    assert.equal('history' in hormuz, false);
    assert.equal('baseline' in hormuz, false);
  });

  it('still publishes a real Panama disruptionPct of 0 from corridor risk', async () => {
    const fakePortwatch = {
      panama: { history: makeDays(40, 30, 0), wowChangePct: -10.1 },
    };
    const writes = [];
    const seed = buildSeedTransitSummaries({
      envelopeRead: async (key) => {
        if (key === 'supply_chain:portwatch:v1') return fakePortwatch;
        if (key === 'supply_chain:corridorrisk:v1') {
          return {
            panama: {
              riskLevel: 'normal',
              incidentCount7d: 0,
              disruptionPct: 0,
              riskSummary: 'Calm transit conditions',
              riskReportAction: '',
            },
          };
        }
        return null;
      },
      envelopeWrite: async (key, data, ttlSeconds, meta) => { writes.push({ key, data, ttlSeconds, meta }); return true; },
      upstashSet: async () => {},
    });

    await seed();

    const { summaries } = writes.find(w => w.key === 'supply_chain:transit-summaries:v1').data;
    assert.equal(summaries.panama.disruptionPct, 0, 'Panama disruption 0 is a published calm value');
    assert.equal(summaries.panama.riskLevel, 'normal');
    assert.equal(summaries.panama.todayTotal, null);
    assert.equal(summaries.panama.wowChangePct, -10.1);
  });

  it('empty portwatch writes NOTHING to Redis — the exact "scheduler wired but keys never populate" failure class this suite must catch', async () => {
    const writes = [];
    const metaWrites = [];
    const warnings = [];
    const seed = buildSeedTransitSummaries({
      envelopeRead: async () => null,
      envelopeWrite: async (key, data, ttlSeconds, meta) => { writes.push({ key, data, ttlSeconds, meta }); return true; },
      upstashSet: async (key, data, ttlSeconds) => { metaWrites.push({ key, data, ttlSeconds }); },
      warn: msg => warnings.push(msg),
    });

    await seed();

    assert.equal(writes.length, 0, 'no Redis writes should occur when portwatch is empty');
    assert.equal(metaWrites.length, 0, 'no seed-meta write should occur when portwatch is empty');
    assert.equal(warnings.length, 1, 'the skip must log, not fail silently');
    assert.match(warnings[0], /\[TransitSummary\] Skipped — supply_chain:portwatch:v1 unavailable/);
    assert.match(warnings[0], /key empty or absent — upstream seeder has not written it yet/);
  });

  it('disabled Upstash skip reason is exercised behaviorally', async () => {
    const warnings = [];
    const seed = buildSeedTransitSummaries({
      envelopeRead: async () => null,
      envelopeWrite: async () => { throw new Error('must not write when portwatch is unavailable'); },
      upstashSet: async () => { throw new Error('must not write seed-meta when portwatch is unavailable'); },
      upstashEnabled: false,
      warn: msg => warnings.push(msg),
    });

    await seed();

    assert.equal(warnings.length, 1, 'the skip must log even when Redis is disabled');
    assert.match(warnings[0], /Upstash Redis disabled/);
    assert.match(warnings[0], /UPSTASH_REDIS_REST_URL\/UPSTASH_ALLOW_INSECURE_HTTP/);
  });

  it('portwatch read-failure skip reason is exercised behaviorally', async () => {
    const warnings = [];
    const seed = buildSeedTransitSummaries({
      envelopeRead: async (_key, onFailure) => {
        onFailure('HTTP 500 from redis-rest');
        return null;
      },
      envelopeWrite: async () => { throw new Error('must not write when portwatch read failed'); },
      upstashSet: async () => { throw new Error('must not write seed-meta when portwatch read failed'); },
      warn: msg => warnings.push(msg),
    });

    await seed();

    assert.equal(warnings.length, 1, 'the skip must log the read failure reason');
    assert.match(warnings[0], /read failed: HTTP 500 from redis-rest/);
  });
});

// ---------------------------------------------------------------------------
// 2. CORRIDOR_RISK_NAME_MAP and seedCorridorRisk
// ---------------------------------------------------------------------------
describe('corridor risk feed adaptation', () => {
  // The relay, this suite, and the panel all read the same module now. The
  // banding used to be re-implemented inside the test and the name map pinned
  // entry-by-entry with regexes over relay source; neither could fail when the
  // relay changed.
  it('bands scores lower-inclusive so a boundary score never rounds down', () => {
    assert.equal(deriveCorridorRiskLevel(70), 'critical');
    assert.equal(deriveCorridorRiskLevel(69), 'high');
    assert.equal(deriveCorridorRiskLevel(50), 'high');
    assert.equal(deriveCorridorRiskLevel(49), 'elevated');
    assert.equal(deriveCorridorRiskLevel(30), 'elevated');
    assert.equal(deriveCorridorRiskLevel(29), 'normal');
  });

  it('bands the full score range', () => {
    assert.equal(deriveCorridorRiskLevel(100), 'critical');
    assert.equal(deriveCorridorRiskLevel(0), 'normal');
  });

  it('maps every corridor pattern onto a canonical chokepoint id', () => {
    const canonicalIds = new Set(CANONICAL_CHOKEPOINTS.map((c) => c.id));
    for (const { pattern, id } of CORRIDOR_RISK_NAME_MAP) {
      assert.ok(canonicalIds.has(id), `${pattern} maps to non-canonical id ${id}`);
    }
  });

  it('matches corridor names as lowercase substrings, first entry winning', () => {
    // Mirrors the relay's lookup so the ordering contract is exercised rather
    // than assumed: 'Red Sea / Bab-el-Mandeb' must resolve once, not twice.
    const resolve = (name) =>
      CORRIDOR_RISK_NAME_MAP.find((m) => name.toLowerCase().includes(m.pattern))?.id;

    assert.equal(resolve('Strait of Hormuz'), 'hormuz_strait');
    assert.equal(resolve('Bab-el-Mandeb Strait'), 'bab_el_mandeb');
    assert.equal(resolve('Red Sea Corridor'), 'bab_el_mandeb');
    assert.equal(resolve('Suez Canal'), 'suez');
    assert.equal(resolve('South China Sea'), 'taiwan_strait');
    assert.equal(resolve('Black Sea'), 'bosphorus');
    assert.equal(resolve('Panama Canal'), undefined, 'unmapped corridors must not resolve');
  });

  it('keeps every pattern lowercase, or the substring match can never fire', () => {
    for (const { pattern } of CORRIDOR_RISK_NAME_MAP) {
      assert.equal(pattern, pattern.toLowerCase());
    }
  });
});


describe('corridorRiskNameToId', () => {
  it('resolves every chokepoint that declares a CorridorRisk name', () => {
    for (const cp of CANONICAL_CHOKEPOINTS.filter((c) => c.corridorRiskName !== null)) {
      assert.equal(corridorRiskNameToId(cp.corridorRiskName), cp.id);
    }
  });
});

// ---------------------------------------------------------------------------
// detectTrafficAnomaly (shared/chokepoint-traffic-anomaly.js) edge cases.
// The relay and the RPC handler both call this exact function now, so there is
// no second implementation left to hold in sync.
// ---------------------------------------------------------------------------

describe('summarizePortwatchHistory (shared/chokepoint-traffic-anomaly.js)', () => {
  const baseline = { avgDaily: 87.42, days: 365, from: '2024-10-22', to: '2025-10-21' };
  const tail = [3, 7, 3, 2, 7, 0, 4].map((total, index) => ({ date: `2026-10-${12 + index}`, total }));

  it('reports the latest published day, the 7-day mean and the baseline to one decimal', () => {
    assert.deepEqual(summarizePortwatchHistory([...tail].reverse(), baseline), {
      latestDate: '2026-10-18', latestTotal: 4, avg7d: 3.7,
      baselineAvgDaily: 87.4, baselineFrom: '2024-10-22', baselineTo: '2025-10-21',
    });
  });

  it('publishes a measured zero on the latest day', () => {
    const summary = summarizePortwatchHistory([...tail, { date: '2026-10-19', total: 0 }], baseline);
    assert.equal(summary.latestDate, '2026-10-19');
    assert.equal(summary.latestTotal, 0);
  });

  it('withholds the 7-day mean below seven published days and everything without history', () => {
    const sixDays = summarizePortwatchHistory(tail.slice(0, 6), baseline);
    assert.equal(sixDays.avg7d, null);
    assert.equal(sixDays.latestDate, '2026-10-17');
    assert.equal(sixDays.latestTotal, 0, 'the latest day still publishes, and a measured 0 is a value');
    const empty = { latestDate: null, latestTotal: null, avg7d: null, baselineAvgDaily: null, baselineFrom: null, baselineTo: null };
    assert.deepEqual(summarizePortwatchHistory([], null), empty);
    assert.deepEqual(summarizePortwatchHistory(undefined, undefined), empty);
  });

  it('drops a baseline missing any part and ignores malformed days', () => {
    for (const broken of [null, {}, { avgDaily: 87.4 }, { avgDaily: 'x', from: '2024-10-22', to: '2025-10-21' }, { avgDaily: 87.4, from: '2024-10-22', to: 'last year' }, { avgDaily: -1, from: '2024-10-22', to: '2025-10-21' }]) {
      const summary = summarizePortwatchHistory(tail, broken);
      assert.equal(summary.baselineAvgDaily, null, JSON.stringify(broken));
      assert.equal(summary.baselineFrom, null);
      assert.equal(summary.baselineTo, null);
      assert.equal(summary.latestTotal, 4, 'the history still publishes');
    }
    const summary = summarizePortwatchHistory([...tail, { date: '2026-10-19', total: 'n/a' }, { date: 'yesterday', total: 9 }, { total: 5 }], baseline);
    assert.equal(summary.latestDate, '2026-10-18');
  });
});

describe('detectTrafficAnomaly edge cases (_scoring.mjs)', () => {
  it('null history returns no signal', () => {
    const result = detectTrafficAnomaly(null, 'war_zone');
    assert.deepEqual(result, { dropPct: 0, signal: false });
  });

  it('empty array returns no signal', () => {
    const result = detectTrafficAnomaly([], 'war_zone');
    assert.deepEqual(result, { dropPct: 0, signal: false });
  });

  it('exactly 37 days is sufficient', () => {
    const history = [...makeDays(7, 5, 0), ...makeDays(30, 100, 7)];
    assert.equal(history.length, 37);
    const result = detectTrafficAnomaly(history, 'war_zone');
    assert.ok(result.signal, 'should detect anomaly with exactly 37 days');
    assert.ok(result.dropPct >= 90);
  });

  it('36 days is insufficient', () => {
    const history = [...makeDays(7, 5, 0), ...makeDays(29, 100, 7)];
    assert.equal(history.length, 36);
    const result = detectTrafficAnomaly(history, 'war_zone');
    assert.equal(result.signal, false);
    assert.equal(result.dropPct, 0);
  });

  it('equal traffic recent vs baseline yields dropPct 0, no signal', () => {
    const history = [...makeDays(7, 100, 0), ...makeDays(30, 100, 7)];
    const result = detectTrafficAnomaly(history, 'war_zone');
    assert.equal(result.dropPct, 0);
    assert.equal(result.signal, false);
  });

  it('increased traffic yields negative dropPct, no signal', () => {
    const history = [...makeDays(7, 200, 0), ...makeDays(30, 100, 7)];
    const result = detectTrafficAnomaly(history, 'war_zone');
    assert.ok(result.dropPct < 0, `expected negative dropPct, got ${result.dropPct}`);
    assert.equal(result.signal, false);
  });

  it('exactly 50% drop in war_zone triggers signal', () => {
    const history = [...makeDays(7, 50, 0), ...makeDays(30, 100, 7)];
    const result = detectTrafficAnomaly(history, 'war_zone');
    assert.equal(result.dropPct, 50);
    assert.equal(result.signal, true);
  });

  it('49% drop in war_zone does NOT trigger signal', () => {
    const history = [...makeDays(7, 51, 0), ...makeDays(30, 100, 7)];
    const result = detectTrafficAnomaly(history, 'war_zone');
    assert.ok(result.dropPct < 50);
    assert.equal(result.signal, false);
  });

  it('elevated threat level does not trigger signal even with large drop', () => {
    const history = [...makeDays(7, 5, 0), ...makeDays(30, 100, 7)];
    const result = detectTrafficAnomaly(history, 'elevated');
    assert.equal(result.signal, false);
    assert.ok(result.dropPct >= 90);
  });

  it('high threat level does not trigger signal even with large drop', () => {
    const history = [...makeDays(7, 5, 0), ...makeDays(30, 100, 7)];
    const result = detectTrafficAnomaly(history, 'high');
    assert.equal(result.signal, false);
  });

  it('unsorted history is handled correctly (sorted internally)', () => {
    const history = [...makeDays(30, 100, 7), ...makeDays(7, 5, 0)];
    const result = detectTrafficAnomaly(history, 'war_zone');
    assert.ok(result.signal);
    assert.ok(result.dropPct >= 90);
  });

  it('baseline < 2 vessels/day avg (< 14 total over 7 days) returns no signal', () => {
    // baseline30 of 1/day -> baselineAvg7 = (30*1/30)*7 = 7 < 14
    const history = [...makeDays(7, 0, 0), ...makeDays(30, 1, 7)];
    const result = detectTrafficAnomaly(history, 'war_zone');
    assert.equal(result.signal, false);
    assert.equal(result.dropPct, 0);
  });

  it('baseline of exactly 2 vessels/day (14/week) is accepted', () => {
    const history = [...makeDays(7, 0, 0), ...makeDays(30, 2, 7)];
    const result = detectTrafficAnomaly(history, 'war_zone');
    assert.ok(result.dropPct > 0, 'should compute dropPct when baseline is 14/week');
  });
});

// ---------------------------------------------------------------------------
// 7. CHOKEPOINT_THREAT_LEVELS sync between relay and handler
// ---------------------------------------------------------------------------
// Threat-level parity between shared/chokepoint-threat-levels.js and the
// handler's CHOKEPOINTS config is asserted in tests/chokepoint-id-mapping.test.mjs,
// which owns the canonical-registry contracts.

describe('handler transit data strategy', () => {
  it('reads only the compact summary key and makes no upstream call', () => {
    // Each removed fallback was a ~500KB secondary read stacked on the 1.5s
    // Redis budget, which is what made this handler time out. Absence is the
    // contract, and absence is the one thing no executable test can observe.
    assert.match(handlerSrc, /TRANSIT_SUMMARIES_KEY/);
    assert.doesNotMatch(
      handlerSrc,
      /PORTWATCH_FALLBACK_KEY|CORRIDORRISK_FALLBACK_KEY|TRANSIT_COUNTS_FALLBACK_KEY|buildFallbackSummaries/,
    );
    assert.doesNotMatch(handlerSrc, /getPortWatchTransits|fetchCorridorRisk/);
  });
});

describe('seedTransitSummaries Redis reads', () => {
  it('always reads PortWatch fresh from Redis (no in-memory cache guard)', () => {
    assert.doesNotMatch(relaySrc, /if\s*\(\s*!latestPortwatchData\s*\)/);
    assert.match(relaySrc, /envelopeRead\(PORTWATCH_REDIS_KEY[,)]/);
  });

  it('reads CorridorRisk from Redis when latestCorridorRiskData is null', () => {
    assert.match(relaySrc, /if\s*\(\s*!latestCorridorRiskData\s*\)/);
    assert.match(relaySrc, /envelopeRead\(CORRIDOR_RISK_REDIS_KEY\)/);
    assert.match(relaySrc, /Hydrated CorridorRisk from Redis/);
  });

  it('PortWatch Redis read unwraps contract-mode envelope (reader parity with producer)', () => {
    // Regression guard: PR #3097 migrated producers to {_seed, data}. A raw
    // upstashGet iterates those wrapper keys as chokepoint IDs and silently
    // zeroes the transit chart for every chokepoint.
    assert.doesNotMatch(relaySrc, /const pw = await upstashGet\(PORTWATCH_REDIS_KEY\)/);
    assert.doesNotMatch(relaySrc, /const persisted = await upstashGet\(CORRIDOR_RISK_REDIS_KEY\)/);
  });

  it('loadWsbTickerSet reads market:stocks-bootstrap:v1 via envelopeRead', () => {
    // Regression guard (Greptile review PR #3139): market:stocks-bootstrap:v1 is
    // written via envelopeWrite at lines 1867 + dual-write elsewhere. Reading raw
    // left data.quotes undefined, silently disabling WSB ticker matching.
    assert.match(relaySrc, /envelopeRead\('market:stocks-bootstrap:v1'\)/);
    assert.doesNotMatch(relaySrc, /upstashGet\('market:stocks-bootstrap:v1'\)/);
  });

  it('OREF bootstrap reads OREF_REDIS_KEY via envelopeRead (parity with orefPersistHistory)', () => {
    // Regression guard (Greptile review PR #3139): orefPersistHistory() writes via
    // envelopeWrite. Reading raw left cached.history undefined, so OREF history
    // was never restored across relay restarts — every cold start hit the
    // upstream API unnecessarily.
    assert.match(relaySrc, /const cached = await envelopeRead\(OREF_REDIS_KEY\)/);
    assert.doesNotMatch(relaySrc, /const cached = await upstashGet\(OREF_REDIS_KEY\)/);
  });

  it('PortWatch Redis read is the first statement (before early return)', () => {
    const fnBody = relaySrc.match(/async function seedTransitSummaries\(\)\s*\{([\s\S]*?)\n\}/)?.[1] || '';
    const readPos = fnBody.indexOf('envelopeRead(PORTWATCH_REDIS_KEY');
    const earlyReturnPos = fnBody.indexOf('if (!pw ||');
    assert.ok(readPos > 0, 'envelopeRead(PORTWATCH_REDIS_KEY not found in function body');
    assert.ok(earlyReturnPos > 0, 'pw early return not found');
    assert.ok(readPos < earlyReturnPos, 'Redis read must come before the early return');
  });

  it('PortWatch data is assigned directly from Redis (no stale in-memory cache)', () => {
    const fnBody = relaySrc.match(/async function seedTransitSummaries\(\)\s*\{([\s\S]*?)\n\}/)?.[1] || '';
    assert.match(fnBody, /const pw = await envelopeRead\(PORTWATCH_REDIS_KEY[,)]/);
  });

  it('assigns hydrated data back to latestCorridorRiskData', () => {
    const fnBody = relaySrc.match(/async function seedTransitSummaries\(\)\s*\{([\s\S]*?)\n\}/)?.[1] || '';
    assert.match(fnBody, /latestCorridorRiskData\s*=\s*persisted/);
  });
});

// ---------------------------------------------------------------------------
// envelopeRead helper — runtime behavior (regression guard for PR #3097 drift)
// ---------------------------------------------------------------------------
describe('envelopeRead helper', () => {
  // Extract and eval the helper — it is pure aside from upstashGet, which we stub.
  const helperSrc = relaySrc.match(/async function envelopeRead\([\s\S]*?\n\}/)?.[0];

  it('is defined in ais-relay.cjs next to envelopeWrite', () => {
    assert.ok(helperSrc, 'envelopeRead not found in ais-relay.cjs');
  });

  function buildEnvelopeRead(stub) {
    // eslint-disable-next-line no-new-func
    return new Function('upstashGet', `${helperSrc}\nreturn envelopeRead;`)(stub);
  }

  it('unwraps contract-mode envelope {_seed, data} -> data', async () => {
    const stub = async () => ({ _seed: { fetchedAt: 1 }, data: { hormuz_strait: { history: [1, 2, 3] } } });
    const read = buildEnvelopeRead(stub);
    const out = await read('supply_chain:portwatch:v1');
    assert.deepEqual(out, { hormuz_strait: { history: [1, 2, 3] } });
  });

  it('passes legacy raw shape through unchanged', async () => {
    const stub = async () => ({ hormuz_strait: { history: [1] }, suez: { history: [] } });
    const read = buildEnvelopeRead(stub);
    const out = await read('legacy:key');
    assert.deepEqual(out, { hormuz_strait: { history: [1] }, suez: { history: [] } });
  });

  it('returns null when Redis returns null', async () => {
    const stub = async () => null;
    const read = buildEnvelopeRead(stub);
    assert.equal(await read('missing:key'), null);
  });

  it('does NOT unwrap arrays that happen to have _seed/data indices', async () => {
    const stub = async () => [1, 2, 3];
    const read = buildEnvelopeRead(stub);
    assert.deepEqual(await read('array:key'), [1, 2, 3]);
  });
});

// ---------------------------------------------------------------------------
// Upstash Redis client selection — runtime behavior for the insecure-http
// opt-in (regression guard for the incident where the https-only gate
// silently no-oped every seed loop against http://redis-rest:80 for 4+ days).
// UPSTASH_ALLOW_INSECURE_HTTP + UPSTASH_HTTP_MODULE decide both whether
// Redis writes are enabled at all and which Node client (http vs https)
// upstashGet/Set/etc. use. The source-scan tests above only assert the
// scheduler shape; these actually eval the init block + upstashGet in a
// sandbox with mocked http/https clients (no network, no real Upstash) so a
// future edit that regresses the opt-in gate fails a test, not silence.
// ---------------------------------------------------------------------------
describe('Upstash Redis client selection (insecure-http opt-in)', () => {
  // The relay can't be require()'d directly in a test — it process.exit(1)s
  // without AISSTREAM_API_KEY and otherwise boots a live server on import.
  // Slice the init block (UPSTASH_REDIS_REST_URL ... end of upstashGet)
  // straight out of the relay source and eval it in a sandbox instead.
  const initStart = relaySrc.indexOf("const UPSTASH_REDIS_REST_URL = process.env.UPSTASH_REDIS_REST_URL || '';");
  const initEnd = relaySrc.indexOf('function upstashSet(key, value, ttlSeconds) {');
  assert.ok(initStart > 0 && initEnd > initStart, 'Upstash init block (through upstashGet) not found');
  const initAndGetSrc = relaySrc.slice(initStart, initEnd);

  function makeMockClient(name) {
    return {
      name,
      requestCalls: [],
      request(url, opts) {
        this.requestCalls.push({ url, opts });
        // No response callback is ever invoked — these tests only assert
        // which client received the call, so the resulting (intentionally
        // never-settling) promise must not be awaited.
        return { on() {}, end() {} };
      },
    };
  }

  function buildUpstashInit(env, httpClient, httpsClient) {
    // eslint-disable-next-line no-new-func
    const fn = new Function(
      'process', 'http', 'https', 'require', 'notificationQueueingEnabled',
      `${initAndGetSrc}\nreturn { UPSTASH_ALLOW_INSECURE_HTTP, UPSTASH_ENABLED, UPSTASH_HTTP_MODULE, upstashGet };`,
    );
    // The init block wraps the chosen client in the Redis byte meter. With no
    // meter installed the wrapper is the identity, which is what this stands in for.
    const requireStub = (id) => {
      assert.equal(id, './lib/llm-telemetry.cjs');
      return { flushPendingLlmEvents: async () => {}, startRedisByteReporting: () => ({ flush() {}, wrapNodeHttp: (client) => client }) };
    };
    return fn({ env }, httpClient, httpsClient, requireStub, () => true);
  }

  it('https:// URL enables Upstash and routes upstashGet through the https client', () => {
    const httpClient = makeMockClient('http');
    const httpsClient = makeMockClient('https');
    const { UPSTASH_ENABLED, UPSTASH_HTTP_MODULE, upstashGet } = buildUpstashInit(
      { UPSTASH_REDIS_REST_URL: 'https://real-upstash.io', UPSTASH_REDIS_REST_TOKEN: 'tok' },
      httpClient, httpsClient,
    );
    assert.equal(UPSTASH_ENABLED, true);
    assert.equal(UPSTASH_HTTP_MODULE, httpsClient);
    upstashGet('some:key');
    assert.equal(httpsClient.requestCalls.length, 1);
    assert.equal(httpClient.requestCalls.length, 0);
  });

  it('http:// URL WITHOUT UPSTASH_ALLOW_INSECURE_HTTP disables Upstash entirely (never calls Redis) — the regressed state that silently disabled every seed loop for 4+ days', async () => {
    const httpClient = makeMockClient('http');
    const httpsClient = makeMockClient('https');
    const { UPSTASH_ALLOW_INSECURE_HTTP, UPSTASH_ENABLED, upstashGet } = buildUpstashInit(
      { UPSTASH_REDIS_REST_URL: 'http://redis-rest:80', UPSTASH_REDIS_REST_TOKEN: 'tok' },
      httpClient, httpsClient,
    );
    assert.equal(UPSTASH_ALLOW_INSECURE_HTTP, false);
    assert.equal(UPSTASH_ENABLED, false);
    // Resolves null synchronously via the !UPSTASH_ENABLED guard — safe to
    // await, and proves no request is ever attempted on either client.
    assert.equal(await upstashGet('some:key'), null);
    assert.equal(httpClient.requestCalls.length, 0);
    assert.equal(httpsClient.requestCalls.length, 0);
  });

  it('http:// URL WITH UPSTASH_ALLOW_INSECURE_HTTP=true enables Upstash and routes upstashGet through the http client (the scheduler fix)', () => {
    const httpClient = makeMockClient('http');
    const httpsClient = makeMockClient('https');
    const { UPSTASH_ALLOW_INSECURE_HTTP, UPSTASH_ENABLED, UPSTASH_HTTP_MODULE, upstashGet } = buildUpstashInit(
      { UPSTASH_REDIS_REST_URL: 'http://redis-rest:80', UPSTASH_REDIS_REST_TOKEN: 'tok', UPSTASH_ALLOW_INSECURE_HTTP: 'true' },
      httpClient, httpsClient,
    );
    assert.equal(UPSTASH_ALLOW_INSECURE_HTTP, true);
    assert.equal(UPSTASH_ENABLED, true);
    assert.equal(UPSTASH_HTTP_MODULE, httpClient);
    upstashGet('some:key');
    assert.equal(httpClient.requestCalls.length, 1);
    assert.equal(httpsClient.requestCalls.length, 0);
  });

  it('UPSTASH_ALLOW_INSECURE_HTTP is a strict "true" match — "TRUE"/"1" do not opt in', () => {
    const httpClient = makeMockClient('http');
    const httpsClient = makeMockClient('https');
    const { UPSTASH_ALLOW_INSECURE_HTTP, UPSTASH_ENABLED } = buildUpstashInit(
      { UPSTASH_REDIS_REST_URL: 'http://redis-rest:80', UPSTASH_REDIS_REST_TOKEN: 'tok', UPSTASH_ALLOW_INSECURE_HTTP: 'TRUE' },
      httpClient, httpsClient,
    );
    assert.equal(UPSTASH_ALLOW_INSECURE_HTTP, false);
    assert.equal(UPSTASH_ENABLED, false);
  });

  it('missing UPSTASH_REDIS_REST_TOKEN disables Upstash even over https', () => {
    const httpClient = makeMockClient('http');
    const httpsClient = makeMockClient('https');
    const { UPSTASH_ENABLED } = buildUpstashInit(
      { UPSTASH_REDIS_REST_URL: 'https://real-upstash.io' },
      httpClient, httpsClient,
    );
    assert.equal(UPSTASH_ENABLED, false);
  });
});

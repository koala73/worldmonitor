// The relay's dark-ship count must survive a worldwide feed (#11665).
//
// A ship counts as a dark-ship return when it reports again more than an hour
// after its last fix. The last fixes shared the 20,000-entry vessel-history cap,
// and Pelyr sends ~44,000 distinct ships every 6 minutes, so the cap kept under
// 3 minutes of fixes and the relay published 0 as a healthy reading.
//
// The shipped processAisPosition and cleanupAggregates run here, lifted from
// scripts/ais-relay.cjs the same way as tests/relay-tanker-shipstatic.test.mjs.
// The publish side (seedAisGaps skips a short count) is in
// scripts/ais-relay-ais-gaps.test.cjs.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, it } from 'node:test';
import { decodeAisstreamFrame } from '../shared/ais-feeds.js';

const RELAY = readFileSync(new URL('../scripts/ais-relay.cjs', import.meta.url), 'utf8');
const MINUTE = 60_000;

function vesselRegion() {
  const start = RELAY.indexOf('const MAX_VESSEL_META = 50000;');
  const cleanup = RELAY.indexOf('function cleanupAggregates()');
  const end = RELAY.indexOf('\nfunction ', cleanup + 10);
  assert.ok(start > -1 && cleanup > start && end > cleanup, 'vessel aggregate region markers must exist in scripts/ais-relay.cjs');
  return RELAY.slice(start, end);
}

const FEED = { id: 'aisstream', enabled: true, lastObservedMono: 0 };

function harness({ maxLastFix, maxVesselHistory = 50 }) {
  const clock = { now: 1_800_000_000_000 };
  const api = runInNewContext(`${vesselRegion()}\n({ processAisPosition, cleanupAggregates, darkShipReturns, vesselLastFixSeen, lastFixCapBlindUntil: () => lastFixCapBlindUntil })`, {
    console: { log() {}, warn() {}, error() {} },
    Date: { now: () => clock.now },
    Math, Number, String, Map, Set, Array, JSON, Object,
    setInterval: () => ({ unref() {} }),
    clearInterval() {},
    createDurableTransitTracker: () => ({ observe() {}, prune() {} }),
    CHOKEPOINT_TRANSIT_GATES: [],
    upstashEval: async () => null,
    classifyVesselType: () => 'other',
    GRID_SIZE: 1,
    DENSITY_WINDOW: 30 * MINUTE,
    GAP_THRESHOLD: 60 * MINUTE,
    MAX_VESSELS: 10_000,
    MAX_VESSEL_HISTORY: maxVesselHistory,
    MAX_LAST_FIX: maxLastFix,
    MAX_DENSITY_CELLS: 10_000,
    MAX_CANDIDATE_REPORTS: 10_000,
    CANDIDATE_RETENTION_MS: 30 * MINUTE,
    MAX_TANKER_REPORTS_PER_RESPONSE: 10_000,
    AIS_POSITION_FRESHNESS_MS: 2 * MINUTE,
    aisFeeds: [FEED],
    monoNow: () => clock.now,
  });
  const report = (mmsi) => {
    const event = decodeAisstreamFrame({
      MessageType: 'PositionReport',
      MetaData: { MMSI: String(mmsi), ShipName: '', latitude: 10, longitude: 20 },
      Message: { PositionReport: { Latitude: 10, Longitude: 20, TrueHeading: 90, Sog: 12, Cog: 91 } },
    });
    if (api.processAisPosition(event.record, FEED)) FEED.lastObservedMono = clock.now;
  };
  // Every minute: `busy` other ships report, then the relay's cleanup runs.
  const minutes = (count, busy, offset = 0) => {
    for (let m = 0; m < count; m++) {
      clock.now += MINUTE;
      for (let i = 0; i < busy; i++) report(300_000_000 + offset + ((m * busy + i) % (busy * 3)));
      api.cleanupAggregates();
    }
  };
  return { ...api, clock, report, minutes };
}

describe('dark-ship last fixes under a busy feed', () => {
  it('still sees a ship return after an hour of silence when far more ships than the vessel-history cap report', () => {
    const h = harness({ maxLastFix: 10_000, maxVesselHistory: 50 });
    h.report(211_000_001);
    h.minutes(65, 200);
    h.report(211_000_001);
    assert.equal(h.darkShipReturns.has('211000001'), true, 'the silent ship is a dark-ship return');
    assert.equal(h.lastFixCapBlindUntil(), 0, 'a cap that held every fix leaves the count whole');
  });

  it('keeps ships that keep reporting and evicts the longest silent first', () => {
    const h = harness({ maxLastFix: 120 });
    h.report(211_000_002);
    h.minutes(1, 100);
    h.report(211_000_002);
    h.minutes(1, 100, 1_000);
    assert.equal(h.vesselLastFixSeen.size, 120);
    assert.equal(h.vesselLastFixSeen.has('211000002'), true, 'a fix renewed a minute ago outlives older ones');
  });

  it('stays blind until every evicted fix would have expired anyway', () => {
    const h = harness({ maxLastFix: 120 });
    const start = h.clock.now;
    // 300 ships over three minutes into 120 slots: the third minute evicts
    // fixes from the second, the newest ones evicted.
    h.minutes(3, 100);
    assert.equal(h.lastFixCapBlindUntil(), start + 2 * MINUTE + 6 * 60 * MINUTE + 10 * MINUTE,
      'the newest evicted ship could return unseen until its fix aged out, plus the counting window');
  });

  it('counts an eviction of a fix already silent for over an hour', () => {
    const h = harness({ maxLastFix: 120 });
    h.report(211_000_003);
    const silentFrom = h.clock.now;
    h.minutes(90, 1, 5_000);
    assert.equal(h.vesselLastFixSeen.has('211000003'), true, 'held while under the cap');
    h.minutes(1, 200);
    assert.equal(h.vesselLastFixSeen.has('211000003'), false, 'evicted by the burst');
    assert.ok(h.lastFixCapBlindUntil() >= silentFrom + 6 * 60 * MINUTE, 'its return within the retention window would be missed');
  });
});

describe('the last-fix cap', () => {
  it('sizes the last-fix map apart from the vessel history', () => {
    const cap = RELAY.match(/const MAX_LAST_FIX = safeInt\(process\.env\.AIS_MAX_LAST_FIX, ([\d_]+), 1000\);/);
    assert.ok(cap, 'MAX_LAST_FIX is configurable through AIS_MAX_LAST_FIX');
    assert.ok(Number(cap[1].replaceAll('_', '')) >= 500_000, 'the default holds six hours of a worldwide feed');
  });
});

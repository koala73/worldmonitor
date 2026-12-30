// Runtime proof that the relay classifies tankers from ShipStaticData (#8690,
// replacing the source-text checks this file used to hold).
//
// Background: AISStream PositionReport frames carry no ShipType, so a relay
// that classified from `meta.ShipType` alone never captured a tanker (#3402).
// The fix caches ShipType and ShipName per MMSI from ShipStaticData (AIS Type
// 5) and resolves each PositionReport through that cache.
//
// scripts/ais-relay.cjs starts servers on import, so the vessel-aggregate
// region is evaluated in a vm context with its outer constants and the
// chokepoint/transit collaborators stubbed; the functions under test and the
// Maps they write are read back from that context. Frames go through the real
// aisstream.io decoder first, so the path from wire format to layer is covered.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, it } from 'node:test';
import { decodeAisstreamFrame } from '../shared/ais-feeds.js';
import { buildAisRecord } from '../shared/ais-record.js';

const RELAY = readFileSync(new URL('../scripts/ais-relay.cjs', import.meta.url), 'utf8');

function vesselRegion() {
  const start = RELAY.indexOf('const MAX_VESSEL_META = 50000;');
  const cleanup = RELAY.indexOf('function cleanupAggregates()');
  const end = RELAY.indexOf('\nfunction ', cleanup + 10);
  assert.ok(start > -1 && cleanup > start && end > cleanup, 'vessel aggregate region markers must exist in scripts/ais-relay.cjs');
  return RELAY.slice(start, end);
}

const AISSTREAM = { id: 'aisstream', lastObservedMono: 0 };

function harness({ now = 1_700_000_000_000, feeds = [AISSTREAM] } = {}) {
  const clock = { now };
  const api = runInNewContext(`${vesselRegion()}\n({ processAisStatic, processAisPosition, cleanupAggregates, darkShipReturns, vesselMeta, tankerReports, candidateReports, vessels, VESSEL_META_TTL_MS, MAX_VESSEL_META })`, {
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
    DENSITY_WINDOW: 30 * 60 * 1000,
    GAP_THRESHOLD: 60 * 60 * 1000,
    MAX_VESSELS: 10_000,
    MAX_VESSEL_HISTORY: 10_000,
    MAX_LAST_FIX: 10_000,
    MAX_DENSITY_CELLS: 10_000,
    MAX_CANDIDATE_REPORTS: 10_000,
    CANDIDATE_RETENTION_MS: 30 * 60 * 1000,
    MAX_TANKER_REPORTS_PER_RESPONSE: 10_000,
    AIS_POSITION_FRESHNESS_MS: 2 * 60 * 1000,
    aisFeeds: feeds,
    monoNow: () => clock.now,
  });
  const deliver = (kind, handler) => (frame) => {
    const event = decodeAisstreamFrame({ MessageType: kind, ...frame });
    return event ? handler(event.record, AISSTREAM) : false;
  };
  return {
    ...api,
    clock,
    staticData: deliver('ShipStaticData', api.processAisStatic),
    position: deliver('PositionReport', api.processAisPosition),
  };
}

const staticFrame = (mmsi, type, extra = {}) => ({
  MetaData: { MMSI: mmsi, ShipName: 'META NAME' },
  Message: { ShipStaticData: { Type: type, Name: 'STATIC NAME', ...extra } },
});
const positionFrame = (mmsi, meta = {}) => ({
  MetaData: { MMSI: mmsi, ShipName: '', latitude: 25.2, longitude: 55.3, ...meta },
  Message: { PositionReport: { Latitude: 25.2, Longitude: 55.3, TrueHeading: 90, Sog: 12, Cog: 91 } },
});

describe('ShipStaticData meta cache', () => {
  it('caches ship type, name and voyage data per MMSI from the message body', () => {
    const h = harness();
    assert.equal(h.staticData(staticFrame('211123401', 85, {
      ImoNumber: 9074729, MaximumStaticDraught: 12.3, Destination: 'ROTTERDAM   ', Eta: { Month: 12, Day: 31, Hour: 8, Minute: 30 },
    })), true);
    assert.deepEqual({ ...h.vesselMeta.get('aisstream:211123401') }, {
      shipType: 85, shipName: 'STATIC NAME', imo: 9074729, draught: 12.3, destination: 'ROTTERDAM', eta: '12-31T08:30', lastSeen: h.clock.now,
    });
  });

  it('falls back to the body UserID when the wrapper carries no MMSI', () => {
    const h = harness();
    const frame = { MetaData: {}, Message: { ShipStaticData: { Type: 80, UserID: 211123402 } } };
    assert.equal(h.staticData(frame), true);
    assert.equal(h.vesselMeta.get('aisstream:211123402')?.shipType, 80);
    assert.equal(h.staticData({ MetaData: {}, Message: { ShipStaticData: { Type: 80 } } }), false);
  });

  it('rejects "not available" and malformed types without downgrading a cached tanker', () => {
    const h = harness();
    h.staticData(staticFrame('211123403', 85));
    for (const type of [0, -1, null, undefined, 'tanker', Number.NaN]) {
      assert.equal(h.staticData(staticFrame('211123403', type)), false, `type ${String(type)}`);
    }
    assert.equal(h.vesselMeta.get('aisstream:211123403')?.shipType, 85);
    assert.equal(h.staticData({ MetaData: { MMSI: '1' }, Message: {} }), false);
  });
});

describe('PositionReport classification through the cache', () => {
  it('captures a tanker whose position report carries no ShipType once static data was seen', () => {
    const h = harness();
    h.staticData(staticFrame('211123410', 85));
    assert.equal(h.position(positionFrame('211123410')), true);
    const tanker = h.tankerReports.get('211123410');
    assert.ok(tanker, 'the tanker layer must receive the vessel');
    assert.equal(tanker.shipType, 85);
    assert.equal(tanker.name, 'STATIC NAME', 'the cached static name fills an empty position-report name');
    assert.equal(h.vessels.get('211123410')?.shipType, 85, 'the vessels record carries the resolved type too');
  });

  it('captures nothing for an uncached vessel and does not invent a type', () => {
    const h = harness();
    assert.equal(h.position(positionFrame('211123411')), true);
    assert.equal(h.tankerReports.has('211123411'), false);
    assert.equal(h.vessels.get('211123411')?.shipType, undefined);
  });

  it('updates a tracked tanker when another position report arrives', () => {
    const h = harness();
    const mmsi = '211123416';
    h.staticData(staticFrame(mmsi, 85));
    assert.equal(h.position(positionFrame(mmsi)), true);

    h.clock.now += 60_000;
    const next = positionFrame(mmsi);
    next.Message.PositionReport.Longitude = 55.4;
    assert.equal(h.position(next), true);
    const tanker = h.tankerReports.get(mmsi);
    assert.equal(tanker.shipType, 85);
    assert.equal(tanker.name, 'STATIC NAME');
    assert.equal(tanker.lon, 55.4);
    assert.equal(tanker.timestamp, h.clock.now);
    assert.equal(h.tankerReports.size, 1);
  });

  it('keeps non-tanker types out of the tanker layer and lets wrapper ShipType win over the cache', () => {
    const h = harness();
    h.staticData(staticFrame('211123412', 70));
    h.position(positionFrame('211123412'));
    assert.equal(h.tankerReports.has('211123412'), false, 'cargo (70) is not a tanker');
    assert.equal(h.vessels.get('211123412')?.shipType, 70);

    h.staticData(staticFrame('211123413', 70));
    h.position(positionFrame('211123413', { ShipType: 89 }));
    assert.equal(h.tankerReports.get('211123413')?.shipType, 89, 'an explicit wrapper type is authoritative');
  });

  it('feeds the resolved type into the military-candidate arm', () => {
    const h = harness();
    h.staticData(staticFrame('211123414', 35));
    h.position(positionFrame('211123414'));
    assert.equal(h.candidateReports.get('211123414')?.shipType, 35, 'type 35 (military ops) must be a candidate from the cache alone');
    h.position(positionFrame('211123415'));
    assert.equal(h.candidateReports.has('211123415'), false);
  });

  it('treats ship type 0 on a position as unknown and keeps the cached tanker type', () => {
    const h = harness();
    h.staticData(staticFrame('211123416', 84));
    h.position(positionFrame('211123416', { ShipType: 0 }));
    assert.equal(h.tankerReports.get('211123416')?.shipType, 84);
  });

  it('matches a naval name from static data when the position frame carries no name', () => {
    const h = harness();
    h.staticData({
      MetaData: { MMSI: '211123417', ShipName: '' },
      Message: { ShipStaticData: { Type: 70, Name: 'USNS MERCY' } },
    });
    h.position(positionFrame('211123417'));
    assert.equal(h.candidateReports.get('211123417')?.name, 'USNS MERCY');
  });
});

describe('vesselMeta retention', () => {
  it('drops entries past the TTL and keeps fresh ones', () => {
    const h = harness();
    h.staticData(staticFrame('211123420', 85));
    h.clock.now += h.VESSEL_META_TTL_MS + 1;
    h.staticData(staticFrame('211123421', 85));
    h.cleanupAggregates();
    assert.equal(h.vesselMeta.has('aisstream:211123420'), false, 'expired static data is evicted');
    assert.equal(h.vesselMeta.has('aisstream:211123421'), true);
  });

  it('caps the cache by evicting the oldest entries, so a flood of MMSIs cannot grow it unbounded', () => {
    const h = harness();
    for (let i = 0; i < h.MAX_VESSEL_META + 5; i += 1) {
      h.clock.now += 1;
      h.staticData(staticFrame(String(300123000 + i), 80));
    }
    h.cleanupAggregates();
    assert.equal(h.vesselMeta.size, h.MAX_VESSEL_META);
    assert.equal(h.vesselMeta.has('aisstream:300123000'), false, 'the oldest entry goes first');
    assert.equal(h.vesselMeta.has(`aisstream:${300123000 + h.MAX_VESSEL_META + 4}`), true);
  });
  it('caps total vesselMeta at MAX_VESSEL_META split fairly across two enabled feeds', () => {
    const primary = { id: 'aisstream', enabled: true, lastObservedMono: 0 };
    const secondary = { id: 'pelyr', enabled: true, lastObservedMono: 0 };
    const h = harness({ feeds: [primary, secondary] });
    const half = Math.floor(h.MAX_VESSEL_META / 2);
    for (let i = 0; i < half + 3; i += 1) {
      h.clock.now += 1;
      h.processAisStatic(buildAisRecord({ mmsi: 300100000 + i, shipType: 80, name: 'P' }), primary);
      h.processAisStatic(buildAisRecord({ mmsi: 400100000 + i, shipType: 80, name: 'S' }), secondary);
    }
    h.cleanupAggregates();
    assert.equal(h.vesselMeta.size, h.MAX_VESSEL_META);
    assert.equal(h.vesselMeta.has('aisstream:300100000'), false);
    assert.equal(h.vesselMeta.has('pelyr:400100000'), false);
    assert.equal(h.vesselMeta.has(`aisstream:${300100000 + half + 2}`), true);
    assert.equal(h.vesselMeta.has(`pelyr:${400100000 + half + 2}`), true);
  });
});

describe('two feeds side by side', () => {
  const PRIMARY = { id: 'aisstream', enabled: true, lastObservedMono: 0 };
  const SECONDARY = { id: 'openwaters', enabled: true, lastObservedMono: 0 };
  const MMSI = 211123430;
  const fix = (h, feed, lon, ts) => h.processAisPosition(buildAisRecord({ mmsi: MMSI, lat: 25.2, lon, ts }), feed);
  const type = (h, feed, shipType, name) => h.processAisStatic(buildAisRecord({ mmsi: MMSI, shipType, name }), feed);

  it('keeps one row per vessel, from the newest fix, naming its source', () => {
    const h = harness({ feeds: [PRIMARY, SECONDARY] });
    const now = h.clock.now;
    fix(h, PRIMARY, 55.1, now - 5_000);
    assert.equal(h.vessels.get(String(MMSI)).source, 'aisstream');
    fix(h, SECONDARY, 55.2, now - 1_000);
    assert.equal(h.vessels.size, 1);
    assert.deepEqual([h.vessels.get(String(MMSI)).lon, h.vessels.get(String(MMSI)).source], [55.2, 'openwaters']);
    assert.equal(fix(h, PRIMARY, 55.3, now - 3_000), true, 'an older fix still counts as life from its feed');
    assert.deepEqual([h.vessels.get(String(MMSI)).lon, h.vessels.get(String(MMSI)).source], [55.2, 'openwaters']);
  });

  it('never fills one provider position from another provider static data', () => {
    const h = harness({ feeds: [PRIMARY, SECONDARY] });
    type(h, SECONDARY, 85, 'VOLUNTEER NAME');
    fix(h, PRIMARY, 55.1);
    assert.equal(h.vessels.get(String(MMSI)).name, '');
    assert.equal(h.tankerReports.has(String(MMSI)), false);
    h.clock.now += 1_000;
    fix(h, SECONDARY, 55.1);
    assert.equal(h.tankerReports.get(String(MMSI)).source, 'openwaters');
    assert.equal(h.tankerReports.get(String(MMSI)).name, 'VOLUNTEER NAME');
  });

  it('keeps an active tanker or military report when the peer feed has no static type yet, and replaces or drops it once typed or stale', () => {
    const h = harness({ feeds: [PRIMARY, SECONDARY] });
    for (const [shipType, reports] of [[85, h.tankerReports], [35, h.candidateReports]]) {
      type(h, PRIMARY, shipType, 'KNOWN SHIP');
      fix(h, PRIMARY, 55.1, h.clock.now);
      assert.equal(reports.get(String(MMSI)).lon, 55.1);

      // Untyped newer fix from SECONDARY must NOT erase PRIMARY's fresh report
      h.clock.now += 1_000;
      fix(h, SECONDARY, 55.9, h.clock.now);
      assert.equal(reports.get(String(MMSI))?.source, 'aisstream', 'untyped peer must not erase an active report');
      assert.equal(reports.get(String(MMSI))?.lon, 55.1, 'never mixes peer position with primary static data');

      // Once PRIMARY's report ages past AIS_POSITION_FRESHNESS_MS, SECONDARY's fix drops it
      h.clock.now += 2 * 60 * 1000 + 1_000;
      fix(h, SECONDARY, 56.0, h.clock.now);
      assert.equal(reports.has(String(MMSI)), false, 'stale cross-feed report is dropped once peer moves on');

      // Authoritative reclassification from SECONDARY (cargo 70) drops PRIMARY's fresh report immediately
      h.clock.now += 1_000;
      fix(h, PRIMARY, 55.2, h.clock.now);
      assert.equal(reports.get(String(MMSI))?.source, 'aisstream');
      type(h, SECONDARY, 70, 'RECLASSIFIED CARGO');
      h.clock.now += 1_000;
      fix(h, SECONDARY, 55.3, h.clock.now);
      assert.equal(reports.has(String(MMSI)), false, 'authoritative reclassification drops the old report');
      h.vesselMeta.delete(`openwaters:${MMSI}`);
      h.clock.now += 1_000;
    }
  });

  it('keeps delivery order while the second feed has no key', () => {
    const h = harness({ feeds: [PRIMARY, { ...SECONDARY, enabled: false }] });
    const now = h.clock.now;
    fix(h, PRIMARY, 55.1, now - 1_000);
    fix(h, PRIMARY, 55.2, now - 2_000);
    assert.equal(h.vessels.get(String(MMSI)).lon, 55.2);
  });

  it('ignores a delayed older fix from the feed that already owns the row', () => {
    const h = harness({ feeds: [PRIMARY, SECONDARY] });
    const now = h.clock.now;
    fix(h, PRIMARY, 55.1, now - 3_000);
    fix(h, SECONDARY, 55.2, now - 1_000);
    assert.equal(fix(h, SECONDARY, 55.3, now - 2_000), true);
    assert.equal(h.vessels.get(String(MMSI)).lon, 55.2);
  });
});

describe('dark-ship returns across a feed outage', () => {
  const HOURS = 60 * 60 * 1000;

  it('counts a ship that was silent while the feed was watching', () => {
    const h = harness();
    h.position(positionFrame('211123440'));
    h.clock.now += 2 * HOURS;
    const feed = { id: 'aisstream', lastObservedMono: h.clock.now - 1_000 };
    h.processAisPosition(buildAisRecord({ mmsi: 211123440, lat: 25, lon: 55 }), feed);
    assert.equal(h.darkShipReturns.size, 1);
  });

  it('does not count ships the relay could not see because its own feed was down', () => {
    const h = harness();
    h.position(positionFrame('211123441'));
    const feed = { id: 'aisstream', lastObservedMono: h.clock.now };
    h.clock.now += 2 * HOURS;
    h.processAisPosition(buildAisRecord({ mmsi: 211123441, lat: 25, lon: 55 }), feed);
    assert.equal(h.darkShipReturns.size, 0);
  });

  it('keeps the silence the primary observed when the secondary comes back', () => {
    const h = harness();
    h.position(positionFrame('211123443'));
    const secondary = { id: 'openwaters', lastObservedMono: h.clock.now };
    h.clock.now += 1.5 * HOURS;
    h.processAisPosition(buildAisRecord({ mmsi: 211123444, lat: 26, lon: 56 }), secondary);
    h.position(positionFrame('211123443'));
    assert.deepEqual([...h.darkShipReturns.keys()], ['211123443']);
  });

  it('leaves an outage out of the silence when the other feed reports the ship first', () => {
    for (const [watchedHours, expected] of [[0, 0], [2, 1]]) {
      const primary = { id: 'aisstream', lastObservedMono: 0 };
      const secondary = { id: 'openwaters', lastObservedMono: 0 };
      const h = harness({ feeds: [primary, secondary] });
      const report = (feed) => h.processAisPosition(buildAisRecord({ mmsi: 211123445, lat: 25, lon: 55 }), feed);
      report(primary);
      h.clock.now += watchedHours * HOURS;
      primary.lastObservedMono = secondary.lastObservedMono = h.clock.now;
      h.clock.now += 1.5 * HOURS;
      report(secondary);
      assert.equal(h.darkShipReturns.size, expected, `${watchedHours} h of watched silence`);
    }
  });

  it('still counts a ship that was silent for long enough before a short outage', () => {
    const h = harness();
    h.position(positionFrame('211123442'));
    h.clock.now += 2 * HOURS;
    const feed = { id: 'aisstream', lastObservedMono: h.clock.now };
    h.clock.now += HOURS / 6;
    h.processAisPosition(buildAisRecord({ mmsi: 211123442, lat: 25, lon: 55 }), feed);
    assert.equal(h.darkShipReturns.size, 1);
  });

  it('still counts a dark-ship return during a single-feed outage when the peer feed stayed live', () => {
    const primary = { id: 'aisstream', enabled: true, lastObservedMono: 0 };
    const secondary = { id: 'openwaters', enabled: true, lastObservedMono: 0 };
    const h = harness({ feeds: [primary, secondary] });
    h.processAisPosition(buildAisRecord({ mmsi: 211123446, lat: 25, lon: 55 }), primary);
    primary.lastObservedMono = h.clock.now;
    h.clock.now += 1.5 * HOURS;
    // Secondary stayed live the whole time; primary was down for 1.5h.
    secondary.lastObservedMono = h.clock.now - 1_000;
    h.processAisPosition(buildAisRecord({ mmsi: 211123446, lat: 25.1, lon: 55.1 }), secondary);
    assert.equal(h.darkShipReturns.size, 1, 'live peer feed watched the silence, so dark-ship return must fire');
  });

  it('applies outage blindness compensation once per recovery batch so dark-ship silence is not erased', () => {
    const pelyr = { id: 'pelyr', enabled: true, lastObservedMono: 0 };
    const h = harness({ feeds: [pelyr] });
    const ships = [211123450, 211123451, 211123452];
    for (const mmsi of ships) {
      h.processAisPosition(buildAisRecord({ mmsi, lat: 25, lon: 55 }), pelyr);
    }
    // 80 minutes of watched silence, followed by a 10-minute feed outage.
    h.clock.now += 80 * 60 * 1000;
    pelyr.lastObservedMono = h.clock.now;
    h.clock.now += 10 * 60 * 1000;

    // Simulate a worker recovery batch: advance lastObservedMono on first accepted position.
    let accepted = false;
    for (const mmsi of ships) {
      if (h.processAisPosition(buildAisRecord({ mmsi, lat: 25.1, lon: 55.1 }), pelyr) && !accepted) {
        pelyr.lastObservedMono = h.clock.now;
        accepted = true;
      }
    }
    assert.equal(h.darkShipReturns.size, 3, 'all three vessels must register dark-ship returns after a single outage shift');
  });
});

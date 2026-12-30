import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { POSTURE_THEATERS as ENGINE_THEATERS } from '../shared/analysis-military-posture-data.ts';
import {
  POSTURE_THEATERS,
  VESSEL_HISTORY_KEY,
  VESSEL_HISTORY_MAX_ENTRIES,
  VESSEL_HISTORY_MIN_GAP_MS,
  VESSEL_HISTORY_TTL_SECONDS,
  appendVesselHistory,
  calculateTheaterPostures,
  countUsniVesselsInBounds,
} from '../scripts/shared/theater-posture.js';

const theater = (id) => POSTURE_THEATERS.find((t) => t.id === id);
const flightsIn = (id, count, extra = {}) => {
  const { bounds } = theater(id);
  const lat = (bounds.north + bounds.south) / 2;
  const lon = (bounds.east + bounds.west) / 2;
  return Array.from({ length: count }, (_, i) => ({ id: `${id}-${i}`, lat, lon, aircraftType: 'transport', ...extra }));
};
const level = (postures, id) => postures.find((p) => p.theater === id).postureLevel;

describe('theater posture rule (the one rule the relay publishes)', () => {
  it('rates aircraft against the theater thresholds', () => {
    const postures = calculateTheaterPostures([...flightsIn('iran-theater', 8), ...flightsIn('baltic-theater', 12)], new Map());
    assert.equal(level(postures, 'iran-theater'), 'elevated');
    assert.equal(level(postures, 'baltic-theater'), 'critical');
    assert.equal(level(postures, 'taiwan-theater'), 'normal');
  });

  it('caps the vessel contribution at half the elevated threshold, so ships alone never raise a level', () => {
    // Baltic: elevated at 5 aircraft, cap floor(5/2) = 2 ships. 19 strict-military ships alone stay normal.
    const shipsOnly = calculateTheaterPostures([], new Map([['baltic-theater', 19]]));
    assert.equal(level(shipsOnly, 'baltic-theater'), 'normal');
    assert.equal(shipsOnly.find((p) => p.theater === 'baltic-theater').trackedVessels, 19, 'the full count is still reported');
    // 3 aircraft + 2 capped ships = 5 reaches elevated.
    const mixed = calculateTheaterPostures(flightsIn('baltic-theater', 3), new Map([['baltic-theater', 19]]));
    assert.equal(level(mixed, 'baltic-theater'), 'elevated');
  });

  it('never uses a country instability score: Yemen with no assets is normal', () => {
    const postures = calculateTheaterPostures([], new Map());
    assert.equal(level(postures, 'yemen-redsea-theater'), 'normal');
  });

  it('marks naval presence and strike capability from the inputs', () => {
    const strike = [
      ...flightsIn('iran-theater', 2, { aircraftType: 'tanker' }),
      ...flightsIn('iran-theater', 1, { aircraftType: 'awacs' }),
      ...flightsIn('iran-theater', 5, { aircraftType: 'fighter' }),
    ];
    const iran = calculateTheaterPostures(strike, new Map([['iran-theater', 1]])).find((p) => p.theater === 'iran-theater');
    assert.deepEqual(iran.activeOperations, ['strike_capable', 'aerial_refueling', 'airborne_early_warning', 'naval_presence']);
  });

  it('keeps the same theater table as the dashboard engine, so the two cannot drift', () => {
    assert.deepEqual(
      POSTURE_THEATERS.map(({ id, bounds, thresholds, strikeIndicators }) => ({ id, bounds, thresholds, strikeIndicators })),
      ENGINE_THEATERS.map(({ id, bounds, thresholds, strikeIndicators }) => ({ id, bounds, thresholds, strikeIndicators })),
    );
  });
});

describe('USNI roster count', () => {
  const iran = theater('iran-theater').bounds;
  const usni = [
    { name: 'USS Abraham Lincoln', hullNumber: 'CVN-72', regionLat: 24, regionLon: 58, deploymentStatus: 'deployed' },
    { name: 'USS Spruance', hullNumber: 'DDG-111', regionLat: 25, regionLon: 56, deploymentStatus: 'underway' },
    { name: 'USS Tripoli', hullNumber: 'LHA-7', regionLat: 35.3, regionLon: 139.7, deploymentStatus: 'in-port' },
    { name: 'USS Boxer', hullNumber: 'LHD-4', regionLat: 26, regionLon: 52, deploymentStatus: 'in-port' },
    { name: 'USS Nowhere', hullNumber: 'DDG-1', deploymentStatus: 'deployed' },
  ];

  it('counts deployed and underway ships with a position in the theater, not ships in port', () => {
    assert.equal(countUsniVesselsInBounds(usni, iran, new Set()), 2);
  });

  it('does not count a ship the AIS stream already counted under the same name', () => {
    assert.equal(countUsniVesselsInBounds(usni, iran, new Set(['USS ABRAHAM LINCOLN'])), 1);
    assert.equal(countUsniVesselsInBounds(usni, iran, new Set(['  uss   spruance '])), 1);
  });

  it('treats a missing or malformed roster as no ships', () => {
    assert.equal(countUsniVesselsInBounds(null, iran, new Set()), 0);
    assert.equal(countUsniVesselsInBounds([null, 'x', {}], iran, new Set()), 0);
  });
});

describe('vessel history (the series ship thresholds will be calibrated on)', () => {
  const entry = (at) => ({ at, theaters: { 'baltic-theater': { ais: 15, usni: 0 } } });

  it('keeps at most one entry per hour', () => {
    const t0 = Date.UTC(2026, 10, 24, 12);
    let history = appendVesselHistory([], entry(t0));
    history = appendVesselHistory(history, entry(t0 + 10 * 60_000));
    assert.equal(history.length, 1);
    history = appendVesselHistory(history, entry(t0 + VESSEL_HISTORY_MIN_GAP_MS));
    assert.equal(history.length, 2);
  });

  it('keeps 30 days of hourly entries and drops the oldest', () => {
    const t0 = Date.UTC(2026, 10, 1);
    let history = [];
    for (let i = 0; i < VESSEL_HISTORY_MAX_ENTRIES + 5; i += 1) history = appendVesselHistory(history, entry(t0 + i * 3_600_000));
    assert.equal(history.length, VESSEL_HISTORY_MAX_ENTRIES);
    assert.equal(history[0].at, t0 + 5 * 3_600_000);
    assert.ok(VESSEL_HISTORY_MAX_ENTRIES >= 30 * 24);
  });

  it('ignores a malformed stored history instead of failing the publish', () => {
    assert.equal(appendVesselHistory('junk', entry(1)).length, 1);
    assert.equal(appendVesselHistory([null, { at: 'x' }], entry(2)).length, 1);
  });
});

describe('one writer', () => {
  it('only the relay writes the theater posture keys and their freshness marker', () => {
    const seeder = readFileSync(new URL('../scripts/seed-military-flights.mjs', import.meta.url), 'utf8');
    for (const key of ['theater-posture:sebuf:v1', 'theater_posture:sebuf:stale:v1', 'theater-posture:sebuf:backup:v1', 'seed-meta:theater-posture']) {
      assert.ok(!seeder.includes(`'${key}'`), `seed-military-flights.mjs still names ${key}`);
    }
    const relay = readFileSync(new URL('../scripts/ais-relay.cjs', import.meta.url), 'utf8');
    assert.match(relay, /require\('\.\/shared\/theater-posture\.js'\)/);
    assert.doesNotMatch(relay, /^const POSTURE_THEATERS = \[/m, 'the relay keeps its own copy of the theater table');
  });
});

// The relay's vessel functions, run against stubbed AIS reports and Redis.
const RELAY_SOURCE = readFileSync(new URL('../scripts/ais-relay.cjs', import.meta.url), 'utf8');
function extractRelayFunction(name) {
  const start = RELAY_SOURCE.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `could not find ${name} in ais-relay.cjs`);
  const bodyStart = RELAY_SOURCE.indexOf('{', RELAY_SOURCE.indexOf(')', start));
  let depth = 0;
  for (let i = bodyStart; i < RELAY_SOURCE.length; i += 1) {
    if (RELAY_SOURCE[i] === '{') depth += 1;
    if (RELAY_SOURCE[i] === '}') depth -= 1;
    if (depth === 0) {
      const isAsync = RELAY_SOURCE.slice(Math.max(0, start - 6), start) === 'async ';
      return `${isAsync ? 'async ' : ''}${RELAY_SOURCE.slice(start, i + 1)}`;
    }
  }
  throw new Error(`unterminated ${name} in ais-relay.cjs`);
}
const relayVesselFunctions = (deps) => Function(
  ...Object.keys(deps),
  `${['isStrictMilitaryVessel', 'militaryVesselsInBounds', 'recentMilitaryVesselNames', 'theaterVesselCounts', 'recordTheaterVesselHistory', 'seedTheaterPosture']
    .filter((name) => RELAY_SOURCE.includes(`function ${name}(`))
    .map(extractRelayFunction).join('\n')}
  return { theaterVesselCounts, recordTheaterVesselHistory, seedTheaterPosture };`,
)(...Object.values(deps));

const quietConsole = { log() {}, warn() {} };
const relayDeps = (overrides = {}) => ({
  candidateReports: new Map(),
  NAVAL_PREFIX_RE: /^(USS|HMS)\s/,
  POSTURE_THEATERS,
  countUsniVesselsInBounds,
  appendVesselHistory,
  VESSEL_HISTORY_KEY,
  VESSEL_HISTORY_MIN_GAP_MS,
  VESSEL_HISTORY_TTL_SECONDS,
  lastConfirmedVesselHistoryAt: null,
  upstashGet: async () => null,
  upstashSet: async () => true,
  console: quietConsole,
  ...overrides,
});

describe('relay vessel counts', () => {
  it('does not count a USNI ship in one theater when AIS reports it in another', () => {
    const iran = theater('iran-theater').bounds;
    const redSea = theater('yemen-redsea-theater').bounds;
    const mid = (b) => ({ lat: (b.north + b.south) / 2, lon: (b.east + b.west) / 2 });
    const candidateReports = new Map([[1, { name: 'USS SPRUANCE', shipType: 35, timestamp: Date.now(), ...mid(redSea) }]]);
    const usni = [{ name: 'USS Spruance', hullNumber: 'DDG-111', deploymentStatus: 'deployed', regionLat: mid(iran).lat, regionLon: mid(iran).lon }];
    const { byTheater } = relayVesselFunctions(relayDeps({ candidateReports })).theaterVesselCounts(usni, true);
    assert.deepEqual(byTheater['yemen-redsea-theater'], { ais: 1, usni: 0 });
    assert.deepEqual(byTheater['iran-theater'], { ais: 0, usni: 0 }, 'the stale USNI position counts the same ship twice');
  });

  it('records the whole roster and no AIS count while AIS is down, without scoring a ship twice', () => {
    const { bounds } = theater('iran-theater');
    const at = { lat: (bounds.north + bounds.south) / 2, lon: (bounds.east + bounds.west) / 2 };
    const candidateReports = new Map([[1, { name: 'USS SPRUANCE', shipType: 35, timestamp: Date.now(), ...at }]]);
    const usni = [{ name: 'USS Spruance', deploymentStatus: 'deployed', regionLat: at.lat, regionLon: at.lon }];
    const { byTheater, totals } = relayVesselFunctions(relayDeps({ candidateReports })).theaterVesselCounts(usni, false);
    assert.deepEqual(byTheater['iran-theater'], { usni: 1 });
    assert.equal(totals.get('iran-theater'), 1);
  });

  it('scores only the roster while AIS is down, so an AIS-only contact from before the outage drops out', () => {
    const { bounds } = theater('iran-theater');
    const at = { lat: (bounds.north + bounds.south) / 2, lon: (bounds.east + bounds.west) / 2 };
    const candidateReports = new Map([[1, { name: 'USNS EXAMPLE', shipType: 35, timestamp: Date.now(), ...at }]]);
    const { byTheater, totals } = relayVesselFunctions(relayDeps({ candidateReports })).theaterVesselCounts([], false);
    assert.deepEqual(byTheater['iran-theater'], { usni: 0 });
    assert.equal(totals.get('iran-theater'), 0, 'the score must agree with the recorded counts');
  });
});

describe('relay vessel history', () => {
  const stored = { history: Array.from({ length: 50 }, (_, i) => ({ at: i * 3_600_000, theaters: {} })) };
  const start = Date.UTC(2026, 11, 30);
  const tick = 10 * 60_000;
  const eligible = start + VESSEL_HISTORY_MIN_GAP_MS;

  function historyStore(value = null) {
    return {
      value, reads: 0, writes: 0,
      recorder() {
        return relayVesselFunctions(relayDeps({
          upstashGet: async () => { this.reads++; return this.value; },
          upstashSet: async (_key, next) => { this.writes++; this.value = next; return true; },
        })).recordTheaterVesselHistory;
      },
    };
  }

  it('skips reads only inside the confirmed gap and retains the newest 744 rows', async () => {
    const history = Array.from({ length: VESSEL_HISTORY_MAX_ENTRIES }, (_, i) => ({
      at: start - (VESSEL_HISTORY_MAX_ENTRIES - i) * 3_600_000, theaters: {},
    }));
    const store = historyStore({ history });
    const record = store.recorder();
    for (const at of [start, start, start + tick, eligible - 1]) await record(at, {});
    assert.equal(store.reads, 1);
    await record(eligible, {});
    assert.equal(store.reads, 2);
    assert.equal(store.writes, 2);
    assert.deepEqual(store.value.history, [...history.slice(2), { at: start, theaters: {} }, { at: eligible, theaters: {} }]);
  });

  it('re-reads after restart and never arms the guard from a rejected append, even at the same timestamp', async () => {
    const store = historyStore();
    await store.recorder()(start, {});
    const restarted = store.recorder();
    await restarted(start, {});
    await restarted(start + tick, {});
    assert.equal(store.reads, 3);
    assert.equal(store.writes, 1);
  });

  it('honors another writer at the boundary and preserves its row when the next append is due', async () => {
    const store = historyStore();
    const record = store.recorder();
    await record(start, {});
    const other = { at: eligible - 1, theaters: { other: { ais: 3 } } };
    store.value = { history: [other] };
    await record(eligible, {});
    assert.equal(store.writes, 1);
    await record(other.at + VESSEL_HISTORY_MIN_GAP_MS, {});
    assert.deepEqual(store.value.history, [other, { at: other.at + VESSEL_HISTORY_MIN_GAP_MS, theaters: {} }]);
  });

  it('invalidates the guard on clock rollback even if Redis rejects the older entry', async () => {
    const store = historyStore();
    const record = store.recorder();
    await record(start, {});
    await record(start - tick, {});
    await record(start + tick, {});
    assert.equal(store.reads, 3);
    assert.equal(store.writes, 1);
  });

  it('recreates deleted history on the next eligible tick without restoring local rows', async () => {
    const store = historyStore();
    const record = store.recorder();
    await record(start, {});
    store.value = null;
    await record(start + tick, {});
    assert.equal(store.value, null);
    await record(eligible, {});
    assert.deepEqual(store.value, { history: [{ at: eligible, theaters: {} }] });
  });

  it('still locks, publishes all three snapshots and updates freshness every ten minutes', async () => {
    let now = start;
    const calls = [];
    const { seedTheaterPosture } = relayVesselFunctions(relayDeps({
      Date: class extends Date { static now() { return now; } },
      crypto,
      fetchTheaterFlightsFromAdsbLol: async () => flightsIn('iran-theater', 1),
      USNI_REDIS_KEY: 'usni', envelopeRead: async () => null,
      hasRecentAisPositions: () => false, scoreTheaterPostures: calculateTheaterPostures,
      THEATER_POSTURE_SOURCE_COUNT_KEYS: { 'adsb.lol': 'adsbLol' },
      theaterPostureSourceCounts: { adsbLol: 0 }, theaterPostureLastRun: null,
      THEATER_POSTURE_LOCK_KEY: 'lock', THEATER_POSTURE_LOCK_TTL_SECONDS: 120,
      THEATER_POSTURE_LIVE_KEY: 'live', THEATER_POSTURE_LIVE_TTL: 1200,
      THEATER_POSTURE_STALE_KEY: 'stale', THEATER_POSTURE_STALE_TTL: 86400,
      THEATER_POSTURE_BACKUP_KEY: 'backup', THEATER_POSTURE_BACKUP_TTL: 604800,
      upstashSetNx: async (key) => { calls.push(key); return 'new'; },
      upstashReleaseLockIfOwner: async () => { calls.push('release'); },
      envelopeWrite: async (key) => { calls.push(key); return true; },
      upstashGet: async (key) => { calls.push(['get', key]); return null; },
      upstashSet: async (key, value, ttl) => { calls.push([key, value.fetchedAt, ttl]); return true; },
    }));
    await seedTheaterPosture();
    now += tick;
    await seedTheaterPosture();
    const publish = (at) => ['lock', 'live', 'stale', 'backup', ['seed-meta:theater-posture', at, 604800]];
    assert.deepEqual(calls, [
      ...publish(start), ['get', VESSEL_HISTORY_KEY], [VESSEL_HISTORY_KEY, undefined, VESSEL_HISTORY_TTL_SECONDS], 'release',
      ...publish(start + tick), 'release',
    ]);
  });

  it('retries on the next tick after read errors, exceptions and unconfirmed writes', async () => {
    let reads = 0;
    const writes = [];
    const { recordTheaterVesselHistory: record } = relayVesselFunctions(relayDeps({
      upstashGet: async (_key, fail) => {
        reads++;
        if (reads === 1) { fail('timeout'); return null; }
        if (reads === 2) throw new Error('read failed');
        return stored;
      },
      upstashSet: async (_key, value) => {
        writes.push(value.history.at(-1).at);
        if (writes.length === 1) throw new Error('write failed');
        return writes.length > 2;
      },
    }));
    for (let i = 0; i < 6; i++) await record(start + i * tick, {});
    assert.equal(reads, 5);
    assert.deepEqual(writes, [start + 2 * tick, start + 3 * tick, start + 4 * tick]);
  });

  it('appends to the stored history', async () => {
    const writes = [];
    const fns = relayVesselFunctions(relayDeps({ upstashGet: async () => stored, upstashSet: async (_k, v) => { writes.push(v); return true; } }));
    await fns.recordTheaterVesselHistory(60 * 3_600_000, {});
    assert.equal(writes[0].history.length, 51);
  });

  it('skips the hour instead of replacing the history when the read fails', async () => {
    const writes = [];
    const fns = relayVesselFunctions(relayDeps({
      upstashGet: async (_key, onFailure) => { onFailure?.('HTTP 503'); return null; },
      upstashSet: async (_k, v) => { writes.push(v); return true; },
    }));
    await fns.recordTheaterVesselHistory(60 * 3_600_000, {});
    assert.equal(writes.length, 0, 'a failed read overwrote the history with one entry');
  });

  it('starts a new history when the key does not exist yet', async () => {
    const writes = [];
    const fns = relayVesselFunctions(relayDeps({ upstashSet: async (_k, v) => { writes.push(v); return true; } }));
    await fns.recordTheaterVesselHistory(60 * 3_600_000, {});
    assert.equal(writes[0].history.length, 1);
  });
});

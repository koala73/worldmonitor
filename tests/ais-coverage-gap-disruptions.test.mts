// A chokepoint the active AIS feeds do not cover must not be reported as
// congested (#11665).
//
// The relay counts every ship inside a box around each chokepoint. Under Pelyr
// the Hormuz box still catches ships anchored off Dubai and Fujairah, so the
// relay reported "Strait of Hormuz, high congestion" while the map and the
// chokepoint status said the strait has no AIS coverage. The vessel snapshot
// handler is the one place every consumer reads disruptions from: the map, the
// signal aggregator, chokepoint status, the API and MCP.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { getVesselSnapshot } from '../server/worldmonitor/maritime/v1/get-vessel-snapshot.ts';
import { relayChokepointLacksAisCoverage } from '../shared/ais-coverage-gaps.js';

const MINUTE = 60_000;
const originalFetch = globalThis.fetch;
const originalNow = Date.now;
const originalRelayUrl = process.env.WS_RELAY_URL;
let clock = originalNow();

beforeEach(() => {
  // Each test starts an hour later, past the handler's snapshot cache.
  clock += 60 * MINUTE;
  Date.now = () => clock;
  process.env.WS_RELAY_URL = 'wss://relay.test';
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  Date.now = originalNow;
  if (originalRelayUrl === undefined) delete process.env.WS_RELAY_URL;
  else process.env.WS_RELAY_URL = originalRelayUrl;
});

// The names and ids the relay's CHOKEPOINTS table produces.
const congestion = (name: string, lat: number, lon: number) => ({
  id: `chokepoint-${name.toLowerCase().replace(/\s+/g, '-')}`,
  name,
  type: 'chokepoint_congestion',
  lat,
  lon,
  severity: 'high',
  changePct: 240,
  windowHours: 1,
  vesselCount: 68,
  region: name,
  description: `68 vessels in ${name}`,
});

const RELAY_DISRUPTIONS = [
  congestion('Strait of Hormuz', 26.5, 56.5),
  congestion('Suez Canal', 30.0, 32.5),
  congestion('Bab el-Mandeb Strait', 12.5, 43.5),
  congestion('Malacca Strait', 2.5, 101.5),
  {
    id: 'global-gap-spike', name: 'AIS Gap Spike Detected', type: 'gap_spike',
    lat: 0, lon: 0, severity: 'low', changePct: 10, windowHours: 1, darkShips: 1,
    description: '1 vessels returned after extended AIS silence',
  },
];

const relaySnapshot = (sources: string[]) => ({
  snapshotAt: clock,
  status: { connected: true, vessels: 10, messages: 20, currentPositionReady: true },
  sources,
  density: [],
  disruptions: RELAY_DISRUPTIONS,
  candidateReports: [],
  tankerReports: [],
});

async function disruptionNames(sources: string[]): Promise<string[]> {
  globalThis.fetch = (async () => Response.json(relaySnapshot(sources))) as typeof fetch;
  const response = await getVesselSnapshot({} as never, {
    neLat: 0, neLon: 0, swLat: 0, swLon: 0, includeCandidates: false, includeTankers: false,
  });
  assert.equal(response.dataAvailable, true);
  return (response.snapshot?.disruptions ?? []).map((d) => d.name);
}

describe('GetVesselSnapshot disruptions at chokepoints without AIS coverage', () => {
  it('drops congestion at Hormuz, Suez and Bab el-Mandeb when Pelyr is the only feed', async () => {
    assert.deepEqual(await disruptionNames(['pelyr']), ['Malacca Strait', 'AIS Gap Spike Detected']);
  });

  it('keeps them while another feed covers those straits', async () => {
    assert.deepEqual(await disruptionNames(['pelyr', 'aisstream']), RELAY_DISRUPTIONS.map((d) => d.name));
  });

  it('keeps them for a feed with no known gaps', async () => {
    assert.deepEqual(await disruptionNames(['aisstream']), RELAY_DISRUPTIONS.map((d) => d.name));
  });
});

describe('relay chokepoint names', () => {
  it('still match the names the coverage table maps', () => {
    const relay = readFileSync(new URL('../scripts/ais-relay.cjs', import.meta.url), 'utf8');
    const table = relay.slice(relay.indexOf('const CHOKEPOINTS = ['), relay.indexOf('];', relay.indexOf('const CHOKEPOINTS = [')));
    for (const name of ['Strait of Hormuz', 'Suez Canal', 'Bab el-Mandeb Strait']) {
      assert.ok(table.includes(`name: '${name}'`), `relay CHOKEPOINTS still names '${name}'`);
    }
  });
});

// The relay is where the disruptions are produced, and the military CII seeder
// reads them from it directly, so the relay must drop them too.
describe('relay detectDisruptions at chokepoints without AIS coverage', () => {
  const relay = readFileSync(new URL('../scripts/ais-relay.cjs', import.meta.url), 'utf8');
  const lift = (name: string) => {
    const match = relay.match(new RegExp(`function ${name}\\([\\s\\S]*?\\) \\{[\\s\\S]*?\\n\\}`));
    assert.ok(match, `${name}() in scripts/ais-relay.cjs`);
    return match[0];
  };
  const chokepoints = relay.match(/const CHOKEPOINTS = \[[\s\S]*?\n\];/)?.[0];
  assert.ok(chokepoints, 'CHOKEPOINTS in scripts/ais-relay.cjs');

  const detect = (sources: string[]) => {
    const api = runInNewContext(`${chokepoints}\n${lift('detectDisruptions')}\n({ CHOKEPOINTS, detectDisruptions })`, {
      Date, Math,
      chokepointBuckets: { get: () => ({ size: 68 }) },
      countDarkShips: () => 0,
      getAisSources: () => sources,
      relayChokepointLacksAisCoverage,
    });
    return { all: api.CHOKEPOINTS.map((c: { name: string }) => c.name), found: api.detectDisruptions().map((d: { name: string }) => d.name) };
  };

  it('drops Hormuz, Suez and Bab el-Mandeb when Pelyr is the only feed', () => {
    const { all, found } = detect(['pelyr']);
    assert.deepEqual(found, all.filter((name: string) => !['Strait of Hormuz', 'Suez Canal', 'Bab el-Mandeb Strait'].includes(name)));
  });

  it('keeps every chokepoint while another feed covers them', () => {
    const { all, found } = detect(['pelyr', 'aisstream']);
    assert.deepEqual(found, all);
  });
});

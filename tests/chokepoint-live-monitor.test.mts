import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { buildChokepointLiveMonitor } from '../server/worldmonitor/supply-chain/v1/get-chokepoint-status';

const SAMPLE_MONITOR_BLOB = {
  _seed: { schemaVersion: 1, fetchedAt: 1_796_268_000_000 },
  data: {
    fetchedAt: 1_796_268_000_000,
    lastPoll: '2026-12-03T03:01:20+00:00',
    hormuz: {
      summary: {
        totalCrossings: 21,
        inbound: 7,
        outbound: 14,
        outboundIran: 3,
        outboundOman: 0,
        outboundUnidentified: 11,
        inStrait: 10,
      },
      flows: {
        strait24hMbd: 0,
        strait7dAvgMbd: 0.76,
        fujairah7dAvgMbd: 3.09,
        stsExports7dAvgMbd: 1.73,
        totalMeasured7dAvgMbd: 5.58,
        gas7dAvgKt: 18.0,
        dryCargo24hKt: 183.1,
      },
      sanctionedCrossings24h: 1,
    },
    bab: {
      lastPoll: '2026-12-03T03:01:20+00:00',
      summary: {
        totalCrossings: 27,
        northbound: 17,
        southbound: 10,
        inStrait: 10,
        oilBarrels24h: 7_926_934,
        oil7dAvgMbd: 7.94,
        gasTons24h: 0,
      },
    },
  },
};

const FRESH_NOW_MS = Date.parse('2026-12-03T04:00:00Z');

describe('buildChokepointLiveMonitor', () => {
  it('maps Hormuz live flows, combined bypass total, and dark-gap counts onto hormuz_strait', () => {
    const out = buildChokepointLiveMonitor('hormuz_strait', SAMPLE_MONITOR_BLOB, FRESH_NOW_MS);
    assert.ok(out);
    assert.equal(out.in24h, 7);
    assert.equal(out.out24h, 14);
    assert.equal(out.darkOut, 11);
    assert.equal(out.oil7d, 0.76);
    assert.equal(out.bypass7d, 4.82);
  });

  it('maps Bab el-Mandeb directional crossings and oil mb/d onto bab_el_mandeb', () => {
    const out = buildChokepointLiveMonitor('bab_el_mandeb', SAMPLE_MONITOR_BLOB, FRESH_NOW_MS);
    assert.ok(out);
    assert.equal(out.in24h, 17);
    assert.equal(out.out24h, 10);
    assert.equal(out.oil7d, 7.94);
    assert.equal(out.bypass7d, 0);
  });

  it('returns undefined for stale (>6h) or future-dated monitor snapshots', () => {
    const staleNowMs = Date.parse('2026-12-03T12:00:00Z');
    assert.equal(buildChokepointLiveMonitor('hormuz_strait', SAMPLE_MONITOR_BLOB, staleNowMs), undefined);
    assert.equal(buildChokepointLiveMonitor('bab_el_mandeb', SAMPLE_MONITOR_BLOB, staleNowMs), undefined);
    const futureNowMs = Date.parse('2026-12-02T00:00:00Z');
    assert.equal(buildChokepointLiveMonitor('hormuz_strait', SAMPLE_MONITOR_BLOB, futureNowMs), undefined);
  });

  it('returns undefined for unsupported chokepoints or absent monitor payload', () => {
    assert.equal(buildChokepointLiveMonitor('suez', SAMPLE_MONITOR_BLOB, FRESH_NOW_MS), undefined);
    assert.equal(buildChokepointLiveMonitor('hormuz_strait', null, FRESH_NOW_MS), undefined);
  });
});

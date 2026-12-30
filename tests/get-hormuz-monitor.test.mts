import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { normalizeHormuzMonitorResponse } from '../server/worldmonitor/supply-chain/v1/get-hormuz-monitor';
import { buildHormuzBypassMarkers } from '../src/services/hormuz-monitor';

const FRESH_NOW_MS = Date.parse('2026-12-03T04:00:00Z');

const SAMPLE_SEED = {
  _seed: { schemaVersion: 1, fetchedAt: 1_796_268_000_000 },
  data: {
    fetchedAt: 1_796_268_000_000,
    lastPoll: '2026-12-03T03:01:20+00:00',
    hormuz: {
      bypass: {
        activeCalls: [
          {
            name: 'OLYMPIC EAGLE',
            mmsi: '538009123',
            flag: 'Marshall Islands',
            dwt: 299900,
            barrels: 2_050_000,
            hours: 22.4,
            lat: 25.125,
            lon: 56.392,
            status: 'loading',
            sanctioned: false,
          },
        ],
        stsTransfers: [
          {
            area: 'Gulf of Oman East',
            lat: 24.48,
            lon: 57.62,
            barrels: 1_820_000,
            hours: 31.2,
            closestM: 120,
            kind: 'export',
            open: true,
            big: { name: 'VLCC ALPHA', flag: 'Panama' },
            small: { name: 'SHUTTLE BETA', flag: 'Iran' },
            sanctioned: true,
          },
        ],
      },
      recentCrossings: [
        {
          name: 'GULF CARRIER',
          aisMmsi: '422000111',
          flag: 'Iran',
          dwt: 158000,
          category: 'Tanker',
          direction: 'outbound',
          transitPath: 'unidentified',
          gapHours: 14.6,
          detectedAt: '2026-12-03T02:15:00Z',
          sanctioned: true,
        },
      ],
    },
    bab: {
      recentCrossings: [
        {
          name: 'RED SEA STAR',
          aisMmsi: '636012345',
          flag: 'Liberia',
          dwt: 114000,
          category: 'Tanker',
          direction: 'northbound',
          transitPath: null,
          gapHours: 0,
          detectedAt: '2026-12-03T01:40:00Z',
          sanctioned: false,
        },
      ],
    },
  },
};

describe('getHormuzMonitor normalization & map markers', () => {
  it('normalizes Fujairah calls, Gulf of Oman STS transfers, and Hormuz/Bab crossings', () => {
    const resp = normalizeHormuzMonitorResponse(SAMPLE_SEED, FRESH_NOW_MS);
    assert.equal(resp.upstreamUnavailable, false);
    assert.equal(resp.lastPoll, '2026-12-03T03:01:20+00:00');
    assert.equal(resp.calls.length, 1);
    assert.equal(resp.calls[0]?.vesselName, 'OLYMPIC EAGLE');
    assert.equal(resp.calls[0]?.mmsi, '538009123');
    assert.equal(resp.calls[0]?.estBarrels, 2_050_000);
    assert.equal(resp.stsTransfers.length, 1);
    assert.equal(resp.stsTransfers[0]?.vesselAName, 'VLCC ALPHA');
    assert.equal(resp.stsTransfers[0]?.vesselBName, 'SHUTTLE BETA');
    assert.equal(resp.stsTransfers[0]?.closestKm, 0.12);
    assert.equal(resp.stsTransfers[0]?.sanctioned, true);
    assert.equal(resp.stsTransfers[0]?.status, 'active');
    assert.equal(resp.recentCrossings.length, 2);
    assert.equal(resp.recentCrossings[0]?.strait, 'hormuz');
    assert.equal(resp.recentCrossings[0]?.gapHours, 14.6);
    assert.equal(resp.recentCrossings[1]?.strait, 'bab_el_mandeb');
  });

  it('builds DeckGL map markers for both Fujairah calls and Gulf of Oman STS pairs', () => {
    const resp = normalizeHormuzMonitorResponse(SAMPLE_SEED, FRESH_NOW_MS);
    const markers = buildHormuzBypassMarkers(resp);
    assert.equal(markers.length, 2);
    assert.equal(markers[0]?.kind, 'fujairah');
    assert.equal(markers[0]?.title, 'OLYMPIC EAGLE');
    assert.equal(markers[1]?.kind, 'sts');
    assert.equal(markers[1]?.title, 'VLCC ALPHA ↔ SHUTTLE BETA');
    assert.equal(markers[1]?.sanctioned, true);
  });

  it('rejects null, blank, out-of-range coordinates, and non-bypass port_midsize calls', () => {
    const resp = normalizeHormuzMonitorResponse({
      _seed: { schemaVersion: 1, fetchedAt: 1_796_268_000_000 },
      data: {
        fetchedAt: 1_796_268_000_000,
        lastPoll: '2026-12-03T03:01:20+00:00',
        hormuz: {
          bypass: {
            activeCalls: [
              { name: 'NULL COORD', lat: null, lon: null, barrels: 500_000 },
              { name: 'BLANK COORD', lat: '', lon: '  ', barrels: 500_000 },
              { name: 'BAD LAT', lat: 95, lon: 56.3, barrels: 500_000 },
              { name: 'MIDSIZE CALL', lat: 25.12, lon: 56.39, status: 'port_midsize', barrels: 0 },
              { name: 'VALID CALL', lat: 25.12, lon: 56.39, barrels: 500_000 },
            ],
            stsTransfers: [
              { area: 'NULL STS', lat: null, lon: 57.1, barrels: 1_000_000 },
              { area: 'BAD LON', lat: 24.5, lon: 185, barrels: 1_000_000 },
              { area: 'VALID STS', lat: 24.48, lon: 57.62, open: true, barrels: 1_000_000 },
            ],
          },
        },
      },
    }, FRESH_NOW_MS);
    assert.equal(resp.calls.length, 1);
    assert.equal(resp.calls[0]?.vesselName, 'VALID CALL');
    assert.equal(resp.stsTransfers.length, 1);
    assert.equal(resp.stsTransfers[0]?.vesselAName, 'VALID STS');
  });

  it('marks stale (>6h) monitor snapshots as upstreamUnavailable while preserving lastPoll', () => {
    const staleNowMs = Date.parse('2026-12-03T12:00:00Z');
    const resp = normalizeHormuzMonitorResponse(SAMPLE_SEED, staleNowMs);
    assert.equal(resp.upstreamUnavailable, true);
    assert.equal(resp.lastPoll, '2026-12-03T03:01:20+00:00');
    assert.deepEqual(resp.calls, []);
    assert.deepEqual(resp.stsTransfers, []);
  });

  it('returns upstreamUnavailable=true when cache is missing', () => {
    const resp = normalizeHormuzMonitorResponse(null, FRESH_NOW_MS);
    assert.equal(resp.upstreamUnavailable, true);
    assert.deepEqual(resp.calls, []);
    assert.deepEqual(resp.stsTransfers, []);
    assert.deepEqual(resp.recentCrossings, []);
  });
});

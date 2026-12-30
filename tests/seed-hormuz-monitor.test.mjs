import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildEnvelope } from '../scripts/_seed-envelope-source.mjs';

import {
  buildSanctionsLookup,
  isVesselSanctioned,
  normalizeMonitorPayload,
  fetchHormuzMonitor,
  loadSanctionsFromRedis,
  hormuzMonitorContentMeta,
  seedOptions,
  canonicalKey,
  activationKey,
} from '../scripts/seed-hormuz-monitor.mjs';

function makeFixtureSources() {
  return {
    summary: {
      last_poll: '2026-12-03T03:01:20+00:00',
      period_hours: 24,
      total_crossings: 22,
      inbound: 7,
      outbound: 15,
      outbound_iran: 3,
      outbound_oman: 0,
      outbound_unidentified: 12,
      in_strait: 12,
      persian_gulf_ships: 1938,
      gulf_of_oman_ships: 833,
      total_ships: 2771,
      oil_export_barrels: 0,
      oil_export_crude_barrels: 0,
      oil_export_petrochem_barrels: 0,
    },
    crossingsDaily: [
      { day: '2026-12-01', direction: 'inbound', count: 9 },
      { day: '2026-12-01', direction: 'outbound', count: 14 },
      { day: '2026-12-01', direction: 'in_strait', count: 31 },
      { day: '2026-12-02', direction: 'inbound', count: 9 },
      { day: '2026-12-02', direction: 'outbound', count: 13 },
      { day: '2026-12-02', direction: 'in_strait', count: 36 },
    ],
    oilDaily: {
      days: [
        { day: '2026-11-28', crude: { barrels: 0, ships: 0 }, petrochem: { barrels: 700_000, ships: 1 }, total_barrels: 700_000 },
        { day: '2026-12-01', crude: { barrels: 0, ships: 0 }, petrochem: { barrels: 700_000, ships: 2 }, total_barrels: 700_000 },
      ],
    },
    gasDaily: {
      days: [
        { day: '2026-11-30', ships: 1, tons: 70_000 },
        { day: '2026-12-02', ships: 1, tons: 70_000 },
      ],
    },
    bypass: {
      period_barrels: 2_830_000,
      sts_export_period_barrels: 0,
      days: [
        { day: '2026-12-01', barrels: 3_500_000, calls: 2 },
        { day: '2026-12-02', barrels: 3_500_000, calls: 2 },
      ],
      calls: [
        { name: 'THALATTA', flag: 'LR', dwt: 158880, barrels: 1106361, hours: 21, lat: 25.2289, lon: 56.3947, status: 'loading', destination: 'INVAD', arrived: '2026-12-02T06:01:17+00:00', left: null },
      ],
      sts: {
        exports: [
          { day: '2026-11-29', barrels: 3_500_000, transfers: 2 },
        ],
        transfers: [
          {
            area: '23.79, 58.37', lat: 23.7851, lon: 58.3742, barrels: 2085192, new_barrels: 2085192,
            hours: 57, closest_m: 9, kind: 'export', open: false,
            start: '2026-11-30T07:31:22+00:00', end: '2026-12-02T16:01:24+00:00', departed: '2026-12-02T18:01:25+00:00',
            big: { name: 'TOKIWA', flag: 'LR', dwt: 312473, imo: null, category: 'Crude Oil Tanker' },
            small: { name: 'DARK SHADOW', flag: 'PA', dwt: 299446, imo: '9722924', category: 'Crude Oil Tanker' },
          },
        ],
      },
    },
    dryCargo: {
      period: { in_tons: 30_680, out_tons: 152_397, ships_in: 4, ships_out: 9 },
      days: [
        { day: '2026-12-02', in_tons: 67_365, out_tons: 107_697, tons: 175_062, ships: 13 },
      ],
    },
    crossings: [
      { crossing_id: 10148, ship_name: 'EMMA BULK', ais_mmsi: '477204800', flag: 'HK', dwt: 53195, ship_category: 'Bulk Carrier', direction: 'outbound', transit_path: 'unidentified', gap_hours: 0.5, destination: 'FUJAIRAH', detected_at: '2026-12-03T03:01:21+00:00' },
      { crossing_id: 10149, ship_name: 'SANCTIONED TANKER', ais_mmsi: '422000001', flag: 'IR', dwt: 150000, ship_category: 'Crude Oil Tanker', direction: 'outbound', transit_path: 'iran', gap_hours: 18.5, destination: 'UNKNOWN', detected_at: '2026-12-03T01:01:21+00:00' },
    ],
    babSummary: {
      last_poll: '2026-12-03T03:01:20+00:00',
      period_hours: 24,
      total_crossings: 27,
      northbound: 18,
      southbound: 9,
      in_strait: 10,
      red_sea_ships: 378,
      gulf_of_aden_ships: 130,
      total_ships: 518,
      oil_barrels: 7_917_596,
      oil_north_barrels: 4_399_915,
      oil_south_barrels: 3_517_681,
      gas_tons: 0,
    },
    babDaily: {
      days: [
        { day: '2026-12-02', northbound: 24, southbound: 9, in_strait: 32, ships: 957, oil_bbl: 7_000_000, oil_north_bbl: 4_500_000, oil_south_bbl: 2_500_000, gas_tons: 0 },
      ],
    },
    babCrossings: [
      { crossing_id: 3520, ship_name: 'TRIUMPH', flag: 'MH', dwt: 115000, ship_category: 'Crude Oil Tanker', direction: 'northbound', transit_path: null, gap_hours: 69.5, destination: 'SUEZ', detected_at: '2026-12-03T02:01:24+00:00' },
    ],
  };
}

describe('seed-hormuz-monitor', () => {
  it('normalizes Hormuz flows, bypass, STS, Bab el-Mandeb, and commercial-safe sanctions screening', () => {
    const sanctions = [
      { id: 'OFAC:1', name: 'SANCTIONED TANKER', et: 'vessel', cc: ['IR'], pr: ['IRAN'], ids: ['imo:9722924'] },
      { id: 'OFAC:2', name: 'EMMA BULK', et: 'company', cc: ['HK'], pr: ['TEST'] }, // company, not vessel
    ];

    const payload = normalizeMonitorPayload(makeFixtureSources(), sanctions, 1_796_268_000_000);

    assert.equal(canonicalKey, 'supply_chain:hormuz_monitor:v1');
    assert.equal(activationKey, 'seed-activated:supply-chain:hormuz-monitor');
    assert.equal(payload.lastPoll, '2026-12-03T03:01:20+00:00');
    assert.equal(payload.hormuz.summary.totalCrossings, 22);
    assert.equal(payload.hormuz.summary.outboundIran, 3);
    assert.equal(payload.hormuz.summary.outboundUnidentified, 12);

    // 7-day averages zero-fill missing dates: 1.4M / 7 = 0.20 mb/d, 7.0M / 7 = 1.00 mb/d, 3.5M / 7 = 0.50 mb/d
    assert.equal(payload.hormuz.flows.strait7dAvgMbd, 0.2);
    assert.equal(payload.hormuz.flows.fujairah24hMbd, 2.83);
    assert.equal(payload.hormuz.flows.fujairah7dAvgMbd, 1);
    assert.equal(payload.hormuz.flows.stsExports7dAvgMbd, 0.5);
    assert.equal(payload.hormuz.flows.totalMeasured7dAvgMbd, 1.7);
    assert.equal(payload.hormuz.flows.gas7dAvgKt, 20);
    assert.equal(payload.hormuz.flows.dryCargo24hKt, 183.1);

    // Sanctions match: vessel name match on crossing + IMO match on STS transfer; non-vessel company ignored
    assert.equal(payload.hormuz.sanctionedCrossings24h, 1);
    assert.equal(payload.hormuz.recentCrossings[0].sanctioned, false);
    assert.equal(payload.hormuz.recentCrossings[1].sanctioned, true);
    assert.equal(payload.hormuz.bypass.stsTransfers[0].sanctioned, true);
    assert.equal(payload.hormuz.sanctionsSource, 'OFAC/US-CSL/SEMA (WorldMonitor)');

    // Bab el-Mandeb normalized alongside Hormuz
    assert.equal(payload.bab.summary.totalCrossings, 27);
    assert.equal(payload.bab.summary.oilBarrels24h, 7_917_596);
    assert.equal(payload.bab.summary.oil7dAvgMbd, 1);
    assert.equal(payload.bab.recentCrossings.length, 1);

    assert.equal(seedOptions.validateFn(payload), true);
    assert.equal(seedOptions.declareRecords(payload), 3); // 2 hormuz days + 1 bab day
  });

  it('rejects malformed summaries and handles missing sanctions gracefully', () => {
    assert.throws(() => normalizeMonitorPayload({ summary: {} }), /missing or invalid last_poll/);
    const lookup = buildSanctionsLookup(null);
    assert.equal(lookup.loaded, false);
    assert.equal(isVesselSanctioned(lookup, { imo: '9722924', name: 'ANY' }), false);
    assert.equal(seedOptions.validateFn({ lastPoll: '', hormuz: {} }), false);
  });

  it('fetches core endpoints and tolerates optional endpoint failures', async () => {
    const fx = makeFixtureSources();
    const routes = {
      '/api/summary?hours=24': fx.summary,
      '/api/crossings/daily?days=30': fx.crossingsDaily,
      '/api/oil_export/daily?days=30': fx.oilDaily,
      '/api/gas_export/daily?days=30': fx.gasDaily,
      '/api/bypass?hours=24': fx.bypass,
      '/api/dry_cargo?hours=24': fx.dryCargo,
    };
    const mockFetch = async (url) => {
      const path = new URL(url).pathname + new URL(url).search;
      if (path in routes) {
        return new Response(JSON.stringify(routes[path]), { status: 200 });
      }
      return new Response('unavailable', { status: 503 });
    };

    const result = await fetchHormuzMonitor({}, mockFetch, async () => null);
    assert.equal(result.hormuz.summary.totalCrossings, 22);
    assert.equal(result.bab, null);
    assert.deepEqual(result.hormuz.recentCrossings, []);
    assert.equal(result.hormuz.sanctionedCrossings24h, null);
  });

  it('anchors all 7-day averages to the shared lastPoll reporting date', () => {
    const fx = makeFixtureSources();
    // Sparse route with only a 3-week-old shipment must contribute 0 to the current 7-day average
    fx.bypass.sts.exports = [{ day: '2026-11-10', barrels: 7_000_000, transfers: 4 }];
    const payload = normalizeMonitorPayload(fx, null, 1_796_268_000_000);
    assert.equal(payload.hormuz.flows.stsExports7dAvgMbd, 0);
    assert.equal(payload.hormuz.flows.totalMeasured7dAvgMbd, 1.2); // 0.2 strait + 1.0 fujairah + 0 sts
  });

  it('counts sanctioned crossings across the full 24h sample beyond the 50-row recentCrossings cap', () => {
    const fx = makeFixtureSources();
    fx.crossings = Array.from({ length: 65 }, (_, i) => ({
      crossing_id: 1000 + i,
      ship_name: i === 60 ? 'SANCTIONED TANKER' : `CLEAN VESSEL ${i}`,
      direction: 'outbound',
      detected_at: '2026-12-03T01:00:00+00:00',
    }));
    const sanctions = [{ id: 'OFAC:1', name: 'SANCTIONED TANKER', et: 'vessel' }];
    const payload = normalizeMonitorPayload(fx, sanctions, 1_796_268_000_000);
    assert.equal(payload.hormuz.recentCrossings.length, 50);
    assert.equal(payload.hormuz.sanctionedCrossings24h, 1);
  });

  it('unwraps upstashCommand { result } responses when loading sanctions from Redis', async () => {
    const entities = [{ id: 'OFAC:1', name: 'SANCTIONED TANKER', et: 'vessel' }];
    const wrapped = buildEnvelope({ fetchedAt: Date.now(), recordCount: entities.length, sourceVersion: 'fixture',
      schemaVersion: 1, state: 'OK', groupId: crypto.randomUUID(), data: entities });
    for (const value of [entities, wrapped]) {
      const loaded = await loadSanctionsFromRedis(
        async () => ({ result: JSON.stringify(value) }),
        { restUrl: 'https://example.upstash.io', token: 'test' },
      );
      assert.deepEqual(loaded, entities);
    }
  });

  it('extracts contentMeta from lastPoll and rejects non-parseable lastPoll in validateFn', () => {
    const payload = normalizeMonitorPayload(makeFixtureSources(), null, 1_796_268_000_000);
    const meta = hormuzMonitorContentMeta(payload);
    assert.equal(meta.newestItemAt, Date.parse('2026-12-03T03:01:20+00:00'));
    assert.equal(meta.oldestItemAt, meta.newestItemAt);
    assert.equal(hormuzMonitorContentMeta({ lastPoll: 'not-a-date' }), null);
    assert.equal(seedOptions.validateFn({ ...payload, lastPoll: 'not-a-date' }), false);
    assert.equal(seedOptions.maxContentAgeMin, 360);
  });

  it('excludes partial current UTC day from 7-day averages to prevent midnight dips', () => {
    const fx = makeFixtureSources();
    // Adding a partial-day 2026-12-03 row must not shift or dilute the 7d average anchored on 2026-12-02
    fx.bypass.days.push({ day: '2026-12-03', barrels: 100_000, calls: 1 });
    const payload = normalizeMonitorPayload(fx, null, 1_796_268_000_000);
    assert.equal(payload.hormuz.flows.fujairah7dAvgMbd, 1);
  });

  it('filters out port_midsize calls, stale >7d historical records, and null/out-of-bounds coordinates', () => {
    const fx = makeFixtureSources();
    fx.bypass.calls.push(
      { name: 'MIDSIZE NON-BYPASS', lat: 25.1, lon: 56.3, status: 'port_midsize', arrived: '2026-12-02T00:00:00Z', left: '2026-12-02T12:00:00Z', barrels: 0 },
      { name: 'MONTH OLD CALL', lat: 25.1, lon: 56.3, status: 'counted', arrived: '2026-11-01T00:00:00Z', left: '2026-11-02T00:00:00Z', barrels: 1_000_000 },
      { name: 'NULL COORD CALL', lat: null, lon: null, status: 'loading', arrived: '2026-12-02T00:00:00Z', left: null, barrels: 500_000 },
      { name: 'BAD LAT CALL', lat: 95, lon: 56.3, status: 'loading', arrived: '2026-12-02T00:00:00Z', left: null, barrels: 500_000 },
    );
    fx.bypass.sts.transfers.push(
      { area: 'OLD STS', lat: 24.4, lon: 57.5, open: false, start: '2026-10-28T00:00:00Z', end: '2026-10-30T00:00:00Z', barrels: 1_000_000 },
      { area: 'RECENT DEPARTED STS', lat: 24.5, lon: 57.6, open: false, start: '2026-11-23T00:00:00Z', end: '2026-11-25T00:00:00Z', departed: '2026-12-02T00:00:00Z', barrels: 1_500_000, big: { name: 'EXPORT VLCC' } },
      { area: 'NULL COORD STS', lat: null, lon: 57.5, open: true, start: '2026-12-02T00:00:00Z', end: null, barrels: 1_000_000 },
    );
    const payload = normalizeMonitorPayload(fx, null, 1_796_268_000_000);
    assert.equal(payload.hormuz.bypass.activeCalls.length, 1);
    assert.equal(payload.hormuz.bypass.activeCalls[0].name, 'THALATTA');
    assert.equal(payload.hormuz.bypass.stsTransfers.length, 2);
    assert.equal(payload.hormuz.bypass.stsTransfers[0].big.name, 'TOKIWA');
    assert.equal(payload.hormuz.bypass.stsTransfers[1].area, 'RECENT DEPARTED STS');
  });
});

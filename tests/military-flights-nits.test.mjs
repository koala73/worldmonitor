import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  sanitizeCallsign,
  wingbitsAreasToStates,
  filterMilitaryFlights,
} from '../scripts/seed-military-flights.mjs';

describe('military flight seeder sanitization and Wingbits staleness', () => {
  it('strips unprogrammed placeholder-only callsigns like @@@@@@@@', () => {
    assert.equal(sanitizeCallsign('@@@@@@@@'), '');
    assert.equal(sanitizeCallsign('  ---  '), '');
    assert.equal(sanitizeCallsign('  RCH123  '), 'RCH123');
    assert.equal(sanitizeCallsign(''), '');
    assert.equal(sanitizeCallsign(null), '');
  });

  it('replaces @@@@@@@@ callsigns with UNKN-<HEX> in built flight records', () => {
    const state = [
      'ae1234',
      '@@@@@@@@',
      'United States',
      null,
      Math.floor(Date.now() / 1000),
      -77.0,
      38.9,
      9000,
      false,
      220,
      90,
      0,
      null,
      null,
      '1200',
      { source: 'adsb.lol', authoritativeMilitary: true },
    ];
    const { flights } = filterMilitaryFlights([state]);
    assert.equal(flights.length, 1);
    assert.equal(flights[0].callsign, 'UNKN-AE12');
  });

  it('drops Wingbits tracks older than 10 minutes and keeps the freshest report per hex', () => {
    const nowMs = Date.parse('2026-12-05T12:00:00.000Z');
    const areas = [
      {
        alias: 'region-a',
        data: [
          {
            h: 'ae0001',
            f: 'RCH01',
            la: 35.0,
            lo: 33.0,
            ra: new Date(nowMs - 15 * 60 * 1000).toISOString(),
          },
          {
            h: 'ae0002',
            f: 'RCH02',
            la: 35.1,
            lo: 33.1,
            ra: new Date(nowMs - 4 * 60 * 1000).toISOString(),
          },
          {
            h: 'ae0003',
            f: '@@@@@@@@',
            la: 35.2,
            lo: 33.2,
            ra: new Date(nowMs - 30 * 1000).toISOString(),
          },
        ],
      },
      {
        alias: 'region-b',
        data: [
          {
            h: 'ae0002',
            f: 'RCH02',
            la: 35.5,
            lo: 33.5,
            ra: new Date(nowMs - 60 * 1000).toISOString(),
          },
          {
            h: 'ae0002',
            f: 'RCH02',
            ra: new Date(nowMs - 10 * 1000).toISOString(),
          },
        ],
      },
    ];

    const rows = wingbitsAreasToStates(areas, nowMs);
    assert.equal(rows.length, 2);

    const byHex = new Map(rows.map((r) => [r[0], r]));
    assert.equal(byHex.has('ae0001'), false, 'stale Wingbits track (>10m) must be dropped');
    assert.equal(byHex.get('ae0002')[6], 35.5, 'newer report across overlapping areas must win');
    assert.equal(byHex.get('ae0003')[1], '', 'placeholder callsign must be sanitized to empty');
  });

  it('gives undated Wingbits rows lowest precedence against dated reports and parses numeric-string ra and ISO ts', () => {
    const nowMs = Date.parse('2026-12-05T12:00:00.000Z');
    const twoMinAgoMs = nowMs - 2 * 60 * 1000;
    const oneMinAgoSec = Math.floor((nowMs - 60 * 1000) / 1000);
    const areas = [
      {
        alias: 'region-a',
        data: [
          // Dated first, undated later in region-b: dated must win.
          { h: 'ae0101', f: 'RCH11', la: 36.1, lo: 34.1, ra: new Date(twoMinAgoMs).toISOString() },
          // Undated first, dated later in region-b: dated must replace undated.
          { h: 'ae0102', f: 'RCH12', la: 36.2, lo: 34.2 },
          // Numeric-string ra (epoch seconds).
          { h: 'ae0103', f: 'RCH13', la: 36.3, lo: 34.3, ra: String(oneMinAgoSec) },
          // ISO-string ts.
          { h: 'ae0104', f: 'RCH14', la: 36.4, lo: 34.4, ts: new Date(twoMinAgoMs).toISOString() },
          // Malformed ra / ts must be rejected, not defaulted to nowMs.
          { h: 'ae0105', f: 'RCH15', la: 36.5, lo: 34.5, ra: 'not-a-date' },
          { h: 'ae0106', f: 'RCH16', la: 36.6, lo: 34.6, ts: 'not-a-date' },
          // Undated standalone row is kept with null timestamp rather than fabricated nowMs.
          { h: 'ae0107', f: 'RCH17', la: 36.7, lo: 34.7 },
          // Mixed-case hex deduplicates against lowercase hex across overlapping regions.
          { h: 'AE0108', f: 'RCH18', la: 36.8, lo: 34.8, ra: new Date(twoMinAgoMs).toISOString() },
          // Far-future clock skew (>2m ahead of nowMs) must be rejected.
          { h: 'ae0109', f: 'RCH19', la: 36.9, lo: 34.9, ra: new Date(nowMs + 10 * 60 * 1000).toISOString() },
        ],
      },
      {
        alias: 'region-b',
        data: [
          { h: 'ae0101', f: 'RCH11', la: 99.0, lo: 99.0 },
          { h: 'ae0102', f: 'RCH12', la: 37.2, lo: 35.2, ra: new Date(twoMinAgoMs).toISOString() },
          { h: 'ae0108', f: 'RCH18', la: 37.8, lo: 35.8, ra: String(oneMinAgoSec) },
        ],
      },
    ];

    const rows = wingbitsAreasToStates(areas, nowMs);
    const byHex = new Map(rows.map((r) => [r[0], r]));

    assert.equal(byHex.get('ae0101')[6], 36.1, 'undated overlap must not overwrite a dated report');
    assert.equal(byHex.get('ae0102')[6], 37.2, 'dated overlap must replace an earlier undated report');
    assert.equal(byHex.get('ae0103')[4], oneMinAgoSec, 'numeric-string ra must parse to epoch seconds');
    assert.equal(byHex.get('ae0104')[4], twoMinAgoMs / 1000, 'ISO-string ts must parse to epoch seconds');
    assert.equal(byHex.has('ae0105'), false, 'non-finite ra must be rejected');
    assert.equal(byHex.has('ae0106'), false, 'non-finite ts must be rejected');
    assert.equal(byHex.get('ae0107')[4], null, 'undated row must not be stamped with nowMs');
    assert.equal(byHex.get('ae0108')[6], 37.8, 'mixed-case icao24 must normalize and deduplicate');
    assert.equal(byHex.has('ae0109'), false, 'future-skewed Wingbits track (>2m) must be rejected');
  });
});

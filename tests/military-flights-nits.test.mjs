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
});

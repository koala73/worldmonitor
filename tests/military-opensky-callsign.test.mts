import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isMilitaryCallsign } from '../server/worldmonitor/military/v1/_shared.ts';

describe('OpenSky military callsign classification', () => {
  it('does not flag commercial airliners with 1-2 digit flight numbers as military', () => {
    const airlineCallsigns = [
      'KZR12', // Air Astana
      'ETH22', // Ethiopian Airlines
      'ANZ5',  // Air New Zealand
      'QFA1',  // Qantas
      'VIR9',  // Virgin Atlantic
      'EIN44', // Aer Lingus
      'UZB10', // Uzbekistan Airways
      'RAM33', // Royal Air Maroc
      'JST12', // Jetstar
      'VJC45', // VietJet Air
      'SCX88', // Sun Country
      'ICE7',  // Icelandair
      'BAW12', // British Airways
      'DLH45', // Lufthansa
      'AEE12', // Aegean Airlines (must not match short prefix AE)
      'RFI99', // Non-military prefix starting with RF + letter
    ];

    for (const cs of airlineCallsigns) {
      assert.equal(isMilitaryCallsign(cs), false, `${cs} should not be flagged as military`);
    }
  });

  it('recognizes explicit military prefixes and digit-followed short prefixes', () => {
    const militaryCallsigns = [
      'RCH123',
      'REACH42',
      'SHELL01',
      'NATO01',
      'USAF1',
      'GAF123',
      'RAF45',
      'PLAAF01',
      'AE1234',
      'PAT25',
      'SAM99',
      'RF01',
      ' rch88 ',
    ];

    for (const cs of militaryCallsigns) {
      assert.equal(isMilitaryCallsign(cs), true, `${cs} should be recognized as military`);
    }
  });

  it('rejects empty, null, undefined, and placeholder-only callsigns', () => {
    for (const cs of [null, undefined, '', '   ', '@@@@@@@@']) {
      assert.equal(isMilitaryCallsign(cs), false);
    }
  });
});

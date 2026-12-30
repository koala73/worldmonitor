import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { MILITARY_HEX_RANGES, identifyByCallsign, isKnownMilitaryHex } from '@/config/military';

// Lives under tests/dom because src/config/military.ts reads import.meta.env at
// module scope, which only the Vite pipeline provides. The seeder does not
// export HEX_RANGES, so its table is read as text.
const seederSource = readFileSync(resolve(process.cwd(), 'scripts/seed-military-flights.mjs'), 'utf8');

function seederHexRanges(country: string): { start: string; end: string }[] {
  const row = new RegExp(`\\{ start: '([0-9A-F]{6})', end: '([0-9A-F]{6})', operator: '[a-z]+', country: '${country}' \\}`, 'g');
  return [...seederSource.matchAll(row)].map(match => ({ start: match[1]!, end: match[2]! }));
}

function clientHexRanges(country: string): { start: string; end: string }[] {
  return MILITARY_HEX_RANGES.filter(range => range.country === country).map(({ start, end }) => ({ start, end }));
}

describe('client military tables vs commercial airliners', () => {
  it('does not treat commercial or civil callsigns as military', () => {
    expect(identifyByCallsign('SVA123')).toBeUndefined();
    expect(identifyByCallsign('ELAL008')).toBeUndefined();
    expect(identifyByCallsign('TUR5KM')).toBeUndefined();
    expect(identifyByCallsign('THK101')).toBeUndefined();
  });

  it('still identifies military callsigns', () => {
    expect(identifyByCallsign('RSAF112')?.description).toBe('Royal Saudi Air Force');
    expect(identifyByCallsign('TURAF21')?.description).toBe('Turkish Air Force');
    expect(identifyByCallsign('IAF681')?.operator).toBe('iaf');
    expect(identifyByCallsign('RCH871')?.operator).toBe('usaf');
  });

  it('does not treat the Emirates 777 A6-EQA as UAE military', () => {
    expect(isKnownMilitaryHex('896430')).toBeUndefined();
  });

  it('still matches hex codes inside the narrowed ranges', () => {
    expect(isKnownMilitaryHex('896900')?.country).toBe('UAE');
    expect(isKnownMilitaryHex('06A2A0')?.country).toBe('Qatar');
    expect(isKnownMilitaryHex('350010')?.country).toBe('Spain');
    expect(isKnownMilitaryHex('C2D123')?.country).toBe('Canada');
  });

  it.each(['Spain', 'UAE', 'Qatar', 'Canada'])('uses the seeder hex ranges for %s', (country) => {
    const seeded = seederHexRanges(country);
    expect(seeded.length).toBeGreaterThan(0);
    expect(clientHexRanges(country)).toEqual(seeded);
  });
});

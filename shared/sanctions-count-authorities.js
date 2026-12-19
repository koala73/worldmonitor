// Sources whose designations are merged into sanctions:country-counts:v1 by
// scripts/seed-sanctions-pressure.mjs. Keep this mapping in sync with
// PRESSURE_SOURCES so the country brief wording names every counted authority.
export const SANCTIONS_COUNT_SOURCE_AUTHORITIES = Object.freeze({
  SDN: 'US OFAC',
  CONSOLIDATED: 'US OFAC',
  'sema-ca': 'Canada SEMA',
  'eu-fsf': 'EU',
  'uk-fcdo': 'UK',
  'un-sc': 'UN',
});

export const SANCTIONS_COUNT_AUTHORITIES = Object.freeze([
  'US OFAC',
  'Canada SEMA',
  'EU',
  'UK',
  'UN',
]);

export const SANCTIONS_COUNT_AUTHORITIES_TEXT = 'US OFAC, Canada SEMA, EU, UK and UN';

/**
 * Validate that every source merged into the country counts has an authority
 * label. Throws when a new source is added without updating the brief wording.
 * @param {readonly string[]} sources
 */
export function assertSanctionsCountSourcesMapped(sources) {
  const unmapped = [...new Set(sources.filter((source) => !(source in SANCTIONS_COUNT_SOURCE_AUTHORITIES)))];
  if (unmapped.length) {
    throw new Error(`Sanctions country counts include unmapped source(s): ${unmapped.join(', ')}`);
  }
  return SANCTIONS_COUNT_AUTHORITIES_TEXT;
}

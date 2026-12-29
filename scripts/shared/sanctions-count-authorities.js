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
 * Validate that the sources merged into the country counts match the mapped
 * authority table. Throws when a source is added or removed without updating
 * the brief wording.
 * @param {readonly string[]} sources
 */
export function assertSanctionsCountSourcesMapped(sources) {
  const sourceSet = new Set(sources);
  const unmapped = [...sourceSet].filter((source) => !Object.hasOwn(SANCTIONS_COUNT_SOURCE_AUTHORITIES, source));
  if (unmapped.length) {
    throw new Error(`Sanctions country counts include unmapped source(s): ${unmapped.join(', ')}`);
  }
  const missing = Object.keys(SANCTIONS_COUNT_SOURCE_AUTHORITIES).filter((source) => !sourceSet.has(source));
  if (missing.length) {
    throw new Error(`Sanctions country counts are missing mapped source(s): ${missing.join(', ')}`);
  }
  return SANCTIONS_COUNT_AUTHORITIES_TEXT;
}

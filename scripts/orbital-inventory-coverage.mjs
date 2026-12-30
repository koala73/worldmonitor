#!/usr/bin/env node
// Reports how many active satellites the sensor inventory names, per profile,
// and how many belong to imaging families it leaves out on purpose.
//
// Usage: node scripts/orbital-inventory-coverage.mjs [names.json]
// names.json is a CelesTrak GP JSON array (gp.php?GROUP=active&FORMAT=json) or
// the recorded { active: [[noradId, name]] } fixture, which is the default.

import { readFileSync } from 'node:fs';
import { isMainModule } from './lib/main-module.mjs';
import { SENSOR_INVENTORY_VERSION, SENSOR_PROFILES, matchSensorProfile } from './shared/orbital/sensor-profiles.js';

const DEFAULT_NAMES = new URL('../tests/fixtures/orbital/celestrak-names-2026-11-14.json', import.meta.url);
const GEOSTATIONARY_REASON = 'A geostationary imager has no passes, so it never appears in a next-pass list. '
  + 'WorldMonitor names one only where it shows that satellite\'s frames (GIBS or EUMETSAT); a row without frames '
  + 'would count as an image source in the evidence timeline.';

export const EXCLUDED_FAMILIES = Object.freeze([
  {
    family: 'PlanetScope',
    pattern: '^FLOCK ',
    reason: 'About 110 active Doves would fill every per-satellite next-pass list. Naming them needs one grouped '
      + 'constellation line in the popup, evidence sheet and point-pass tool.',
    sources: ['https://www.eoportal.org/satellite-missions/planetscope'],
  },
  {
    family: 'SPOT-7',
    pattern: '^SPOT 7$',
    reason: 'Ceased operations on 17 March 2023.',
    sources: ['https://www.eoportal.org/satellite-missions/spot-6-7'],
  },
  {
    family: 'Metop-SGA1',
    pattern: '^METOP-SGA1$',
    reason: 'Still commissioning, and it carries METimage rather than the AVHRR the Metop row describes.',
    sources: ['https://space.oscar.wmo.int/satellites/view/metop_sg_a1'],
  },
  {
    family: 'Fengyun-3A / 3B / 3C',
    pattern: '^FENGYUN 3[A-C]$',
    reason: 'Inactive.',
    sources: [
      'https://space.oscar.wmo.int/satellites/view/fy_3a',
      'https://space.oscar.wmo.int/satellites/view/fy_3b',
      'https://space.oscar.wmo.int/satellites/view/fy_3c',
    ],
  },
  {
    family: 'Fengyun-4',
    pattern: '^FENGYUN 4[A-C]$',
    reason: `FY-4A is inactive, FY-4B's AGRI imager failed on 30 July 2026 and FY-4C is commissioning. ${GEOSTATIONARY_REASON}`,
    sources: ['https://space.oscar.wmo.int/satellites/view/fy_4b'],
  },
  {
    family: 'GEO-KOMPSAT-2A, INSAT-3DR / 3DS, Elektro-L, Meteosat Second Generation',
    pattern: '^(GEO-KOMPSAT-2A|INSAT-3D[RS]|ELEKTRO-L \\d+|METEOSAT-(9|10|11) )',
    reason: GEOSTATIONARY_REASON,
    sources: ['https://www.eumetsat.int/our-satellites/meteosat-series'],
  },
  {
    family: 'GOES-16 / 17, Himawari-8, INSAT-3D',
    pattern: '^(GOES 1[67]|HIMAWARI-8|INSAT-3D)$',
    reason: `Stand-by or back-up spares that send no routine imagery. ${GEOSTATIONARY_REASON}`,
    sources: [
      'https://space.oscar.wmo.int/satellites/view/goes_16',
      'https://space.oscar.wmo.int/satellites/view/goes_17',
      'https://space.oscar.wmo.int/satellites/view/himawari_8',
      'https://space.oscar.wmo.int/satellites/view/insat_3d',
    ],
  },
]);

const EXCLUDED = EXCLUDED_FAMILIES.map((entry) => [new RegExp(entry.pattern), entry]);

export function readActiveNames(json) {
  return Array.isArray(json) ? json.map((record) => [Number(record.NORAD_CAT_ID), String(record.OBJECT_NAME)]) : json.active;
}

export function excludedFamilyOf(name) {
  const normalized = String(name ?? '').trim().toUpperCase();
  return EXCLUDED.find(([pattern]) => pattern.test(normalized))?.[1] ?? null;
}

export function inventoryCoverage(active) {
  const byProfile = Object.fromEntries(SENSOR_PROFILES.map((profile) => [profile.id, 0]));
  const excluded = Object.fromEntries(EXCLUDED_FAMILIES.map((entry) => [entry.family, 0]));
  let matched = 0;
  for (const [noradId, name] of active) {
    const profile = matchSensorProfile(noradId, name);
    if (profile) {
      matched += 1;
      byProfile[profile.id] += 1;
      continue;
    }
    const family = excludedFamilyOf(name);
    if (family) excluded[family.family] += 1;
  }
  return { active: active.length, matched, byProfile, excluded };
}

function main() {
  const path = process.argv[2] ?? DEFAULT_NAMES;
  const report = inventoryCoverage(readActiveNames(JSON.parse(readFileSync(path, 'utf8'))));
  console.log(`Inventory ${SENSOR_INVENTORY_VERSION}: ${report.matched} of ${report.active} active satellites profiled`);
  for (const [id, count] of Object.entries(report.byProfile)) console.log(`  ${id.padEnd(28)} ${count}`);
  console.log('Left out on purpose:');
  for (const entry of EXCLUDED_FAMILIES) console.log(`  ${entry.family}: ${report.excluded[entry.family]} active. ${entry.reason}`);
}

if (isMainModule(import.meta.url, process.argv[1])) main();

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import {
  SENSOR_CATEGORIES,
  SENSOR_INVENTORY_VERSION,
  SENSOR_PROFILES,
  matchSensorProfile,
} from '../shared/orbital/sensor-profiles.js';

import { findPasses, footprintBand, parseOrbitElements } from '../shared/orbital/pass-geometry.js';
import type { OmmRecord, Pass } from '../shared/orbital/pass-geometry.js';
import { decidePassTier } from '../shared/orbital/tiers.js';
import { EXCLUDED_FAMILIES, excludedFamilyOf, inventoryCoverage } from '../scripts/orbital-inventory-coverage.mjs';
import { GIBS_DAILY_MOSAICS } from '../src/services/orbital/archive-gibs.ts';

const readFixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/orbital/${name}`, import.meta.url), 'utf8'));
const { records } = readFixture('celestrak-gp-2026-11-13.json') as { records: OmmRecord[] };
const { records: widened } = readFixture('celestrak-gp-2026-11-14.json') as { records: OmmRecord[] };
// Every active CelesTrak name on 2026-11-14, plus every SATCAT record named YAOGAN (payloads and debris).
const names = readFixture('celestrak-names-2026-11-14.json') as {
  active: Array<[number, string]>;
  yaoganSatcat: Array<[number, string, 'PAY' | 'DEB', string | null]>;
};
const GCAT = 'https://planet4589.org/space/gcat/data/cat/psatcat.html';
const DAY = 86_400_000;

describe('sensor profile inventory', () => {
  it('carries a version', () => {
    assert.match(SENSOR_INVENTORY_VERSION, /^\d{4}-\d{2}-\d{2}\.\d+$/);
  });

  it('cites an https source for every row and uses a known category', () => {
    for (const profile of SENSOR_PROFILES) {
      assert.ok(profile.sources.length > 0, `${profile.id} cites a source`);
      for (const source of profile.sources) assert.equal(new URL(source).protocol, 'https:', `${profile.id} source ${source}`);
      assert.ok(SENSOR_CATEGORIES.includes(profile.category), `${profile.id} category ${profile.category}`);
    }
  });

  it('keeps profile ids and NORAD ids unique', () => {
    const ids = SENSOR_PROFILES.map((profile) => profile.id);
    assert.equal(new Set(ids).size, ids.length);
    const norad = SENSOR_PROFILES.flatMap((profile) => profile.noradIds);
    assert.equal(new Set(norad).size, norad.length);
  });

  it('gives open missions a publication delay', () => {
    for (const profile of SENSOR_PROFILES) {
      if (profile.category === 'open-optical' || profile.category === 'open-radar') assert.ok((profile.archiveWaitHours ?? 0) > 0, `${profile.id} archive wait`);
    }
  });

  it('marks a daily mosaic exactly on the weather satellites whose GIBS mosaic Orbital Watch shows', () => {
    const shown = new Set(GIBS_DAILY_MOSAICS.map((layer) => layer.noradId));
    const marked = SENSOR_PROFILES.filter((profile) => profile.dailyMosaic === true);
    for (const profile of marked) {
      assert.equal(profile.category, 'weather-polar', profile.id);
      for (const noradId of profile.noradIds) assert.ok(shown.has(noradId), `${profile.id} ${noradId} has a mosaic`);
    }
    assert.deepEqual(new Set(marked.flatMap((profile) => profile.noradIds)), shown);
  });

  it('states resolution, daylight need and archive collection on every row', () => {
    for (const profile of SENSOR_PROFILES) {
      assert.ok(profile.resolutionM === null || profile.resolutionM > 0, `${profile.id} resolution`);
      assert.equal(typeof profile.daylight, 'boolean', `${profile.id} daylight`);
      assert.ok(profile.archive === null || typeof profile.archive === 'string', `${profile.id} archive`);
      if (profile.category.endsWith('-optical')) assert.equal(profile.daylight, true, `${profile.id} is passive optical`);
      if (profile.category.endsWith('-radar') || profile.category === 'open-lidar') assert.equal(profile.daylight, false, `${profile.id} brings its own illumination`);
    }
  });

  it('cites a mission document, not only the catalogue, for every stated number', () => {
    for (const profile of SENSOR_PROFILES) {
      const states = profile.resolutionM !== null || (profile.footprint.kind === 'steerable' && !profile.footprint.assumed);
      if (states) assert.ok(profile.sources.some((source) => source !== GCAT), `${profile.id} cites where its numbers come from`);
    }
  });

  it('profiles ICESat-2 as a lidar altimeter and VIIRS on Suomi NPP, NOAA-20 and NOAA-21', () => {
    const icesat = SENSOR_PROFILES.find((profile) => profile.id === 'icesat-2');
    assert.equal(icesat?.category, 'open-lidar');
    assert.deepEqual(icesat?.noradIds, [43613]);
    assert.deepEqual(SENSOR_PROFILES.find((profile) => profile.id === 'viirs')?.noradIds, [37849, 43013]);
    assert.deepEqual(SENSOR_PROFILES.find((profile) => profile.id === 'noaa-21')?.noradIds, [54234]);
  });

  it('waits at least the measured 95th-percentile publication lag of the quickest archive', () => {
    const { publicationLag } = JSON.parse(readFileSync(new URL('../docs/audits/orbital-live-check-2026-11-14.json', import.meta.url), 'utf8')) as {
      publicationLag: Record<string, { waitHours: number | null }>;
    };
    for (const id of ['sentinel-2', 'sentinel-1', 'landsat']) {
      const measured = publicationLag[id]?.waitHours;
      assert.ok(typeof measured === 'number' && measured > 0, `${id} lag was measured`);
      const profile = SENSOR_PROFILES.find((p) => p.id === id)!;
      assert.ok(profile.archiveWaitHours! >= measured, `${id} waits ${profile.archiveWaitHours} h, measured ${measured} h`);
    }
    assert.equal(SENSOR_PROFILES.find((p) => p.id === 'landsat')!.archiveWaitHours, publicationLag.landsat!.waitHours, 'Landsat is set from the measurement');
  });

  it('assigns the expected past-pass tier to every new sensor family', () => {
    const expectedTiers: Record<string, string> = {
      nisar: 'likely-imaged',
      'sentinel-3': 'likely-imaged',
      'noaa-21': 'passed-overhead',
      metop: 'passed-overhead',
      'fengyun-3': 'passed-overhead',
      'radarsat-2': 'within-reach',
      'qps-sar': 'within-reach',
      strix: 'within-reach',
      satellogic: 'within-reach',
      pelican: 'within-reach',
      spot: 'within-reach',
      'geoeye-1': 'within-reach',
      tanager: 'within-reach',
      cbers: 'within-reach',
      resourcesat: 'within-reach',
      'resurs-p': 'within-reach',
      rcm: 'within-reach',
      alos: 'within-reach',
      saocom: 'within-reach',
      // ICESat-2 is open-lidar (not in OPEN), so past passes report passed-overhead rather than likely-imaged.
      'icesat-2': 'passed-overhead',
    };
    const nowMs = Date.parse('2026-11-14T12:00:00Z');
    const daylightPass = {
      timeMs: nowMs - 3_600_000,
      inFootprint: true,
      sunElevationDeg: 35,
      coverage: true,
    } as Pass;

    for (const [id, expectedKind] of Object.entries(expectedTiers)) {
      const profile = SENSOR_PROFILES.find((p) => p.id === id);
      assert.ok(profile, `profile ${id} exists`);
      assert.equal(
        decidePassTier(daylightPass, profile, { status: 'unanswered' }, nowMs).kind,
        expectedKind,
        `${id} past pass tier`,
      );
    }
  });

  it('keeps converted SAR incidence bands and Sentinel-3 tilted swath inside their real ground reach', () => {
    const alos = SENSOR_PROFILES.find((p) => p.id === 'alos')!;
    const alosBand = footprintBand(alos.footprint, 628);
    assert.ok(Math.abs(alosBand.nearKm - 80.5) < 2, `ALOS near edge ${alosBand.nearKm.toFixed(1)} km`);
    assert.ok(Math.abs(alosBand.farKm - 1245) < 5, `ALOS far edge ${alosBand.farKm.toFixed(1)} km (not ~2743 km horizon)`);

    const s3 = SENSOR_PROFILES.find((p) => p.id === 'sentinel-3')!;
    const s3Band = footprintBand(s3.footprint, 815);
    assert.equal(s3Band.nearKm, 0);
    assert.equal(s3Band.farKm, 335, 'Sentinel-3 east-half symmetric reach stays 335 km (not 635 km)');

    const r2 = SENSOR_PROFILES.find((p) => p.id === 'radarsat-2')!;
    const r2Band = footprintBand(r2.footprint, 798);
    assert.ok(Math.abs(r2Band.nearKm - 256) < 3, `RADARSAT-2 near edge ${r2Band.nearKm.toFixed(1)} km`);
    assert.ok(Math.abs(r2Band.farKm - 764) < 5, `RADARSAT-2 far edge ${r2Band.farKm.toFixed(1)} km (not ~1015 km)`);

    const rcm = SENSOR_PROFILES.find((p) => p.id === 'rcm')!;
    const rcmBand = footprintBand(rcm.footprint, 600);
    assert.ok(Math.abs(rcmBand.nearKm - 198) < 3, `RCM near edge ${rcmBand.nearKm.toFixed(1)} km`);
    assert.ok(Math.abs(rcmBand.farKm - 599) < 5, `RCM far edge ${rcmBand.farKm.toFixed(1)} km (not ~742 km)`);
  });
});

describe('recorded CelesTrak names', () => {
  it('matches the expected number of active satellites per family', () => {
    const counts: Record<string, number> = {};
    for (const [noradId, name] of names.active) {
      const profile = matchSensorProfile(noradId, name);
      if (profile) counts[profile.id] = (counts[profile.id] ?? 0) + 1;
    }
    assert.deepEqual(counts, {
      'sentinel-2': 3, 'sentinel-1': 3, landsat: 2, nisar: 1, 'sentinel-3': 3,
      modis: 2, viirs: 2, 'noaa-21': 1, metop: 2, 'fengyun-3': 5, 'icesat-2': 1,
      capella: 11, iceye: 60, umbra: 7, 'terrasar-x': 2, 'radarsat-2': 1, 'qps-sar': 12, strix: 11,
      worldview: 9, pleiades: 4, skysat: 14, blacksky: 16, superview: 7, 'jilin-1': 34,
      satellogic: 21, pelican: 10, spot: 1, 'geoeye-1': 1, tanager: 2,
      gaofen: 10, 'gaofen-3': 3, kompsat: 4, 'kompsat-5': 1, rasat: 1,
      cbers: 2, resourcesat: 2, 'resurs-p': 2, rcm: 3, alos: 2, saocom: 2,
      yaogan: 36, 'gaofen-military': 20, 'russian-reconnaissance': 22, 'sar-lupe': 1,
      'cosmo-skymed': 7, paz: 1, gokturk: 2, cartosat: 7,
      iss: 1, goes: 2, himawari: 1, 'meteosat-third-generation': 1,
    });
  });

  it('leaves each excluded family unprofiled and counts it in the coverage report', () => {
    const report = inventoryCoverage(names.active);
    assert.equal(report.matched, 381);
    for (const entry of EXCLUDED_FAMILIES) {
      const members = names.active.filter(([, name]) => excludedFamilyOf(name) === entry);
      assert.ok(members.length > 0, `${entry.family} names an active satellite`);
      for (const [noradId, name] of members) assert.equal(matchSensorProfile(noradId, name), null, name);
      assert.equal(report.excluded[entry.family], members.length, entry.family);
    }
  });

  it('lists only satellites that are active today by NORAD id', () => {
    const active = new Set(names.active.map(([noradId]) => noradId));
    for (const profile of SENSOR_PROFILES) {
      for (const noradId of profile.noradIds) assert.ok(active.has(noradId), `${profile.id} ${noradId} is active`);
    }
  });

  it('matches Yaogan imaging payloads, not debris or the signals-intelligence triplets', () => {
    const matched = names.yaoganSatcat.filter(([noradId, name]) => matchSensorProfile(noradId, name)?.id === 'yaogan');
    assert.ok(matched.every(([, , type]) => type === 'PAY'), 'no debris matches');
    assert.ok(matched.some(([, name]) => name === 'RSS-1 (YAOGAN-1)'));
    for (const name of ['YAOGAN-9 01A', 'YAOGAN-30 02C', 'YAOGAN OBJECT A', 'YAOGAN-1 DEB', 'YAOGAN 25C DEB']) {
      assert.equal(matchSensorProfile(999_999, name), null, name);
    }
    const kosmos = names.active.filter(([noradId, name]) => name.startsWith('COSMOS') && !matchSensorProfile(noradId, name));
    assert.ok(kosmos.length > 0, 'Kosmos navigation and communications payloads stay unprofiled');
  });
});

describe('next passes for the widened inventory', () => {
  const satellite = (name: string) => {
    const omm = widened.find((record) => record.OBJECT_NAME === name);
    assert.ok(omm, `fixture has ${name}`);
    const elements = parseOrbitElements(omm);
    const profile = matchSensorProfile(elements.noradId, elements.name);
    assert.ok(profile, `${name} has a profile`);
    return { elements, profile };
  };
  const now = Date.parse('2026-11-14T12:00:00Z');

  it('gives ICESat-2 a next pass over Lake Mead as an opportunity', () => {
    const { elements, profile } = satellite('ICESAT-2');
    // Its 91-day repeat leaves no fixture track over the lake until the 30 November crossing of Boulder Basin.
    const lookupAt = Date.parse('2026-11-21T00:00:00Z');
    const result = findPasses({ elements, profile, point: { lat: 36.1, lon: -114.8 }, window: { start: lookupAt, end: lookupAt + 10 * DAY }, now: lookupAt });
    assert.equal(result.status, 'ok');
    const next = result.passes.find((pass) => pass.inFootprint);
    assert.ok(next, 'the beam envelope crosses Boulder Basin within the window');
    assert.equal(next.time.slice(0, 10), '2026-11-30');
    assert.equal(next.opportunity, true);
    assert.deepEqual(decidePassTier(next, profile, null, lookupAt), { kind: 'opportunity' });
  });

  for (const name of ['SUOMI NPP', 'NOAA 20 (JPSS-1)']) {
    it(`gives ${name} a daily VIIRS mosaic`, () => {
      const { elements, profile } = satellite(name);
      const result = findPasses({ elements, profile, point: { lat: -1.29, lon: 36.82 }, window: { start: now - DAY, end: now }, now });
      const tiers = result.passes.filter((pass) => pass.inFootprint).map((pass) => decidePassTier(pass, profile, null, now).kind);
      assert.ok(tiers.includes('daily-mosaic'), `${name} tiers: ${tiers.join(', ')}`);
    });
  }
});

describe('matchSensorProfile', () => {
  it('matches every fixture satellite', () => {
    for (const omm of records) assert.ok(matchSensorProfile(omm.NORAD_CAT_ID, omm.OBJECT_NAME), omm.OBJECT_NAME);
  });

  it('prefers the NORAD id over the name', () => {
    assert.equal(matchSensorProfile(40697, 'LANDSAT 9')?.id, 'sentinel-2');
  });

  it('falls back to the name pattern for a satellite not yet listed by id', () => {
    assert.equal(matchSensorProfile(999_999, 'SENTINEL-2D')?.id, 'sentinel-2');
    assert.equal(matchSensorProfile(999_999, 'yaogan-45')?.id, 'yaogan');
    assert.equal(matchSensorProfile(999_999, 'CAPELLA-30 (ACADIA-20)')?.id, 'capella');
    assert.equal(matchSensorProfile(999_999, 'YAOGAN-60 02')?.id, 'yaogan');
    assert.equal(matchSensorProfile(999_999, 'ICEYE-X99')?.id, 'iceye');
    assert.equal(matchSensorProfile(999_999, 'LEGION 7')?.id, 'worldview');
  });

  const recordedNames: Record<string, string[]> = {
    nisar: ['NISAR'],
    'sentinel-3': ['SENTINEL-3A', 'SENTINEL-3C'],
    'noaa-21': ['NOAA 21 (JPSS-2)'],
    metop: ['METOP-B', 'METOP-C'],
    'fengyun-3': ['FENGYUN 3D', 'FENGYUN 3H'],
    'radarsat-2': ['RADARSAT-2'],
    'qps-sar': ['QPS-SAR-5 (TSUKUYOMI-I)', 'QPS-SAR-20 (WADATSUMI-II)'],
    strix: ['STRIX-1', 'STRIX-12'],
    satellogic: ['NUSAT-26 (M SOMERVILLE)', 'NUSAT-64 (GLADYS WEST)'],
    pelican: ['PELICAN-1', 'PELICAN-12'],
    spot: ['SPOT 6'],
    'geoeye-1': ['GEOEYE 1'],
    tanager: ['TANAGER-1', 'TANAGER-2'],
    cbers: ['CBERS 4', 'CBERS 4A'],
    resourcesat: ['RESOURCESAT-2', 'RESOURCESAT-2A'],
    'resurs-p': ['RESURS-P 4', 'RESURS-P 5'],
    rcm: ['RCM-1', 'RCM-3'],
    alos: ['ALOS-2', 'ALOS-4 (DAICHI-4)'],
    saocom: ['SAOCOM 1A', 'SAOCOM 1B'],
  };
  for (const [id, recorded] of Object.entries(recordedNames)) {
    it(`matches recorded ${id} names without a NORAD id`, () => {
      for (const name of recorded) assert.equal(matchSensorProfile(999_999, name)?.id, id, name);
    });
  }

  it('leaves look-alike names of other satellites unprofiled', () => {
    for (const name of ['SNUSAT-2', 'SPOT 7', 'METOP-SGA1', 'FENGYUN 3C', 'FENGYUN 4B', 'NOAA 19', 'IRS-P5 (CARTOSAT-1)']) {
      assert.equal(matchSensorProfile(999_999, name), null, name);
    }
  });

  it('returns null for an unprofiled satellite', () => {
    assert.equal(matchSensorProfile(999_999, 'STARLINK-1007'), null);
    assert.equal(matchSensorProfile(999_999, null), null);
  });
});

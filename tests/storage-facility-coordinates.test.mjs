import { strict as assert } from 'node:assert';
import { describe, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ABOVE_GROUND_TYPES,
  assessSite,
  classify,
  clusterTanks,
  densestTank,
  elementPoint,
  haversineKm,
  parseArgs,
  tagMatches,
} from '../scripts/check-storage-facility-coordinates.mjs';
import { validateRegistry } from '../scripts/_storage-facility-registry.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const registryPath = resolve(__dirname, '../scripts/data/storage-facilities.json');
const raw = readFileSync(registryPath, 'utf-8');
const registry = JSON.parse(raw);
const facilities = Object.values(registry.facilities);
const aboveGround = facilities.filter((f) => ABOVE_GROUND_TYPES.has(f.facilityType));

/**
 * The coordinate text as written in the file. JSON.parse drops trailing
 * zeros, so precision has to be read from the source text, not the number.
 */
function rawLocation(id) {
  const start = raw.indexOf(`"id": "${id}"`);
  assert.ok(start >= 0, `${id} not found in registry text`);
  const m = /"location":\s*\{\s*"lat":\s*(-?\d+(?:\.\d+)?),\s*"lon":\s*(-?\d+(?:\.\d+)?)\s*\}/.exec(raw.slice(start));
  assert.ok(m, `${id} has no location in registry text`);
  return { lat: m[1], lon: m[2] };
}

const decimals = (s) => (s.includes('.') ? s.split('.')[1].length : 0);

describe('storage registry: above-ground coordinates', () => {
  test('covers the 129 above-ground facilities', () => {
    assert.equal(aboveGround.length, 129);
  });

  test('every above-ground facility stores four or more decimals on both axes', () => {
    const coarse = aboveGround
      .map((f) => ({ id: f.id, ...rawLocation(f.id) }))
      .filter((l) => decimals(l.lat) < 4 || decimals(l.lon) < 4);
    assert.deepEqual(coarse, [], 'two-decimal coordinates are a town, not a site');
  });

  test('no two above-ground facilities share a coordinate', () => {
    const seen = new Map();
    const shared = [];
    for (const f of aboveGround) {
      const key = `${f.location.lat},${f.location.lon}`;
      if (seen.has(key)) shared.push(`${seen.get(key)} = ${f.id} @ ${key}`);
      else seen.set(key, f.id);
    }
    assert.deepEqual(shared, [], 'each facility sits on its own tanks');
  });

  test('every above-ground facility records where its coordinate came from', () => {
    for (const f of aboveGround) {
      assert.ok(['openstreetmap', 'manual'].includes(f.locationSource), `${f.id} locationSource=${f.locationSource}`);
      if (f.locationSource === 'manual') {
        assert.match(f.locationRef ?? '', /^https:\/\//, `${f.id} manual placement needs a locationRef URL`);
      }
      if (f.locationRef !== undefined) assert.match(f.locationRef, /^https:\/\//, `${f.id} locationRef`);
    }
  });

  test('every site recorded without OSM tanks names the source it was placed from', () => {
    const flagged = aboveGround.filter((f) => f.siteTanksInOsm === false);
    assert.ok(flagged.length > 0);
    for (const f of flagged) assert.match(f.locationRef ?? '', /^https:\/\//, f.id);
  });

  test('floating LNG units are never placed on onshore tank clusters', () => {
    // A ship has no mapped tanks, so a tank-cluster proposal lands on the
    // neighbouring oil or chemical terminal (Klaipėda went 7 km north).
    const floating = aboveGround.filter((f) => /\b(FSRU|FLNG)\b/.test(f.name));
    assert.ok(floating.length > 0);
    const snapped = floating.filter((f) => f.locationSource !== 'manual' && f.siteTanksInOsm !== false).map((f) => f.id);
    assert.deepEqual(snapped, [], 'place each FSRU/FLNG at its berth with a locationRef and siteTanksInOsm: false');
  });

  test('registry credits OpenStreetMap for the derived coordinates', () => {
    assert.match(registry.source, /© OpenStreetMap contributors/);
    assert.match(registry.locationLicence ?? '', /ODbL/);
  });

  test('validateRegistry rejects an unknown locationSource', () => {
    assert.equal(validateRegistry(registry), true);
    const bad = structuredClone(registry);
    const first = aboveGround[0].id;
    bad.facilities[first].locationSource = 'guess';
    assert.equal(validateRegistry(bad), false);
    const noRef = structuredClone(registry);
    noRef.facilities[first].locationSource = 'manual';
    delete noRef.facilities[first].locationRef;
    assert.equal(validateRegistry(noRef), false);
    const badRef = structuredClone(registry);
    badRef.facilities[first].locationRef = 'osm way 1';
    assert.equal(validateRegistry(badRef), false);
    const flagNoRef = structuredClone(registry);
    flagNoRef.facilities[first].siteTanksInOsm = false;
    delete flagNoRef.facilities[first].locationRef;
    assert.equal(validateRegistry(flagNoRef), false, 'a site whose tanks are not in OSM needs a locationRef');
    const flagTrue = structuredClone(registry);
    flagTrue.facilities[first].siteTanksInOsm = true;
    assert.equal(validateRegistry(flagTrue), false, 'siteTanksInOsm is only ever recorded as false');
  });
});

describe('check-storage-facility-coordinates helpers', () => {
  const tank = (lat, lon, tags = {}, areaM2 = 200) => ({ lat, lon, areaM2, tags: { man_made: 'storage_tank', ...tags } });

  test('classify follows the four rows of the #12264 table', () => {
    assert.equal(classify(0, 0), 'unmapped');
    assert.equal(classify(0, 40), 'miss');
    assert.equal(classify(9, 40), 'partial');
    assert.equal(classify(10, 40), 'on-site');
  });

  test('haversineKm: one hundredth of a degree of latitude is about 1.1 km', () => {
    assert.ok(Math.abs(haversineKm(51.95, 4.05, 51.96, 4.05) - 1.112) < 0.01);
  });

  test('clusterTanks links neighbours and splits distant groups', () => {
    const a = [tank(10, 10), tank(10.001, 10), tank(10.002, 10)];
    const b = [tank(10.1, 10), tank(10.101, 10)];
    const clusters = clusterTanks([...a, ...b]).map((c) => c.length).sort();
    assert.deepEqual(clusters, [2, 3]);
  });

  test('densestTank picks a real tank, never the empty midpoint of two lobes', () => {
    const west = [tank(0, 0), tank(0, 0.001), tank(0, 0.002)];
    const east = [tank(0, 0.05), tank(0, 0.051)];
    const pool = [...west, ...east];
    const { tank: best } = densestTank(pool, pool, 1);
    assert.ok(pool.includes(best));
    assert.ok(west.includes(best), 'the denser lobe wins');
  });

  test('elementPoint sizes ways from their bounding box and nodes as small tanks', () => {
    const way = elementPoint({ type: 'way', bounds: { minlat: 0, minlon: 0, maxlat: 0.0008, maxlon: 0.0008 }, tags: {} });
    assert.ok(Math.abs(way.lat - 0.0004) < 1e-9);
    assert.ok(way.areaM2 > 6000 && way.areaM2 < 7000, String(way.areaM2));
    const node = elementPoint({ type: 'node', lat: 1, lon: 2, tags: {} });
    assert.ok(node.areaM2 < 200);
    assert.equal(elementPoint({ type: 'way', tags: {} }), null);
  });

  test('assessSite prefers a few large tanks over many small ones when nothing is named', () => {
    const facility = { id: 'x', name: 'Example LNG Terminal', operator: 'Nobody', location: { lat: 0, lon: 0 } };
    const lng = [0, 1, 2].map((i) => tank(0.05, i * 0.001, {}, 5000));
    const chemical = Array.from({ length: 30 }, (_, i) => tank(-0.04, i * 0.0003, {}, 150));
    const result = assessSite(facility, [...lng, ...chemical], []);
    assert.ok(result.proposal.lat > 0.04, JSON.stringify(result.proposal));
  });

  test('tagMatches ignores generic words and matches operator names', () => {
    const facility = { name: 'Zeebrugge LNG Terminal', operator: 'Fluxys' };
    assert.deepEqual(tagMatches(facility, [{ tags: { operator: 'Fluxys LNG' } }]), ['fluxys']);
    assert.deepEqual(tagMatches(facility, [{ tags: { name: 'Oil Terminal' } }]), []);
  });

  test('assessSite moves a missed point onto a named cluster over a larger anonymous one', () => {
    const facility = { id: 'x', name: 'Example LNG Terminal', operator: 'Acme Gas', location: { lat: 0, lon: 0 } };
    const named = [tank(0.05, 0, { operator: 'Acme' }), tank(0.0505, 0, { operator: 'Acme' })];
    const anonymous = [0, 1, 2, 3, 4, 5].map((i) => tank(-0.04, i * 0.001));
    const result = assessSite(facility, [...named, ...anonymous], []);
    assert.equal(result.row, 'miss');
    assert.deepEqual(result.proposal.tagMatches, ['acme']);
    assert.ok(result.proposal.lat > 0.04);
    assert.ok(result.proposal.tanksWithin3 >= 2);
  });

  test('assessSite keeps an on-site point within 3 km even when a named cluster lies further away', () => {
    const facility = { id: 'x', name: 'Example Crude Hub', operator: 'Acme', location: { lat: 0, lon: 0 } };
    const local = [0, 1, 2, 3].map((i) => tank(0.001 * i, 0.001, {}, 3000));
    const named = [tank(0.06, 0, { operator: 'Acme' }, 3000)];
    const result = assessSite(facility, [...local, ...named], []);
    assert.equal(result.row, 'on-site');
    assert.equal(result.proposal.mode, 'refine');
    assert.ok(result.proposal.moveKm <= 3, JSON.stringify(result.proposal));
    assert.equal(result.proposal.alternative.tagMatches[0], 'acme', 'the named cluster is reported, not chosen');
    assert.equal(result.proposal.clusterSize, 4, 'clusterSize describes the cluster the point sits on');
  });

  test('assessSite reports no alternative when the refined point sits on the only cluster', () => {
    const facility = { id: 'x', name: 'Example Crude Hub', operator: 'Acme', location: { lat: 0, lon: 0 } };
    const local = [0, 1, 2, 3].map((i) => tank(0.001 * i, 0.001, {}, 3000));
    const result = assessSite(facility, local, []);
    assert.equal(result.proposal.mode, 'refine');
    assert.equal(result.proposal.alternative, null);
  });

  test('assessSite counts every tank within 3 km of a relocated point', () => {
    const facility = { id: 'x', name: 'Example Crude Hub', operator: 'Acme', location: { lat: 0.1, lon: 0 } };
    const tanks = [
      tank(0, 0, { operator: 'Acme' }),
      tank(0.001, 0, { operator: 'Acme' }),
      tank(0.026, 0),
      tank(0.0275, 0),
    ];
    const result = assessSite(facility, tanks, []);
    assert.equal(result.proposal.mode, 'relocate');
    const { lat, lon } = result.proposal;
    const expected = tanks.filter((t) => haversineKm(lat, lon, t.lat, t.lon) <= 3).length;
    assert.equal(result.proposal.tanksWithin3, expected, JSON.stringify(result.proposal));
  });

  test('assessSite reports a site whose own tanks are not in OSM as unmapped, not as a miss on foreign tanks', () => {
    const facility = { id: 'x', name: 'X', operator: 'Y', siteTanksInOsm: false, location: { lat: 0, lon: 0 } };
    const foreign = [0, 1, 2].map((i) => tank(0.08 + 0.001 * i, 0, { name: 'Cement silo' }, 3000));
    assert.deepEqual(assessSite(facility, foreign, []), { row: 'unmapped', within3: 0, within15: 3, proposal: null });
    const neighbour = [tank(0.001, 0, { name: 'Oil terminal' }, 3000)];
    assert.deepEqual(assessSite(facility, [...neighbour, ...foreign], []), { row: 'unmapped', within3: 1, within15: 4, proposal: null },
      'a neighbour\'s tank within 3 km is not the site\'s own');
  });

  test('the Overpass cache defaults to the gitignored repo .cache, not the shared temp directory', () => {
    assert.equal(parseArgs([]).cacheDir, resolve(__dirname, '../.cache/storage-osm'));
  });

  test('assessSite reports unmapped with no proposal', () => {
    const facility = { id: 'x', name: 'X', operator: 'Y', location: { lat: 0, lon: 0 } };
    assert.deepEqual(assessSite(facility, [], []), { row: 'unmapped', within3: 0, within15: 0, proposal: null });
  });
});

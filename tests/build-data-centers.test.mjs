import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  SP_REPRINT_NOTICE,
  buildDataset,
  dropNestedBuildings,
  mergePnnl,
  parseCsv,
  parsePnnlCsv,
  parseQleverTsv,
  serializeDataset,
} from '../scripts/build-data-centers.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HEADER = 'o\tk\tname\toperator\tc';
const osmRow = (kind, id, key, name, operator, lon, lat) =>
  [`<https://www.openstreetmap.org/${kind}/${id}>`, `"${key}"`, name ? JSON.stringify(name) : '', operator ? JSON.stringify(operator) : '',
    `"POINT(${lon} ${lat})"^^<http://www.opengis.net/ont/geosparql#wktLiteral>`].join('\t');
const CSV_HEAD = 'latitude,longitude,Country_Name,Averaged Datacenter IT Power,Other';
const csv = (...rows) => [CSV_HEAD, ...rows].join('\n');

describe('OSM half of build-data-centers', () => {
  it('merges one element matched by several tags into one feature', () => {
    const rows = parseQleverTsv([
      HEADER,
      osmRow('way', 5, 'telecom', 'Alpha DC', 'Alpha', 10.123456, 50.5),
      osmRow('way', 5, 'building', '', '', 10.123456, 50.5),
    ].join('\n'));
    assert.equal(rows.length, 1);
    assert.deepEqual([...rows[0].keys].sort(), ['building', 'telecom']);
    assert.equal(rows[0].name, 'Alpha DC');
    assert.equal(rows[0].operator, 'Alpha');
  });

  it('skips malformed rows and non-point centroids', () => {
    const tsv = [HEADER, 'garbage', osmRow('node', 1, 'telecom', 'ok', '', 1, 2), '<https://example.com/x>\t"a"\t\t\t"POINT(1 2)"', 'a\tb'].join('\n');
    assert.deepEqual(parseQleverTsv(tsv).map((r) => r.id), ['n1']);
  });

  it('drops unnamed building-only outbuildings within 300 m of another feature, keeps isolated and named ones', () => {
    const rows = parseQleverTsv([
      HEADER,
      osmRow('node', 1, 'telecom', 'Campus', '', 8.0, 50.0),
      osmRow('way', 2, 'building', '', '', 8.001, 50.0),
      osmRow('way', 3, 'building', '', '', 9.0, 50.0),
      osmRow('way', 4, 'building', 'Named annex', '', 8.001, 50.0005),
    ].join('\n'));
    assert.deepEqual(dropNestedBuildings(rows).map((r) => r.id).sort(), ['n1', 'w3', 'w4']);
  });

  it('does not let two unnamed buildings erase each other', () => {
    const rows = parseQleverTsv([HEADER, osmRow('way', 1, 'building', '', '', 8.0, 50.0), osmRow('way', 2, 'building', '', '', 8.0005, 50.0)].join('\n'));
    assert.equal(dropNestedBuildings(rows).length, 2);
  });
});

describe('PNNL half of build-data-centers', () => {
  it('keeps a site under 50 kW as a non-zero MW figure', () => {
    const rows = parsePnnlCsv(csv('11.84301,-4.80102,Burkina Faso,5.5,x'));
    assert.equal(rows[0].mw, 0.006);
    const osm = [{ id: 'n1', lat: 11.84301, lon: -4.80102, keys: new Set(['telecom']), name: 'Small', operator: '' }];
    assert.equal(mergePnnl(osm, rows).power.get('n1'), 0.006);
  });

  it('finds an OSM site in the adjacent latitude cell that degree arithmetic would skip', () => {
    // 69.5 / 0.01 floors to 6950, but (69.5 - 0.01) / 0.01 floors to 6948, skipping 6949 where 69.4985 sits (166 m away).
    const osm = [{ id: 'n1', lat: 69.4985, lon: 8, keys: new Set(['telecom']), name: 'North', operator: '' }];
    const { power, extra } = mergePnnl(osm, [{ lat: 69.5, lon: 8, country: 'Norway', mw: 2 }]);
    assert.deepEqual(extra, []);
    assert.equal(power.get('n1'), 2);
  });

  it('merges a 451 row into an OSM site 399 m away even when they are two grid columns apart at high latitude', () => {
    // At 69 deg N, 0.01 deg of longitude is ~398 m, so 0.00999 and 0.02001 sit two 0.01-deg cells apart.
    const osm = [{ id: 'n1', lat: 69, lon: 0.02001, keys: new Set(['telecom']), name: 'North', operator: '' }];
    const { power, extra } = mergePnnl(osm, [{ lat: 69, lon: 0.00999, country: 'Norway', mw: 5 }]);
    assert.deepEqual(extra, []);
    assert.equal(power.get('n1'), 5);
  });

  it('parses quoted CSV fields with commas and doubled quotes', () => {
    assert.deepEqual(parseCsv('a,b\r\n"x, y","say ""hi"""\n1,2'), [['a', 'b'], ['x, y', 'say "hi"'], ['1', '2']]);
  });

  it('converts kW to MW kept to the kW, keeps NaN/empty as null, and skips rows without coordinates', () => {
    const rows = parsePnnlCsv(csv(
      '38.0,-8.8,"Korea, Republic of",3750,x',
      '10,20,Spain,NaN,x',
      '11,21,France,,x',
      ',,Nowhere,5,x',
      '95,0,Bad lat,5,x',
    ));
    assert.deepEqual(rows, [
      { lat: 38, lon: -8.8, country: 'Korea, Republic of', mw: 3.75 },
      { lat: 10, lon: 20, country: 'Spain', mw: null },
      { lat: 11, lon: 21, country: 'France', mw: null },
    ]);
  });

  it('fails loudly when the archive loses a column', () => {
    assert.throws(() => parsePnnlCsv('latitude,longitude\n1,2'), /missing column/);
  });

  it('sums power onto the nearest OSM dot within 400 m and makes the rest their own dots', () => {
    const osm = parseQleverTsv([HEADER, osmRow('node', 1, 'telecom', 'A', '', 8.0, 50.0), osmRow('node', 2, 'telecom', 'B', '', 8.003, 50.0)].join('\n'));
    const pnnl = parsePnnlCsv(csv(
      '50.0001,8.0001,Germany,1500,x', // nearest A
      '50.0,8.0005,Germany,2200,x', // nearest A (~36 m), summed
      '50.0,8.0029,Germany,5000,x', // nearest B
      '50.0,8.0016,Germany,9000,x', // 114 m from A but 100 m from B: nearest wins, joins B
      '51.0,9.0,Germany,NaN,x', // alone
    ));
    const { power, extra } = mergePnnl(osm, pnnl);
    assert.equal(power.get('n1'), 3.7);
    assert.equal(power.get('n2'), 14);
    assert.deepEqual(extra, [[51, 9, 'Germany', null]]);
  });

  it('does not attach a 451 row more than 400 m from every OSM dot', () => {
    const osm = parseQleverTsv([HEADER, osmRow('node', 1, 'telecom', 'A', '', 8.0, 50.0)].join('\n'));
    const { power, extra } = mergePnnl(osm, parsePnnlCsv(csv('50.0,8.01,Germany,1000,x')));
    assert.equal(power.size, 0);
    assert.equal(extra.length, 1);
  });
});

describe('dataset output', () => {
  const osm = parseQleverTsv([HEADER, osmRow('way', 9, 'telecom', 'Zed', '', 1.1234567, 2.7654321), osmRow('node', 3, 'telecom', ' Bee ', '', 3, 4)].join('\n'));
  const pnnl = parsePnnlCsv(csv('2.7654,1.1235,Fooland,2000,x', '30,30,Barland,100,x'));

  it('is sorted, 5-decimal, deterministic, and carries both licences', () => {
    const dataset = buildDataset(osm, pnnl, '2026-12-11');
    assert.deepEqual(dataset.features, [['n3', 4, 3, 'Bee', '', null], ['w9', 2.76543, 1.12346, 'Zed', '', 2]]);
    assert.deepEqual(dataset.facilities451.features, [[30, 30, 'Barland', 0.1]]);
    const [osmSource, pnnlSource] = dataset.sources;
    assert.equal(osmSource.license, 'ODbL-1.0');
    assert.equal(osmSource.attribution, '© OpenStreetMap contributors');
    assert.equal(pnnlSource.license, 'CC-BY-4.0');
    assert.equal(pnnlSource.attribution, SP_REPRINT_NOTICE);
    assert.equal(serializeDataset(dataset), serializeDataset(buildDataset(osm, pnnl, '2026-12-11')));
  });
});

describe('committed public/data/data-centers.json', () => {
  const dataset = JSON.parse(readFileSync(resolve(ROOT, 'public/data/data-centers.json'), 'utf8'));

  it('carries both licences and the exact S&P reprint notice', () => {
    const [osm, pnnl] = dataset.sources;
    assert.equal(osm.license, 'ODbL-1.0');
    assert.equal(osm.attribution, '© OpenStreetMap contributors');
    assert.equal(osm.url, 'https://www.openstreetmap.org/copyright');
    assert.equal(pnnl.license, 'CC-BY-4.0');
    assert.equal(pnnl.url, 'https://doi.org/10.5281/zenodo.23955405');
    assert.equal(pnnl.attribution, SP_REPRINT_NOTICE);
    assert.deepEqual(dataset.fields, ['osmId', 'lat', 'lon', 'name', 'operator', 'itPowerMW']);
    assert.deepEqual(dataset.facilities451.fields, ['lat', 'lon', 'country', 'itPowerMW']);
  });

  it('holds roughly 11,600 valid, unique, sorted dots', () => {
    const ids = dataset.features.map((f) => f[0]);
    assert.ok(ids.length > 3000 && ids.length < 20000, `unexpected OSM count ${ids.length}`);
    assert.ok(dataset.facilities451.features.length > 3000, 'expected the 451-only dots');
    assert.equal(new Set(ids).size, ids.length, 'duplicate OSM ids');
    assert.deepEqual(ids, [...ids].sort(), 'features must stay sorted by id');
    for (const [id, lat, lon, name, operator, power] of dataset.features) {
      assert.match(id, /^[nwr]\d+$/);
      assert.ok(Math.abs(lat) <= 90 && Math.abs(lon) <= 180, `${id} out of range`);
      assert.equal(typeof name, 'string');
      assert.equal(typeof operator, 'string');
      assert.ok(power === null || (typeof power === 'number' && power >= 0), `${id} bad power`);
    }
    for (const [lat, lon, country, power] of dataset.facilities451.features) {
      assert.ok(Math.abs(lat) <= 90 && Math.abs(lon) <= 180);
      assert.equal(typeof country, 'string');
      assert.ok(power === null || power >= 0);
    }
  });
});

it('serializeDataset escapes invisible format characters and round-trips them', () => {
  const name = `a${String.fromCharCode(0x200c)}b`;
  const out = serializeDataset({ name });
  assert.ok(!out.includes(String.fromCharCode(0x200c)), 'no raw ZWNJ in output');
  assert.ok(out.includes('\\u200c'));
  assert.equal(JSON.parse(out).name, name);
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

import {
  ABOVE_GROUND_STORAGE_TYPES,
  hasPreciseCoordinate,
  isAboveGroundStorageFacility,
  nearestPipelineStationImageryTarget,
  pipelineEndpointImageryTargets,
  pipelineStationImageryTargets,
  pipelineStationsFor,
  storageFacilityImageryTarget,
} from '../src/services/orbital/energy-imagery.ts';
import { normalizeCropHalfSizeKm } from '../src/shared/storage-evidence.ts';
import { DEFAULT_CROP_HALF_SIZE_KM } from '../src/services/orbital/crop-url.ts';
import { validateRegistry } from '../scripts/_storage-facility-registry.mjs';
import { projectStorageFacility } from '../server/worldmonitor/supply-chain/v1/list-storage-facilities.ts';

const loadJson = (relPath: string) =>
  JSON.parse(readFileSync(resolve(process.cwd(), relPath), 'utf-8'));

describe('energy storage imagery targets', () => {
  it('includes only above-ground storage facility types', () => {
    assert.deepEqual([...ABOVE_GROUND_STORAGE_TYPES].sort(), ['crude_tank_farm', 'lng_export', 'lng_import']);
    assert.equal(isAboveGroundStorageFacility('crude_tank_farm'), true);
    assert.equal(isAboveGroundStorageFacility('lng_export'), true);
    assert.equal(isAboveGroundStorageFacility('lng_import'), true);
    assert.equal(isAboveGroundStorageFacility('ugs'), false);
    assert.equal(isAboveGroundStorageFacility('spr'), false);
    assert.equal(isAboveGroundStorageFacility(''), false);
    assert.equal(isAboveGroundStorageFacility(undefined), false);
  });

  it('builds a point target for above-ground facilities and threads cropHalfSizeKm', () => {
    assert.deepEqual(
      storageFacilityImageryTarget({
        facilityType: 'crude_tank_farm',
        location: { lat: 51.9, lon: 4.0 },
        cropHalfSizeKm: 10,
      }),
      { kind: 'point', point: { lat: 51.9, lon: 4.0 }, cropHalfSizeKm: 10 },
    );
    assert.deepEqual(
      storageFacilityImageryTarget({
        facilityType: 'lng_import',
        lat: 51.95,
        lon: 4.05,
      }),
      { kind: 'point', point: { lat: 51.95, lon: 4.05 } },
    );
    assert.equal(
      storageFacilityImageryTarget({
        facilityType: 'ugs',
        location: { lat: 52.58, lon: 8.44 },
      }),
      null,
    );
    assert.equal(
      storageFacilityImageryTarget({
        facilityType: 'spr',
        location: { lat: 29.8, lon: -93.9 },
      }),
      null,
    );
    assert.equal(
      storageFacilityImageryTarget({
        facilityType: 'crude_tank_farm',
        location: { lat: Number.NaN, lon: 4.0 },
      }),
      null,
    );
  });

  it('normalizes cropHalfSizeKm and drops invalid extents', () => {
    assert.equal(normalizeCropHalfSizeKm(6), 6);
    assert.equal(normalizeCropHalfSizeKm(10), 10);
    assert.equal(normalizeCropHalfSizeKm(0), undefined);
    assert.equal(normalizeCropHalfSizeKm(-3), undefined);
    assert.equal(normalizeCropHalfSizeKm(Number.NaN), undefined);
    assert.equal(normalizeCropHalfSizeKm(51), undefined);
    assert.equal(normalizeCropHalfSizeKm('10'), undefined);
  });

  it('covers all 129 above-ground sites in storage-facilities.json with wider extents on large hubs', () => {
    const registry = loadJson('scripts/data/storage-facilities.json') as {
      facilities: Record<string, { id: string; facilityType: string; location: { lat: number; lon: number }; cropHalfSizeKm?: number }>;
    };
    const facilities = Object.values(registry.facilities);
    const targeted = facilities.filter((f) => storageFacilityImageryTarget(f) !== null);
    const excluded = facilities.filter((f) => storageFacilityImageryTarget(f) === null);

    assert.equal(targeted.length, 129);
    assert.equal(excluded.length, 71);
    assert.equal(validateRegistry(registry), true);

    for (const hubId of [
      'rotterdam-hub',
      'cushing-hub',
      'zhoushan-hub',
      'fujairah-hub',
      'antwerp-petroleum-hub',
      'singapore-jurong',
      'taiwan-kaohsiung-crude',
      'lake-charles-crude-terminal',
      'edmonton-ab-hub',
      'maoming-petrochina',
      'juaymah-terminal',
      'saldanha-bay',
      'patoka-il-hub',
      'ras-tanura',
    ]) {
      const target = storageFacilityImageryTarget(registry.facilities[hubId]!);
      assert.ok(target && target.kind === 'point', `expected target for ${hubId}`);
      assert.ok(
        (target.cropHalfSizeKm ?? DEFAULT_CROP_HALF_SIZE_KM) > DEFAULT_CROP_HALF_SIZE_KM,
        `expected ${hubId} to carry cropHalfSizeKm > ${DEFAULT_CROP_HALF_SIZE_KM}`,
      );
    }
  });

  it('rejects invalid cropHalfSizeKm in registry validation and server projection', () => {
    const registry = loadJson('scripts/data/storage-facilities.json');
    const broken = structuredClone(registry);
    broken.facilities['rotterdam-hub'].cropHalfSizeKm = -5;
    assert.equal(validateRegistry(broken), false);

    const tooLarge = structuredClone(registry);
    tooLarge.facilities['rotterdam-hub'].cropHalfSizeKm = 999;
    assert.equal(validateRegistry(tooLarge), false);

    const brokenProjected = projectStorageFacility(broken.facilities['rotterdam-hub']);
    assert.ok(brokenProjected);
    assert.equal(brokenProjected.cropHalfSizeKm, undefined);

    const tooLargeProjected = projectStorageFacility(tooLarge.facilities['rotterdam-hub']);
    assert.ok(tooLargeProjected);
    assert.equal(tooLargeProjected.cropHalfSizeKm, undefined);

    for (const invalidExtent of [0, Number.NaN, Number.POSITIVE_INFINITY, '10']) {
      const candidate = structuredClone(registry.facilities['rotterdam-hub']);
      candidate.cropHalfSizeKm = invalidExtent;
      const projectedInvalid = projectStorageFacility(candidate);
      assert.ok(projectedInvalid);
      assert.equal(projectedInvalid.cropHalfSizeKm, undefined);
    }

    const projected = projectStorageFacility(registry.facilities['rotterdam-hub']);
    assert.ok(projected);
    assert.equal(projected.cropHalfSizeKm, registry.facilities['rotterdam-hub'].cropHalfSizeKm);

    const plain = projectStorageFacility(registry.facilities['gate-terminal']);
    assert.ok(plain);
    assert.equal(plain.cropHalfSizeKm, undefined);
  });
});

describe('pipeline endpoint imagery targets', () => {
  it('detects coordinates stored to four or more decimal places', () => {
    assert.equal(hasPreciseCoordinate({ lat: 35.024654, lon: 43.456507 }), true);
    assert.equal(hasPreciseCoordinate({ lat: 35.0246, lon: 43.4 }), true);
    assert.equal(hasPreciseCoordinate({ lat: 35.02, lon: 43.45 }), false);
    assert.equal(hasPreciseCoordinate({ lat: 34.235, lon: 10.133 }), false);
    assert.equal(hasPreciseCoordinate({ lat: 0, lon: 0 }), false);
    assert.equal(hasPreciseCoordinate({ lat: 95.12345, lon: 10.12345 }), false);
    assert.equal(hasPreciseCoordinate(undefined), false);
  });

  it('returns only precise start/end endpoints and never mid-route waypoints', () => {
    const both = pipelineEndpointImageryTargets({
      fromCountry: 'US',
      toCountry: 'CA',
      startPoint: { lat: 35.981234, lon: -96.771234 },
      endPoint: { lat: 53.551234, lon: -113.501234 },
      waypoints: [{ lat: 44.123456, lon: -102.654321 }],
    });
    assert.deepEqual(both, [
      { role: 'start', country: 'US', target: { kind: 'point', point: { lat: 35.981234, lon: -96.771234 } } },
      { role: 'end', country: 'CA', target: { kind: 'point', point: { lat: 53.551234, lon: -113.501234 } } },
    ]);

    const startOnly = pipelineEndpointImageryTargets({
      fromCountry: 'IQ',
      toCountry: 'IQ',
      startPoint: { lat: 35.024654, lon: 43.456507 },
      endPoint: { lat: 30.58, lon: 47.531 },
    });
    assert.equal(startOnly.length, 1);
    assert.equal(startOnly[0]?.role, 'start');

    const endOnly = pipelineEndpointImageryTargets({
      fromCountry: 'AZ',
      toCountry: 'TR',
      startPoint: { lat: 40.17, lon: 49.47 },
      endPoint: { lat: 36.854321, lon: 35.932145 },
    });
    assert.equal(endOnly.length, 1);
    assert.equal(endOnly[0]?.role, 'end');
    assert.equal(endOnly[0]?.country, 'TR');

    const coLocated = pipelineEndpointImageryTargets({
      fromCountry: 'US',
      toCountry: 'US',
      startPoint: { lat: 35.981234, lon: -96.771234 },
      endPoint: { lat: 35.981234, lon: -96.771234 },
    });
    assert.equal(coLocated.length, 1);
    assert.equal(coLocated[0]?.role, 'start');

    const coarse = pipelineEndpointImageryTargets({
      fromCountry: 'RU',
      toCountry: 'DE',
      startPoint: { lat: 60.08, lon: 29.05 },
      endPoint: { lat: 54.14, lon: 13.66 },
    });
    assert.deepEqual(coarse, []);
  });

  it('matches the 250 oil pipelines with precise start points in pipelines-oil.json', () => {
    const oil = loadJson('scripts/data/pipelines-oil.json') as {
      pipelines: Record<string, { fromCountry: string; toCountry: string; startPoint: { lat: number; lon: number }; endPoint: { lat: number; lon: number } }>;
    };
    const withPreciseStart = Object.values(oil.pipelines).filter((p) =>
      pipelineEndpointImageryTargets(p).some((e) => e.role === 'start'),
    );
    assert.equal(withPreciseStart.length, 250);
  });
});

describe('pipeline station imagery targets', () => {
  it('returns curated station targets using the standard 6 km point crop and orders nearest-first on click', () => {
    const stations = pipelineStationsFor('keystone');
    assert.ok(stations.length >= 3);

    const targets = pipelineStationImageryTargets('keystone');
    assert.equal(targets.length, stations.length);
    for (const st of targets) {
      assert.equal(st.target.kind, 'point');
      assert.equal(st.target.cropHalfSizeKm, undefined);
      assert.equal(hasPreciseCoordinate(st.target.point), true);
    }

    // Clicking near Hope, KS (38.67, -97.04) puts Hope Pumping Station first.
    const nearHope = pipelineStationImageryTargets('keystone', { lat: 38.68, lon: -97.05 });
    assert.equal(nearHope[0]?.id, 'keystone-hope');
    assert.equal(nearestPipelineStationImageryTarget('keystone', { lat: 38.68, lon: -97.05 })?.id, 'keystone-hope');

    // Pipelines without curated stations return empty / null.
    assert.deepEqual(pipelineStationImageryTargets('nord-stream-1'), []);
    assert.equal(nearestPipelineStationImageryTarget('nord-stream-1'), null);
  });
});

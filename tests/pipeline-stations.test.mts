import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  MAX_STATION_ROUTE_DISTANCE_KM,
  loadPipelineStationValidationContext,
  validatePipelineStationRegistry,
} from '../scripts/_pipeline-station-registry.mjs';

describe('pipeline station registry validation', () => {
  it('validates src/data/pipeline-stations.json against drawn routes within 2 km', () => {
    const { stationsRegistry, pipelines, routes } = loadPipelineStationValidationContext();
    const result = validatePipelineStationRegistry(stationsRegistry, { pipelines, routes });

    assert.equal(result.ok, true, `unexpected validation errors: ${result.errors.join('; ')}`);
    assert.equal(result.checkedCount, stationsRegistry.stations.length);
    assert.ok(result.checkedCount >= 18, `expected at least 18 curated stations, got ${result.checkedCount}`);
    assert.ok(
      result.maxObservedDistanceKm <= MAX_STATION_ROUTE_DISTANCE_KM,
      `expected all stations within ${MAX_STATION_ROUTE_DISTANCE_KM} km, max was ${result.maxObservedDistanceKm} km`,
    );
  });

  it('rejects a station farther than maxDistanceKm from its pipeline route', () => {
    const { stationsRegistry, pipelines, routes } = loadPipelineStationValidationContext();
    const mutated = structuredClone(stationsRegistry);
    // Shift first station ~8 km east (0.1 deg longitude) off the north-south Keystone route.
    mutated.stations[0].location.lon += 0.1;

    const result = validatePipelineStationRegistry(mutated, { pipelines, routes });
    assert.equal(result.ok, false);
    assert.ok(
      result.errors.some((e) => e.includes(mutated.stations[0].id) && e.includes('from route')),
      `expected route-distance error, got: ${result.errors.join('; ')}`,
    );
  });

  it('rejects missing source, missing lastChecked, coarse coordinates, unknown pipeline, and duplicate ids', () => {
    const { stationsRegistry, pipelines, routes } = loadPipelineStationValidationContext();

    const noSource = structuredClone(stationsRegistry);
    delete noSource.stations[0].locationSource;
    assert.equal(validatePipelineStationRegistry(noSource, { pipelines, routes }).ok, false);

    const badRef = structuredClone(stationsRegistry);
    badRef.stations[0].locationRef = 'http://example.com/not-https';
    assert.equal(validatePipelineStationRegistry(badRef, { pipelines, routes }).ok, false);

    const noDate = structuredClone(stationsRegistry);
    delete noDate.stations[0].lastChecked;
    assert.equal(validatePipelineStationRegistry(noDate, { pipelines, routes }).ok, false);

    const badDate = structuredClone(stationsRegistry);
    badDate.stations[0].lastChecked = '2026-02-31';
    assert.equal(validatePipelineStationRegistry(badDate, { pipelines, routes }).ok, false);

    const coarse = structuredClone(stationsRegistry);
    coarse.stations[0].location = { lat: 43.97, lon: -97.69 };
    assert.equal(validatePipelineStationRegistry(coarse, { pipelines, routes }).ok, false);

    const unknownPipeline = structuredClone(stationsRegistry);
    unknownPipeline.stations[0].pipelineId = 'no-such-pipeline';
    assert.equal(validatePipelineStationRegistry(unknownPipeline, { pipelines, routes }).ok, false);

    const duplicate = structuredClone(stationsRegistry);
    duplicate.stations.push(structuredClone(duplicate.stations[0]));
    assert.equal(validatePipelineStationRegistry(duplicate, { pipelines, routes }).ok, false);
  });
});

#!/usr/bin/env node
// @ts-check
//
// Validates src/data/pipeline-stations.json against the pipeline registries and
// drawn routes in src/data/pipeline-routes-{oil,gas}.json.
//
// Usage:
//   node scripts/validate-pipeline-stations.mjs [--max-km 2]

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_STATION_ROUTE_DISTANCE_KM,
  loadPipelineStationValidationContext,
  validatePipelineStationRegistry,
} from './_pipeline-station-registry.mjs';

function main() {
  let maxDistanceKm = MAX_STATION_ROUTE_DISTANCE_KM;
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--max-km') {
      maxDistanceKm = Number(argv[++i]);
      if (!Number.isFinite(maxDistanceKm) || maxDistanceKm <= 0) {
        throw new Error(`--max-km must be a positive number`);
      }
    } else {
      throw new Error(`unknown argument ${argv[i]}`);
    }
  }

  const { stationsRegistry, pipelines, routes } = loadPipelineStationValidationContext();
  const result = validatePipelineStationRegistry(stationsRegistry, { pipelines, routes, maxDistanceKm });

  if (!result.ok) {
    console.error(`pipeline-stations validation FAILED (${result.errors.length} error(s)):`);
    for (const err of result.errors) console.error(`  - ${err}`);
    process.exitCode = 1;
    return;
  }

  console.log(
    `pipeline-stations OK: ${result.checkedCount} stations checked (max distance to route: ${result.maxObservedDistanceKm} km, limit: ${maxDistanceKm} km)`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}

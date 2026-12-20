#!/usr/bin/env node
import { loadEnvFile, runSeed } from './_seed-utils.mjs';
import { fetchRegionalEnergyFeed, regionalEnergyKey, regionalEnergySeedOptions, EMS_SEED_OPTIONS } from './_regional-energy-source.mjs';

const id = 'ems';
try {
  if (process.argv.includes('--dry-run')) {
    console.log(JSON.stringify(await fetchRegionalEnergyFeed(id), null, 2));
  } else {
    loadEnvFile(import.meta.url);
    await runSeed('energy', `regional-${id}`, regionalEnergyKey(id), () => fetchRegionalEnergyFeed(id), { ...regionalEnergySeedOptions(id), ...EMS_SEED_OPTIONS });
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}

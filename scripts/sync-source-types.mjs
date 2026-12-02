#!/usr/bin/env node
// Generates scripts/shared/source-types.json from SOURCE_TYPES in
// shared/source-provenance.ts. scripts/seed-intelligence-findings.mjs runs on
// Railway without shared/ or a TypeScript loader, so it reads this JSON copy.
//
//   npm run sync:source-types            # rewrite the file
//   npm run sync:source-types:check      # exit 1 when the file is stale
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './lib/main-module.mjs';
import { SOURCE_TYPES } from '../shared/source-provenance.ts';

const OUTPUT = fileURLToPath(new URL('./shared/source-types.json', import.meta.url));
const REL = 'scripts/shared/source-types.json';

export function serializeSourceTypes(types) {
  return `${JSON.stringify(Object.fromEntries(Object.keys(types).sort().map((k) => [k, types[k]])), null, 2)}\n`;
}

export function main(argv = process.argv.slice(2)) {
  const next = serializeSourceTypes(SOURCE_TYPES);
  if (argv.includes('--check')) {
    let current = '';
    try { current = readFileSync(OUTPUT, 'utf8'); } catch { current = ''; }
    if (current !== next) {
      process.stderr.write(`${REL} is stale. Run: npm run sync:source-types\n`);
      return 1;
    }
    process.stdout.write(`${REL} is up to date (${Object.keys(SOURCE_TYPES).length} sources)\n`);
    return 0;
  }
  writeFileSync(OUTPUT, next);
  process.stdout.write(`wrote ${REL} (${Object.keys(SOURCE_TYPES).length} sources)\n`);
  return 0;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  process.exitCode = main();
}

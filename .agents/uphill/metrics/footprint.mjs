#!/usr/bin/env node
// Uphill footprint metrics: the JS each surface ships, from a CI-parity build.
//
// Builds /pro and the full dashboard exactly as test.yml's unit-built-output job
// does, then measures dist/ with the same functions `npm run bundle:check` uses,
// so the scoreboard and the gate cannot disagree on what a chunk is.
//
// The build must not see an env file: both Vite configs load them and VITE_*
// values change dead-code elimination, so a build with one present measures a
// different product than CI ships
// (docs/solutions/workflow-issues/vite-bundle-budget-seed-requires-env-clean-build.md).
// In a linked worktree this script refuses instead of reporting wrong numbers.

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  chunkNameFromFileName,
  deferredDashboardAppDependencies,
  initialDashboardAssetNames,
  measureDistChunks,
  measureEmbedJs,
  measureProDistChunks,
} from '../../../scripts/bundle-budgets.mjs';

const out = process.env.UPHILL_METRICS;
if (!out) {
  console.error('footprint: UPHILL_METRICS is not set; run this through `npx uphill`.');
  process.exit(2);
}

// Every file Vite loads in production mode, for the root build and pro-test's.
// A committed one (pro-test/.env.production) is part of what CI builds.
const candidates = ['.', 'pro-test']
  .flatMap((dir) => ['.env', '.env.local', '.env.production', '.env.production.local'].map((name) => join(dir, name)))
  .filter((path) => existsSync(path));
const tracked = new Set(
  candidates.length === 0
    ? []
    : execFileSync('git', ['ls-files', '--', ...candidates], { encoding: 'utf8' }).split('\n').filter(Boolean),
);
const envFiles = candidates.filter((path) => !tracked.has(path));
if (envFiles.length > 0) {
  console.error(
    `footprint: ${envFiles.join(', ')} present. The build would not match CI. ` +
      'Run from a checkout without env files; `--compare` measures the current checkout too.',
  );
  process.exit(2);
}

// CI builds without these. SENTRY_AUTH_TOKEN turns on the Sentry plugin, which
// uploads source maps and adds a ~350 B debug-ID snippet to every chunk
// (docs/solutions/workflow-issues/local-builds-upload-sentry-source-maps.md);
// WM_EMIT_SOURCEMAPS and VERCEL_ENV change source-map output. Shell-exported
// VITE_* flags change dead-code elimination like an .env file would, and the
// unit-built-output job sets only VITE_VARIANT, which the build below passes.
const buildEnv = { ...process.env };
for (const name of Object.keys(buildEnv)) {
  if (name.startsWith('VITE_')) delete buildEnv[name];
}
delete buildEnv.SENTRY_AUTH_TOKEN;
delete buildEnv.WM_EMIT_SOURCEMAPS;
delete buildEnv.VERCEL_ENV;
const run = (cmd, args, env = {}) =>
  execFileSync(cmd, args, { stdio: ['ignore', 'ignore', 'inherit'], env: { ...buildEnv, ...env } });
run('npm', ['run', 'build:pro']);
run('./node_modules/.bin/vite', ['build'], { VITE_VARIANT: 'full' });

const lines = [];
const gzipBytes = (files) =>
  files.reduce((sum, name) => sum + gzipSync(readFileSync(join('dist/assets', name)), { level: 9 }).length, 0);

const dashboard = measureDistChunks('dist');
lines.push(`initial-js ${dashboard.total.raw}B`);
const initialFiles = initialDashboardAssetNames('dist');
lines.push(`initial-js-gzip ${gzipBytes(initialFiles)}B`);
for (const [name, { raw }] of Object.entries(dashboard.chunks)) {
  lines.push(`initial-chunk ${name} ${raw}B`);
}

if (!dashboard.deferred) {
  // bundle:check fails the same way: the App graph moving into the initial
  // payload is a structural change, not a number to score.
  console.error('footprint: the dashboard entry has no deferred App import.');
  process.exit(1);
}
lines.push(`app-js ${dashboard.deferred.total.raw}B`);
const initialSet = new Set(initialFiles);
const deferredFiles = [...new Set(
  deferredDashboardAppDependencies('dist').filter((name) => name.endsWith('.js') && !initialSet.has(name)),
)];
lines.push(`app-js-gzip ${gzipBytes(deferredFiles)}B`);

lines.push(`pro-js ${measureProDistChunks('dist/pro').total.raw}B`);
lines.push(`embed-js ${measureEmbedJs('dist').total.raw}B`);

// Tripwires for the heaviest post-boot lazy chunks so growth in map, media,
// settings, or catalog chunks shows by name in review.
const HEAVY_CHUNK_NAMES = [
  'GlobeMap',
  'deck-stack',
  'maplibre',
  'hls',
  'panels-intel',
  'UnifiedSettings',
  'search-manager',
  'source-provenance',
  'news-catalog.browser.generated',
];
const assetFiles = readdirSync('dist/assets').filter((name) => name.endsWith('.js'));
const missingHeavyChunks = [];
for (const chunkName of HEAVY_CHUNK_NAMES) {
  const matches = assetFiles.filter((file) => chunkNameFromFileName(file) === chunkName);
  if (matches.length > 0) {
    const totalBytes = matches.reduce((sum, file) => sum + statSync(join('dist/assets', file)).size, 0);
    lines.push(`heavy-chunk ${chunkName} ${totalBytes}B`);
  } else {
    missingHeavyChunks.push(chunkName);
  }
}
if (missingHeavyChunks.length > 0) {
  console.error(
    `footprint: missing expected heavy-chunk(s) in dist/assets: ${missingHeavyChunks.join(', ')}. `
      + 'Update HEAVY_CHUNK_NAMES if a chunk was intentionally renamed or removed.',
  );
  process.exit(1);
}

appendFileSync(out, `${lines.join('\n')}\n`);

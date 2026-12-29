// Static guard for Dockerfile.seeders, the image the `seeders` compose profile
// runs. Its CMD loops over scripts/run-seeders.sh, which runs every
// scripts/seed-*.mjs with plain `node`, and a bundle entry spawns each of its
// members the same way. ESM resolves a module's whole static closure at start,
// so one edge that leaves the image's COPY set, or a bare package that
// scripts/package.json does not declare (the image installs only those),
// crashes that seeder before it does anything.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractBundleMembers, parseDockerfileCopy, readStrippedSource, walkContainerGraph } from './_lib/import-graph-walk.mjs';
import { sourceBootstrapsTsx } from './helpers/tsx-bootstrap.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scriptsDir = join(root, 'scripts');
const dockerfileText = readFileSync(join(root, 'Dockerfile.seeders'), 'utf-8');
const runSeedersText = readFileSync(join(scriptsDir, 'run-seeders.sh'), 'utf-8');
const { files, directories } = parseDockerfileCopy(dockerfileText);

const scriptsPkg = JSON.parse(readFileSync(join(scriptsDir, 'package.json'), 'utf-8'));
const installedPackages = new Set(Object.keys(scriptsPkg.dependencies ?? {}));

// Seeders intentionally skipped by scripts/run-seeders.sh (dedicated Dockerfile).
const EXCLUDED_SEEDERS = new Set(['seed-bundle-resilience-validation.mjs']);

// The image's own files: whole directories, and single files outside them.
const copiedDirs = [...directories].map((d) => join(root, d));
const copiedFiles = new Set([...files].map((f) => join(root, f)));
const isCopied = (path) => copiedFiles.has(path) || copiedDirs.some((d) => path.startsWith(d + sep));

// Every seeder run-seeders.sh starts, plus each bundle's spawned members
// (including members declared in imported companion modules under scripts/).
const seeders = readdirSync(scriptsDir)
  .filter((f) => /^seed-.*\.mjs$/.test(f) && !EXCLUDED_SEEDERS.has(f))
  .map((f) => join(scriptsDir, f));

// Walk with the whole repository as the containment set, so the walker reports
// only resolution and package-budget problems; containment is checked below
// against the COPY lines, which name single files as well as directories.
function walk() {
  const combined = { violations: [], visited: new Set() };
  const queued = new Set(seeders);
  const queue = [...seeders];

  while (queue.length > 0) {
    const rootPath = queue.shift();
    const hasTsx = sourceBootstrapsTsx(readStrippedSource(rootPath));
    const result = walkContainerGraph([rootPath], {
      repoRoot: root,
      copyRootDirs: [root],
      dynamicRootDirs: [root],
      installedPackages,
      hasTsx,
    });
    combined.violations.push(...result.violations, ...result.unresolved);
    for (const path of result.visited) {
      combined.visited.add(path);
      if (path.startsWith(scriptsDir + sep)) {
        for (const member of extractBundleMembers(readFileSync(path, 'utf-8'))) {
          const memberPath = join(scriptsDir, member);
          if (existsSync(memberPath) && !queued.has(memberPath)) {
            queued.add(memberPath);
            queue.push(memberPath);
          }
        }
      }
    }
  }
  return combined;
}

describe('Dockerfile.seeders — the seeders it runs can load', () => {
  const { violations, visited } = walk();

  it('walks every seeder (sanity)', () => {
    assert.ok(seeders.length > 100, `expected the full seeder set, found ${seeders.length}`);
    assert.ok(visited.has(join(scriptsDir, '_seed-utils.mjs')), 'the shared seeder helpers must be reached');
  });

  it('keeps excluded seeders in sync with scripts/run-seeders.sh', () => {
    for (const name of EXCLUDED_SEEDERS) {
      assert.ok(
        runSeedersText.includes(name),
        `scripts/run-seeders.sh must skip excluded seeder ${name}`,
      );
    }
  });

  it('copies scripts/ whole, so a new seeder needs no Dockerfile change', () => {
    assert.ok(directories.has('scripts'), 'Dockerfile.seeders must COPY scripts/');
  });

  it('keeps optional dependencies installed for tsx/esbuild and grants node write access to scripts/data', () => {
    assert.doesNotMatch(
      dockerfileText,
      /--omit=optional/,
      'Dockerfile.seeders must not pass --omit=optional (tsx requires @esbuild/linux-* optional packages)',
    );
    assert.match(
      dockerfileText,
      /chown\s+-R\s+node:node\s+\/app\/scripts\/data/,
      'Dockerfile.seeders must make /app/scripts/data writable by USER node',
    );
  });

  it('copies src/config/airports.ts read as text by seed-aviation.mjs', () => {
    assert.ok(
      files.has('src/config/airports.ts'),
      'Dockerfile.seeders must COPY src/config/airports.ts for seed-aviation.mjs buildFillerRegistry()',
    );
  });

  it('every import resolves, under plain node, to a package scripts/package.json declares', () => {
    assert.deepEqual(violations, [], violations.join('\n\n'));
  });

  it('every file the seeders reach is in the image', () => {
    const missing = [...visited].filter((path) => !isCopied(path)).map((path) => relative(root, path)).sort();
    assert.deepEqual(missing, [], `add these to Dockerfile.seeders:\n${missing.join('\n')}`);
  });
});

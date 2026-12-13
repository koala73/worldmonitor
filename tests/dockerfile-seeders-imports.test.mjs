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
const { files, directories } = parseDockerfileCopy(readFileSync(join(root, 'Dockerfile.seeders'), 'utf-8'));

const scriptsPkg = JSON.parse(readFileSync(join(scriptsDir, 'package.json'), 'utf-8'));
const installedPackages = new Set(Object.keys(scriptsPkg.dependencies ?? {}));

// The image's own files: whole directories, and single files outside them.
const copiedDirs = [...directories].map((d) => join(root, d));
const copiedFiles = new Set([...files].map((f) => join(root, f)));
const isCopied = (path) => copiedFiles.has(path) || copiedDirs.some((d) => path.startsWith(d + sep));

// Every seeder run-seeders.sh starts, plus each bundle's spawned members.
const seeders = readdirSync(scriptsDir).filter((f) => /^seed-.*\.mjs$/.test(f)).map((f) => join(scriptsDir, f));
const members = seeders.flatMap((entry) =>
  extractBundleMembers(readFileSync(entry, 'utf-8')).map((m) => join(scriptsDir, m)).filter(existsSync),
);
const roots = [...new Set([...seeders, ...members])];

// Walk with the whole repository as the containment set, so the walker reports
// only resolution and package-budget problems; containment is checked below
// against the COPY lines, which name single files as well as directories.
function walk() {
  const combined = { violations: [], visited: new Set() };
  for (const rootPath of roots) {
    const hasTsx = sourceBootstrapsTsx(readStrippedSource(rootPath));
    const result = walkContainerGraph([rootPath], {
      repoRoot: root,
      copyRootDirs: [root],
      dynamicRootDirs: [root],
      installedPackages,
      hasTsx,
    });
    combined.violations.push(...result.violations, ...result.unresolved);
    for (const path of result.visited) combined.visited.add(path);
  }
  return combined;
}

describe('Dockerfile.seeders — the seeders it runs can load', () => {
  const { violations, visited } = walk();

  it('walks every seeder (sanity)', () => {
    assert.ok(seeders.length > 100, `expected the full seeder set, found ${seeders.length}`);
    assert.ok(visited.has(join(scriptsDir, '_seed-utils.mjs')), 'the shared seeder helpers must be reached');
  });

  it('copies scripts/ whole, so a new seeder needs no Dockerfile change', () => {
    assert.ok(directories.has('scripts'), 'Dockerfile.seeders must COPY scripts/');
  });

  it('every import resolves, under plain node, to a package scripts/package.json declares', () => {
    assert.deepEqual(violations, [], violations.join('\n\n'));
  });

  it('every file the seeders reach is in the image', () => {
    const missing = [...visited].filter((path) => !isCopied(path)).map((path) => relative(root, path)).sort();
    assert.deepEqual(missing, [], `add these to Dockerfile.seeders:\n${missing.join('\n')}`);
  });
});

#!/usr/bin/env node
// Installs a nested workspace (blog-site, pro-test) with `npm ci`, unless its
// node_modules was already installed from the same inputs.
//
// Vercel's build cache restores every node_modules directory (**/node_modules)
// from the previous deployment, but `npm ci` deletes the restored tree and
// reinstalls it: 16 s for pro-test and 4 s for blog-site on the build machine.
// A marker written after a successful install records a hash of everything
// that decides the tree's contents, so the next build reuses the tree when the
// hash still matches and reinstalls when anything changed.
//
// The hashed inputs mirror the unit-built-output cache key in
// .github/workflows/test.yml. Both trees link packages from vendor/ (the root
// .npmrc sets install-links=true, so those are copied, not symlinked), which
// is why vendor/** is part of the key.
//
// Usage: node scripts/install-nested-deps.mjs <blog-site|pro-test>

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
export const NESTED_WORKSPACES = ['blog-site', 'pro-test'];
export const MARKER_NAME = '.wm-install-key';

export function installArgs(workspace) {
  return ['--prefix', workspace, 'ci', '--prefer-offline'];
}

function listFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

/** Every file whose contents decide what `npm ci` installs for `workspace`. */
export function keyInputs(workspace, root = ROOT) {
  return [
    join(root, workspace, 'package.json'),
    join(root, workspace, 'package-lock.json'),
    join(root, workspace, '.npmrc'),
    join(root, '.npmrc'),
    ...listFiles(join(root, 'vendor')),
  ];
}

export function installKey(workspace, root = ROOT) {
  const hash = createHash('sha256');
  hash.update(JSON.stringify({
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    command: ['npm', ...installArgs(workspace)],
    allowScripts: '',
  }));
  const files = keyInputs(workspace, root)
    .map((file) => relative(root, file).split('\\').join('/'))
    .sort();
  for (const file of files) {
    const path = join(root, file);
    hash.update(`\0${file}\0`);
    hash.update(existsSync(path) ? readFileSync(path) : 'missing');
  }
  return hash.digest('hex');
}

function main() {
  const workspace = process.argv[2];
  if (!NESTED_WORKSPACES.includes(workspace)) {
    console.error(`usage: install-nested-deps.mjs <${NESTED_WORKSPACES.join('|')}>`);
    process.exit(2);
  }
  const nodeModules = join(ROOT, workspace, 'node_modules');
  const marker = join(nodeModules, MARKER_NAME);
  const key = installKey(workspace);
  const recorded = existsSync(marker) ? readFileSync(marker, 'utf8').trim() : null;

  if (recorded === key) {
    console.log(`[install-nested-deps] ${workspace}: reusing node_modules installed from the same inputs`);
    return;
  }
  console.log(`[install-nested-deps] ${workspace}: ${
    !existsSync(nodeModules) ? 'no node_modules' : recorded ? 'inputs changed' : 'node_modules has no install marker'
  }, running npm ci`);

  rmSync(marker, { force: true });
  const result = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', installArgs(workspace), {
    cwd: ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: { ...process.env, npm_config_allow_scripts: '' },
  });
  if (result.status !== 0) process.exit(result.status ?? 1);
  writeFileSync(marker, `${key}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

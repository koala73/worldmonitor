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
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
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

// npm settings that only change console output, plus allow_scripts, which the
// install always forces off. Every other npm_config_* value can change the
// tree (omit, include, legacy_peer_deps, registry, ...), so it is hashed.
const OUTPUT_ONLY_NPM_SETTINGS = new Set(['allow_scripts', 'call', 'color', 'loglevel', 'progress', 'yes']);

/** The environment npm reads when it decides what `npm ci` installs. */
export function npmEnvironment(env = process.env) {
  const settings = Object.entries(env)
    .filter(([name]) => /^npm_config_/i.test(name))
    .map(([name, value]) => [name.slice('npm_config_'.length).toLowerCase().replaceAll('-', '_'), value])
    .filter(([name]) => !OUTPUT_ONLY_NPM_SETTINGS.has(name))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  // NODE_ENV=production makes npm ci omit devDependencies by default.
  return { nodeEnv: env.NODE_ENV ?? null, settings };
}

export function installKey(workspace, root = ROOT, env = process.env) {
  const hash = createHash('sha256');
  hash.update(JSON.stringify({
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    command: ['npm', ...installArgs(workspace)],
    allowScripts: '',
    npm: npmEnvironment(env),
  }));
  const files = keyInputs(workspace, root)
    .map((file) => relative(root, file).split('\\').join('/'))
    .sort();
  const npmrcFiles = new Set([join(root, workspace, '.npmrc'), join(root, '.npmrc')]);
  for (const file of files) {
    const path = join(root, file);
    hash.update(`\0${file}\0`);
    hash.update(existsSync(path) ? readFileSync(path) : 'missing');
  }
  // The user and global npmrc files npm reads alongside the project ones. npm
  // sets npm_config_userconfig/globalconfig for scripts it runs; a direct
  // `node scripts/install-nested-deps.mjs` falls back to npm's defaults.
  const prefix = env.npm_config_prefix
    ?? (process.platform === 'win32' ? dirname(process.execPath) : dirname(dirname(process.execPath)));
  const configFiles = {
    userconfig: env.npm_config_userconfig ?? join(env.HOME ?? env.USERPROFILE ?? homedir(), '.npmrc'),
    globalconfig: env.npm_config_globalconfig ?? join(prefix, 'etc', 'npmrc'),
  };
  for (const [name, path] of Object.entries(configFiles)) {
    hash.update(`\0${name}\0`);
    hash.update(existsSync(path) ? readFileSync(path) : 'missing');
    npmrcFiles.add(path);
  }
  // npmrc values can read the environment (`omit=${INSTALL_OMIT}`), so the
  // variables they reference are part of the key too.
  const referenced = new Set();
  for (const path of npmrcFiles) {
    if (!existsSync(path)) continue;
    for (const match of readFileSync(path, 'utf8').matchAll(/\$\{([^}?]+)\??\}/g)) referenced.add(match[1]);
  }
  for (const name of [...referenced].sort()) hash.update(`\0env:${name}\0${env[name] ?? ''}`);
  return hash.digest('hex');
}

function runNpmCi(workspace, root, env) {
  const result = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', installArgs(workspace), {
    cwd: root,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: { ...env, npm_config_allow_scripts: '' },
  });
  return result.status ?? 1;
}

/**
 * Reuses `<root>/<workspace>/node_modules` when its marker matches the current
 * install key, otherwise runs `install` and records the key only after it
 * succeeds. Returns 'reused', 'installed', or the failing exit status.
 */
export function ensureInstalled(workspace, { root = ROOT, env = process.env, install = runNpmCi, log = console.log } = {}) {
  const nodeModules = join(root, workspace, 'node_modules');
  const marker = join(nodeModules, MARKER_NAME);
  const key = installKey(workspace, root, env);
  const recorded = existsSync(marker) ? readFileSync(marker, 'utf8').trim() : null;

  if (recorded === key) {
    log(`[install-nested-deps] ${workspace}: reusing node_modules installed from the same inputs`);
    return 'reused';
  }
  log(`[install-nested-deps] ${workspace}: ${
    !existsSync(nodeModules) ? 'no node_modules' : recorded ? 'inputs changed' : 'node_modules has no install marker'
  }, running npm ci`);

  // A failed or interrupted install must not leave a marker that vouches for it.
  rmSync(marker, { force: true });
  const status = install(workspace, root, env);
  if (status !== 0) return status;
  writeFileSync(marker, `${key}\n`);
  return 'installed';
}

function main() {
  const workspace = process.argv[2];
  if (!NESTED_WORKSPACES.includes(workspace)) {
    console.error(`usage: install-nested-deps.mjs <${NESTED_WORKSPACES.join('|')}>`);
    process.exit(2);
  }
  const outcome = ensureInstalled(workspace);
  if (typeof outcome === 'number') process.exit(outcome);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

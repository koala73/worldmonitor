import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(root, 'scripts/bundle-node-runtime.mjs');
const version = readFileSync(join(root, 'scripts/bundled-node-version'), 'utf8').trim();
const isPosix = process.platform !== 'win32';

function fixtureNode({ platform = process.platform, arch = process.arch, nodeVersion = version, includeLicense = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-bundle-node-'));
  const binary = join(dir, 'bin', 'node');
  mkdirSync(join(dir, 'bin'), { recursive: true });
  writeFileSync(binary, `#!/bin/sh\nprintf '%s\\n' '{"version":"v${nodeVersion}","platform":"${platform}","arch":"${arch}"}'\n`);
  chmodSync(binary, 0o755);
  if (includeLicense) {
    writeFileSync(join(dir, 'LICENSE'), 'Node fixture license\n');
  }
  return { dir, binary };
}

function makeWorkDir() {
  const work = mkdtempSync(join(tmpdir(), 'wm-bundle-work-'));
  mkdirSync(join(work, 'scripts'), { recursive: true });
  copyFileSync(join(root, 'scripts/bundled-node-version'), join(work, 'scripts/bundled-node-version'));
  return work;
}

function runBundle(binary, target, cwd = root, envOverrides = {}) {
  const args = [script, '--target', target];
  if (binary !== undefined) args.push('--node', binary);
  return spawnSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...envOverrides },
  });
}

function hostTarget() {
  if (process.platform === 'darwin') return process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
  if (process.platform === 'linux') return process.arch === 'arm64' ? 'aarch64-unknown-linux-gnu' : 'x86_64-unknown-linux-gnu';
  if (process.platform === 'win32') return 'x86_64-pc-windows-msvc';
  return '';
}

test('copies a versioned host runtime and its LICENSE into the sidecar payload', { skip: !isPosix }, () => {
  const target = hostTarget();
  if (!target) return;
  const { dir, binary } = fixtureNode();
  const work = makeWorkDir();
  try {
    const result = runBundle(binary, target, work);
    assert.equal(result.status, 0, result.stderr);
    const output = join(work, 'src-tauri/sidecar/node/node');
    assert.ok(existsSync(output));
    assert.equal(readFileSync(join(work, 'src-tauri/sidecar/node/LICENSE'), 'utf8'), 'Node fixture license\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});

test('resolves a symlinked runtime binary and directory input via WM_BUNDLED_NODE', { skip: !isPosix }, () => {
  const target = hostTarget();
  if (!target) return;
  const { dir, binary } = fixtureNode();
  const linkDir = mkdtempSync(join(tmpdir(), 'wm-bundle-link-'));
  const work = makeWorkDir();
  try {
    const symlinkPath = join(linkDir, 'node');
    symlinkSync(binary, symlinkPath);
    const symlinkResult = runBundle(symlinkPath, target, work);
    assert.equal(symlinkResult.status, 0, symlinkResult.stderr);
    assert.equal(readFileSync(join(work, 'src-tauri/sidecar/node/LICENSE'), 'utf8'), 'Node fixture license\n');

    const envResult = runBundle(undefined, target, work, { WM_BUNDLED_NODE: dir });
    assert.equal(envResult.status, 0, envResult.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(linkDir, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});

test('rejects the wrong Node version before changing an existing payload', { skip: !isPosix }, () => {
  const target = hostTarget();
  if (!target) return;
  const { dir, binary } = fixtureNode({ nodeVersion: '0.0.1' });
  const work = makeWorkDir();
  mkdirSync(join(work, 'src-tauri/sidecar/node'), { recursive: true });
  writeFileSync(join(work, 'src-tauri/sidecar/node/node'), 'previous node');
  try {
    const result = runBundle(binary, target, work);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /version mismatch/);
    assert.equal(readFileSync(join(work, 'src-tauri/sidecar/node/node'), 'utf8'), 'previous node');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});

test('rejects a runtime whose platform or architecture does not match the target', { skip: !isPosix }, () => {
  const target = hostTarget();
  if (!target) return;
  const wrongArch = process.arch === 'arm64' ? 'x64' : 'arm64';
  const { dir, binary } = fixtureNode({ arch: wrongArch });
  const work = makeWorkDir();
  try {
    const result = runBundle(binary, target, work);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /target mismatch/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});

test('refuses to bundle a runtime missing its LICENSE file', { skip: !isPosix }, () => {
  const target = hostTarget();
  if (!target) return;
  const { dir, binary } = fixtureNode({ includeLicense: false });
  const work = makeWorkDir();
  try {
    const result = runBundle(binary, target, work);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /LICENSE not found/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});

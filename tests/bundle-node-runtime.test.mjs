import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const root = resolve(new URL('..', import.meta.url).pathname);
const script = join(root, 'scripts/bundle-node-runtime.mjs');
const version = readFileSync(join(root, 'scripts/bundled-node-version'), 'utf8').trim();

function fixtureNode({ platform = process.platform, arch = process.arch, nodeVersion = version } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-bundle-node-'));
  const binary = join(dir, 'bin', 'node');
  mkdirSync(join(dir, 'bin'), { recursive: true });
  writeFileSync(binary, `#!/bin/sh\nprintf '%s\\n' '{"version":"v${nodeVersion}","platform":"${platform}","arch":"${arch}"}'\n`);
  chmodSync(binary, 0o755);
  writeFileSync(join(dir, 'LICENSE'), 'Node fixture license\n');
  return { dir, binary };
}

function runBundle(binary, target, cwd = root) {
  return spawnSync(process.execPath, [script, '--target', target, '--node', binary], {
    cwd,
    encoding: 'utf8',
  });
}

function hostTarget() {
  if (process.platform === 'darwin') return process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
  if (process.platform === 'linux') return process.arch === 'arm64' ? 'aarch64-unknown-linux-gnu' : 'x86_64-unknown-linux-gnu';
  if (process.platform === 'win32') return 'x86_64-pc-windows-msvc';
  return '';
}

test('copies a versioned host runtime and its LICENSE into the sidecar payload', () => {
  const target = hostTarget();
  if (!target) return;
  const { dir, binary } = fixtureNode();
  const work = mkdtempSync(join(tmpdir(), 'wm-bundle-work-'));
  mkdirSync(join(work, 'scripts'), { recursive: true });
  copyFileSync(join(root, 'scripts/bundled-node-version'), join(work, 'scripts/bundled-node-version'));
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

test('rejects the wrong Node version before changing an existing payload', () => {
  const target = hostTarget();
  if (!target) return;
  const { dir, binary } = fixtureNode({ nodeVersion: '0.0.1' });
  const work = mkdtempSync(join(tmpdir(), 'wm-bundle-work-'));
  mkdirSync(join(work, 'scripts'), { recursive: true });
  mkdirSync(join(work, 'src-tauri/sidecar/node'), { recursive: true });
  copyFileSync(join(root, 'scripts/bundled-node-version'), join(work, 'scripts/bundled-node-version'));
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

test('rejects a runtime whose platform or architecture does not match the target', () => {
  const target = hostTarget();
  if (!target) return;
  const wrongArch = process.arch === 'arm64' ? 'x64' : 'arm64';
  const { dir, binary } = fixtureNode({ arch: wrongArch });
  const work = mkdtempSync(join(tmpdir(), 'wm-bundle-work-'));
  mkdirSync(join(work, 'scripts'), { recursive: true });
  copyFileSync(join(root, 'scripts/bundled-node-version'), join(work, 'scripts/bundled-node-version'));
  try {
    const result = runBundle(binary, target, work);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /target mismatch/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});

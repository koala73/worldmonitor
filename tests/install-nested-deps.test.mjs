// scripts/install-nested-deps.mjs reuses a nested workspace's node_modules
// when its install key matches. The key must change whenever the same npm ci
// would build a different tree, or a build reuses the wrong one.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ensureInstalled, installKey, MARKER_NAME } from '../scripts/install-nested-deps.mjs';

const BASE_ENV = { PATH: '/usr/bin', npm_config_loglevel: 'error' };

describe('install-nested-deps key', () => {
  it('changes when NODE_ENV=production would make npm ci omit dev dependencies', () => {
    assert.notEqual(
      installKey('pro-test', undefined, { ...BASE_ENV, NODE_ENV: 'production' }),
      installKey('pro-test', undefined, BASE_ENV),
    );
  });

  it('changes with npm settings that decide the tree', () => {
    const base = installKey('pro-test', undefined, BASE_ENV);
    for (const [name, value] of [
      ['npm_config_omit', 'dev'],
      ['npm_config_include', 'optional'],
      ['npm_config_legacy_peer_deps', 'true'],
      ['NPM_CONFIG_PRODUCTION', 'true'],
    ]) {
      assert.notEqual(installKey('pro-test', undefined, { ...BASE_ENV, [name]: value }), base, `${name} must change the key`);
    }
  });

  it('ignores npm settings that only change output', () => {
    assert.equal(
      installKey('pro-test', undefined, { ...BASE_ENV, npm_config_loglevel: 'silly', npm_config_progress: 'false' }),
      installKey('pro-test', undefined, BASE_ENV),
    );
  });

  it('changes with an environment variable a hashed npmrc file substitutes', () => {
    const root = mkdtempSync(join(tmpdir(), 'wm-nested-deps-'));
    try {
      mkdirSync(join(root, 'pro-test'));
      writeFileSync(join(root, '.npmrc'), 'omit=${WM_TEST_INSTALL_OMIT}\n');
      assert.notEqual(
        installKey('pro-test', root, { ...BASE_ENV, WM_TEST_INSTALL_OMIT: 'dev' }),
        installKey('pro-test', root, { ...BASE_ENV, WM_TEST_INSTALL_OMIT: '' }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('hashes the default user npmrc when run outside npm, where npm_config_userconfig is unset', () => {
    const home = mkdtempSync(join(tmpdir(), 'wm-nested-home-'));
    try {
      const env = { ...BASE_ENV, HOME: home, USERPROFILE: home };
      const before = installKey('pro-test', undefined, env);
      writeFileSync(join(home, '.npmrc'), 'omit=dev\n');
      assert.notEqual(installKey('pro-test', undefined, env), before);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('ignores the install-scripts setting the installer always forces off', () => {
    assert.equal(
      installKey('pro-test', undefined, { ...BASE_ENV, npm_config_allow_scripts: 'esbuild' }),
      installKey('pro-test', undefined, BASE_ENV),
    );
  });
});

describe('install-nested-deps reuse decision', () => {
  // A throwaway workspace: the installer is stubbed, so only the marker logic runs.
  const fixture = () => {
    const root = mkdtempSync(join(tmpdir(), 'wm-nested-deps-'));
    mkdirSync(join(root, 'pro-test'));
    writeFileSync(join(root, 'pro-test', 'package.json'), '{"name":"fixture"}');
    writeFileSync(join(root, 'pro-test', 'package-lock.json'), '{"lockfileVersion":3}');
    return root;
  };
  const installer = (status = 0) => {
    const calls = [];
    const install = (workspace, root) => {
      calls.push(workspace);
      mkdirSync(join(root, workspace, 'node_modules'), { recursive: true });
      return status;
    };
    return { calls, install };
  };
  const quiet = () => {};

  it('installs on a missing tree, then reuses it while the inputs are unchanged', () => {
    const root = fixture();
    try {
      const { calls, install } = installer();
      assert.equal(ensureInstalled('pro-test', { root, env: BASE_ENV, install, log: quiet }), 'installed');
      assert.equal(ensureInstalled('pro-test', { root, env: BASE_ENV, install, log: quiet }), 'reused');
      assert.deepEqual(calls, ['pro-test']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reinstalls when the lockfile or the npm environment changes', () => {
    const root = fixture();
    try {
      const { calls, install } = installer();
      ensureInstalled('pro-test', { root, env: BASE_ENV, install, log: quiet });
      writeFileSync(join(root, 'pro-test', 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}');
      assert.equal(ensureInstalled('pro-test', { root, env: BASE_ENV, install, log: quiet }), 'installed');
      assert.equal(ensureInstalled('pro-test', { root, env: { ...BASE_ENV, NODE_ENV: 'production' }, install, log: quiet }), 'installed');
      assert.equal(calls.length, 3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('leaves no marker after a failed install, so the next build installs again', () => {
    const root = fixture();
    try {
      ensureInstalled('pro-test', { root, env: BASE_ENV, install: installer().install, log: quiet });
      writeFileSync(join(root, 'pro-test', 'package-lock.json'), '{"changed":true}');
      assert.equal(ensureInstalled('pro-test', { root, env: BASE_ENV, install: installer(1).install, log: quiet }), 1);
      assert.equal(existsSync(join(root, 'pro-test', 'node_modules', MARKER_NAME)), false);
      const retry = installer();
      assert.equal(ensureInstalled('pro-test', { root, env: BASE_ENV, install: retry.install, log: quiet }), 'installed');
      assert.deepEqual(retry.calls, ['pro-test']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

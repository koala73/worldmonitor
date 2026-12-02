// scripts/install-nested-deps.mjs reuses a nested workspace's node_modules
// when its install key matches. The key must change whenever the same npm ci
// would build a different tree, or a build reuses the wrong one.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { installKey } from '../scripts/install-nested-deps.mjs';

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

  it('ignores the install-scripts setting the installer always forces off', () => {
    assert.equal(
      installKey('pro-test', undefined, { ...BASE_ENV, npm_config_allow_scripts: 'esbuild' }),
      installKey('pro-test', undefined, BASE_ENV),
    );
  });
});

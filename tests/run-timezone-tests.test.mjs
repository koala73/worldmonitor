import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveNpmInvocation } from '../scripts/run-timezone-tests.mjs';

describe('resolveNpmInvocation', () => {
  it('uses node + npm_execpath when npm_execpath points to a JS CLI entrypoint', () => {
    assert.deepEqual(
      resolveNpmInvocation('test:data', { npm_execpath: '/usr/local/lib/node_modules/npm/bin/npm-cli.js' }, '/usr/local/bin/node', 'darwin'),
      {
        command: '/usr/local/bin/node',
        args: ['/usr/local/lib/node_modules/npm/bin/npm-cli.js', 'run', 'test:data'],
        shell: false,
      },
    );
  });

  it('falls back to npm when invoked directly without npm_execpath or with a non-JS binary', () => {
    assert.deepEqual(
      resolveNpmInvocation('test:dom', {}, '/usr/local/bin/node', 'linux'),
      { command: 'npm', args: ['run', 'test:dom'], shell: false },
    );
    assert.deepEqual(
      resolveNpmInvocation('test:dom', { npm_execpath: '/usr/local/bin/bun' }, '/usr/local/bin/node', 'darwin'),
      { command: 'npm', args: ['run', 'test:dom'], shell: false },
    );
  });

  it('uses npm.cmd with shell enabled on Windows when npm_execpath is unset', () => {
    assert.deepEqual(
      resolveNpmInvocation('test:data', {}, 'C:\\Program Files\\nodejs\\node.exe', 'win32'),
      { command: 'npm.cmd', args: ['run', 'test:data'], shell: true },
    );
  });
});

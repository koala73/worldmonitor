import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/guard-full-data-tests.mjs', import.meta.url));

function guard(overrides) {
  const { CI: _ci, WM_FULL_TESTS: _full, ...env } = process.env;
  return spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 30_000, env: { ...env, ...overrides } });
}

describe('the full data-test guard', () => {
  it('refuses a local run and names both commands', () => {
    const result = guard({});
    assert.equal(result.status, 1);
    assert.match(result.stderr, /npm run test:related/);
    assert.match(result.stderr, /WM_FULL_TESTS=1 npm run test:data/);
  });

  it('allows CI and an explicit local request', () => {
    assert.equal(guard({ CI: 'true' }).status, 0);
    assert.equal(guard({ WM_FULL_TESTS: '1' }).status, 0);
  });

  it('does not take CI=false or CI=0 for CI', () => {
    assert.equal(guard({ CI: 'false' }).status, 1);
    assert.equal(guard({ CI: '0' }).status, 1);
  });

  it('runs before the docs-date step, so a refused run rewrites nothing', () => {
    const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(scripts['pretest:data'], 'node scripts/guard-full-data-tests.mjs && npm run docs:dates');
  });
});

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import { WEEK } from '../scripts/_bundle-runner.mjs';
import {
  RESILIENCE_VALIDATION_BUNDLE_MEMBERS,
  RESILIENCE_VALIDATION_BUNDLE_NAME,
} from '../scripts/resilience-validation-bundle.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const scriptsDir = join(repoRoot, 'scripts');

const EXPECTED_MEMBERS = [
  { label: 'External-Benchmark', script: 'benchmark-resilience-external.mjs', timeoutMs: 300_000 },
  { label: 'Outcome-Backtest', script: 'backtest-resilience-outcomes.mjs', timeoutMs: 300_000 },
  { label: 'Sensitivity-Suite', script: 'validate-resilience-sensitivity.mjs', timeoutMs: 600_000 },
];

describe('resilience validation bundle contract', () => {
  it('runs the three required validation members in the declared order', () => {
    assert.equal(RESILIENCE_VALIDATION_BUNDLE_NAME, 'resilience-validation');
    assert.deepEqual(
      RESILIENCE_VALIDATION_BUNDLE_MEMBERS.map(({ label, script, timeoutMs }) => ({ label, script, timeoutMs })),
      EXPECTED_MEMBERS,
    );
  });

  it('schedules every validation member weekly without seed metadata', () => {
    for (const member of RESILIENCE_VALIDATION_BUNDLE_MEMBERS) {
      assert.equal(member.intervalMs, WEEK, `${member.label} must use the weekly bundle interval`);
      assert.equal('seedMetaKey' in member, false, `${member.label} is validation-only and must not emit a seed heartbeat`);
    }
  });

  it('references executable member scripts', () => {
    for (const member of RESILIENCE_VALIDATION_BUNDLE_MEMBERS) {
      assert.equal(existsSync(join(scriptsDir, member.script)), true, `${member.script} must exist`);
    }
  });
});

// The image loads tsx's tree into every process through NODE_OPTIONS, and those
// processes hold the production Redis token. A bare `npm install tsx@x`
// re-resolved esbuild/get-tsconfig/resolve-pkg-maps ranges against the live
// registry at every build and ran their install scripts.
describe('resilience validation image dependencies', () => {
  const dockerfile = readFileSync(join(repoRoot, 'Dockerfile.seed-bundle-resilience-validation'), 'utf-8');
  const manifestPath = 'docker/resilience-validation/package.json';
  const lockPath = 'docker/resilience-validation/package-lock.json';

  it('installs only from the committed lockfile, with install scripts off', () => {
    const runLines = dockerfile.split('\n').filter((line) => /^\s*(?:RUN\b|&&|\S.*\\$)/.test(line) && /\bnpm\b/.test(line));
    assert.ok(runLines.length > 0, 'the image must install its dependencies with npm');
    for (const line of runLines) {
      assert.doesNotMatch(line, /\bnpm\s+(?:install|i|add)\b/, `use npm ci, not npm install: ${line.trim()}`);
      assert.doesNotMatch(line, /--no-package-lock/, `the lockfile must decide every version: ${line.trim()}`);
      assert.match(line, /\bnpm ci\b.*--ignore-scripts/, `npm ci must run with --ignore-scripts: ${line.trim()}`);
    }
    assert.match(
      dockerfile,
      new RegExp(`^COPY ${manifestPath} ${lockPath} \\./$`, 'm'),
      'the image must copy the committed manifest and lockfile before npm ci',
    );
  });

  it('pins tsx exactly and locks its whole tree with integrity hashes', () => {
    const manifest = JSON.parse(readFileSync(join(repoRoot, manifestPath), 'utf-8'));
    const lock = JSON.parse(readFileSync(join(repoRoot, lockPath), 'utf-8'));
    assert.deepEqual(Object.keys(manifest.dependencies), ['tsx']);
    assert.match(manifest.dependencies.tsx, /^\d+\.\d+\.\d+$/, 'tsx must be an exact version');
    assert.deepEqual(lock.packages[''].dependencies, manifest.dependencies, 'lockfile is out of date with its manifest');
    assert.equal(lock.packages['node_modules/tsx'].version, manifest.dependencies.tsx);
    for (const [path, entry] of Object.entries(lock.packages)) {
      if (path === '') continue;
      assert.match(entry.resolved ?? '', /^https:\/\/registry\.npmjs\.org\//, `${path} must resolve from the npm registry`);
      assert.match(entry.integrity ?? '', /^sha512-/, `${path} must carry an integrity hash`);
    }
    // esbuild loads its binary from the platform package without a postinstall,
    // which is what makes --ignore-scripts safe. Railway builds linux/amd64.
    const esbuild = lock.packages['node_modules/esbuild'].version;
    assert.equal(lock.packages['node_modules/@esbuild/linux-x64']?.version, esbuild);
    assert.doesNotMatch(dockerfile, /--omit=optional/, 'esbuild\'s binary is an optional dependency');
  });
});

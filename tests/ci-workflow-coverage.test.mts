import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import YAML from 'yaml';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workflowsDir = resolve(root, '.github/workflows');
const packageJson = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
  scripts?: Record<string, string>;
};
const packageScripts = packageJson.scripts ?? {};
const read = (p: string) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

const deployGateWorkflow = read(resolve(workflowsDir, 'deploy-gate.yml'));
const deployGateScript = read(resolve(workflowsDir, '../scripts/deploy-gate.sh'));
const securityAuditWorkflow = read(resolve(workflowsDir, 'security-audit.yml'));
const securityAuditScript = read(resolve(root, '.github/scripts/audit-production-dependencies.mjs'));
const testWorkflow = read(resolve(workflowsDir, 'test.yml'));
const desktopBuildWorkflow = read(resolve(workflowsDir, 'build-desktop.yml'));
const desktopCanaryWorkflow = read(resolve(workflowsDir, 'test-linux-app.yml'));
const lintCodeWorkflow = read(resolve(workflowsDir, 'lint-code.yml'));
const lintCodeClassifier = read(resolve(root, '.github/scripts/lint-code-changes.sh'));
const protoCheckWorkflow = read(resolve(workflowsDir, 'proto-check.yml'));
const playwrightConfig = read(resolve(root, 'playwright.config.ts'));

describe('root dependency cache (#8710)', () => {
  const actionPath = resolve(root, '.github/actions/install-root-deps/action.yml');
  const readAction = () => {
    assert.ok(existsSync(actionPath), 'root installs must share the dependency cache action');
    return YAML.parse(read(actionPath));
  };

  it('uses an exact install-input, platform and Node key without partial restores', () => {
    const action = readAction();
    assert.equal(action.runs.using, 'composite');
    const cache = action.runs.steps.find((step) => step.id === 'node-modules');
    assert.match(cache.uses, /^actions\/cache\/restore@[a-f0-9]{40}$/);
    assert.equal(cache.with.path, 'node_modules');
    assert.equal(cache.with.key, "node-modules-v3-${{ runner.os }}-${{ runner.arch }}-node24-${{ hashFiles('package-lock.json', '.npmrc', 'vendor/braces/**', 'vendor/stream-json/**', 'vendor/vercel-og/**') }}-${{ steps.install-inputs.outputs.hash }}");
    assert.equal(cache.with['restore-keys'], undefined);
  });

  // The key hashes only the package.json fields an install reads. Hashing the
  // whole file made every scripts-only edit a miss in every job: run
  // 41229529882 reinstalled in 16 jobs for one changed test:e2e command. The
  // dependency fields stay in the key so a hit cannot mask a manifest that is
  // out of sync with the lockfile (#8716): that edit still misses, and npm ci
  // then fails on the mismatch.
  describe('install-input hash', () => {
    const hashStep = () => {
      const steps = readAction().runs.steps;
      const step = steps.find((s) => s.id === 'install-inputs');
      assert.ok(step, 'the action must hash the install inputs of package.json');
      assert.equal(step.shell, 'bash');
      assert.ok(steps.indexOf(step) < steps.findIndex((s) => s.id === 'node-modules'), 'the hash must exist before the restore reads it');
      return step;
    };
    const hashOf = (manifest: Record<string, unknown>) => {
      const dir = mkdtempSync(resolve(tmpdir(), 'wm-install-inputs-'));
      try {
        const output = resolve(dir, 'github-output');
        writeFileSync(resolve(dir, 'package.json'), JSON.stringify(manifest, null, 2));
        writeFileSync(output, '');
        execFileSync('bash', ['-c', hashStep().run], { cwd: dir, env: { ...process.env, GITHUB_OUTPUT: output } });
        const match = /^hash=([a-f0-9]{64})$/m.exec(readFileSync(output, 'utf8'));
        assert.ok(match, 'the step must publish a sha256 hash output');
        return match[1];
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const base = {
      name: 'fixture',
      version: '1.0.0',
      scripts: { postinstall: 'npm run inventory:facts', test: 'node --test' },
      dependencies: { a: '^1.0.0', b: '^2.0.0' },
      devDependencies: { c: '^3.0.0' },
      overrides: { d: '4.0.0' },
    };

    it('ignores edits that cannot change node_modules', () => {
      const same = hashOf(base);
      assert.equal(hashOf({ ...base, scripts: { ...base.scripts, test: 'node --test --shard=1/2', lint: 'biome lint' } }), same);
      assert.equal(hashOf({ ...base, version: '1.0.1', description: 'changed' }), same);
      assert.equal(hashOf({ ...base, dependencies: { b: '^2.0.0', a: '^1.0.0' } }), same, 'key order is not an input');
    });

    it('changes when a dependency field or an install lifecycle script changes', () => {
      const same = hashOf(base);
      const variants: Record<string, unknown>[] = [
        { ...base, dependencies: { ...base.dependencies, a: '^1.1.0' } },
        { ...base, devDependencies: {} },
        { ...base, optionalDependencies: { e: '1.0.0' } },
        { ...base, peerDependencies: { f: '1.0.0' } },
        { ...base, overrides: { d: '4.0.1' } },
        { ...base, peerDependenciesMeta: { f: { optional: true } } },
        { ...base, workspaces: ['packages/*'] },
        { ...base, bundleDependencies: ['a'] },
        { ...base, bundledDependencies: ['b'] },
        // npm ci reads allowScripts to decide which dependency install scripts run.
        { ...base, allowScripts: { esbuild: false } },
        { ...base, devEngines: { runtime: { name: 'node', version: '24' } } },
        // Every event npm ci runs for the root package (npm lib/commands/ci.js).
        ...['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare']
          .map((hook) => ({ ...base, scripts: { ...base.scripts, [hook]: 'node changed.mjs' } })),
      ];
      const hashes = variants.map(hashOf);
      for (const hash of hashes) assert.notEqual(hash, same);
      assert.equal(new Set(hashes).size, hashes.length);
    });
  });

  it('saves the clean install immediately on a successful miss, before consumers run', () => {
    const steps = readAction().runs.steps;
    const restore = steps.find((step) => step.id === 'node-modules');
    const installIndex = steps.findIndex((step) => step.run === 'npm ci');
    const save = steps[installIndex + 1];
    assert.equal(save?.uses, restore.uses.replace('/restore@', '/save@'));
    assert.match(save.uses, /^actions\/cache\/save@[a-f0-9]{40}$/);
    assert.equal(save.if, "steps.node-modules.outputs.cache-hit != 'true'");
    assert.equal(save.with.path, restore.with.path);
    assert.equal(save.with.key, '${{ steps.node-modules.outputs.cache-primary-key }}');
    assert.equal(steps[installIndex]['continue-on-error'], undefined);
    assert.equal(steps.some((step) => step.uses?.startsWith('actions/cache@')), false);
  });

  it('installs on a miss and regenerates repository inventory on an exact hit', () => {
    const steps = readAction().runs.steps;
    const cacheIndex = steps.findIndex((step) => step.id === 'node-modules');
    const install = steps.find((step) => step.run === 'npm ci');
    const inventory = steps.find((step) => step.run === 'npm run inventory:facts');
    assert.equal(install?.if, "steps.node-modules.outputs.cache-hit != 'true'");
    assert.equal(inventory?.if, "steps.node-modules.outputs.cache-hit == 'true'");
    assert.equal(packageScripts.postinstall, inventory.run);
    for (const step of [install, inventory]) {
      assert.equal(step.shell, 'bash');
      assert.ok(steps.indexOf(step) > cacheIndex);
    }
  });

  // The npm download cache is the fallback for a node_modules miss, so the
  // action restores it only then; restoring it in setup-node cost every job
  // 4-12s on hits that never read it.
  it('restores the npm download cache only on a miss, before npm ci, and saves it after the clean install', () => {
    const steps = readAction().runs.steps;
    const restore = steps.find((step) => step.id === 'npm-cache');
    const installIndex = steps.findIndex((step) => step.run === 'npm ci');
    assert.ok(restore, 'the action must restore the npm download cache on a miss');
    assert.match(restore.uses, /^actions\/cache\/restore@[a-f0-9]{40}$/);
    assert.equal(restore.if, "steps.node-modules.outputs.cache-hit != 'true' && inputs.npm-cache == 'true'");
    assert.equal(readAction().inputs['npm-cache'].default, 'true');
    assert.equal(restore.with.path, '~/.npm');
    assert.equal(restore.with.key, "npm-cache-v1-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('package-lock.json') }}");
    assert.ok(steps.indexOf(restore) < installIndex);
    const save = steps.find((step) => step.uses?.startsWith('actions/cache/save@') && step.with?.path === '~/.npm');
    assert.ok(steps.indexOf(save) > installIndex + 1, 'the clean node_modules save stays first after npm ci');
    assert.equal(save.if, "steps.node-modules.outputs.cache-hit != 'true' && inputs.npm-cache == 'true' && steps.npm-cache.outputs.cache-hit != 'true'");
    assert.equal(save.with.key, '${{ steps.npm-cache.outputs.cache-primary-key }}');
  });

  // Jobs that install nothing beyond the action leave setup-node's cache off
  // and use the action's miss-only fallback. Jobs with another npm install
  // (blog-site, pro-test, including through build:pro) keep setup-node's
  // cache for it and turn the action's off, so a miss restores it once.
  // unit-shards and unit-built-output restore their nested installed trees
  // instead (see the 'unit-shard nested dependency cache' and
  // 'unit-built-output nested dependency cache' blocks), so they are in the
  // first group.
  for (const [workflowText, jobIds, setupCache] of [
    [testWorkflow, ['docs-stats', 'sidecar', 'convex-tests', 'dom-tests', 'variant-smoke-shards', 'resilience-validation-smoke', 'unit-shards', 'unit-built-output', 'variant-smoke-pro-webmcp'], undefined],
    [read(resolve(workflowsDir, 'perf-style-layout-budget.yml')), ['measure'], undefined],
    [lintCodeWorkflow, ['biome', 'docs-lint'], undefined],
    [read(resolve(workflowsDir, 'typecheck.yml')), ['typecheck'], undefined],
  ] as const) {
    for (const jobId of jobIds) {
      it(`${jobId} uses the shared action after Node 24 setup with npm fallback`, () => {
        // A `parallel:` group holds its steps in a list; expand it in place so
        // the action is still found, and the order check still holds.
        const steps = YAML.parse(workflowText).jobs[jobId].steps
          .flatMap((step: { parallel?: unknown[] }) => step.parallel ?? [step]);
        const setup = steps.find((step) => step.uses?.startsWith('actions/setup-node@'));
        const install = steps.find((step) => step.uses === './.github/actions/install-root-deps');
        assert.ok(install, `${jobId} must use the shared root dependency action`);
        assert.equal(setup.with['node-version'], '24');
        assert.equal(setup.with.cache, setupCache);
        const expectedNpmCache = setupCache === undefined ? undefined
          // Exactly one of setup-node and the action restores ~/.npm in each part.
          : setupCache === 'npm' ? 'false' : "${{ startsWith(matrix.part, 'plugin-') && 'true' || 'false' }}";
        assert.equal(install.with?.['npm-cache'], expectedNpmCache);
        assert.ok(steps.indexOf(setup) < steps.indexOf(install));
        assert.equal(steps.some((step) => step.run === 'npm ci'), false);
      });
    }
  }
});

describe('unit-shard nested dependency cache', () => {
  // Each shard installed blog-site/ and scripts/ from setup-node's npm
  // download cache (4-9s to restore four lockfiles' downloads), then ran both
  // installs (7-10s). The installed trees are restored instead, keyed on
  // every file that decides their contents, and installed only on a miss.
  const steps = YAML.parse(testWorkflow).jobs['unit-shards'].steps
    .flatMap((step: { parallel?: unknown[] }) => step.parallel ?? [step]);
  const restore = steps.find((step) => step.id === 'nested-deps');
  const blogInstall = steps.find((step) => step.run === 'npm run ci:blog-site');
  const scriptsInstall = steps.find((step) => step.run === 'npm ci --prefix scripts --ignore-scripts --no-audit --no-fund');
  const save = steps.find((step) => step.uses?.startsWith('actions/cache/save@') && step.with?.key === '${{ steps.nested-deps.outputs.cache-primary-key }}');
  const tests = steps.find((step) => step.run?.includes('npm run test:data'));
  const miss = "steps.nested-deps.outputs.cache-hit != 'true'";

  it('restores both installed trees before the tests', () => {
    assert.ok(restore?.uses?.startsWith('actions/cache/restore@'));
    assert.deepEqual(restore.with.path.trim().split('\n'), ['blog-site/node_modules', 'scripts/node_modules']);
    assert.ok(steps.indexOf(restore) < steps.indexOf(tests));
  });

  it('keys the trees on every install input', () => {
    const key = restore.with.key;
    assert.match(key, /^nested-deps-v1-\$\{\{ runner\.os \}\}-\$\{\{ runner\.arch \}\}-node24-/);
    for (const input of [
      'blog-site/package.json',
      'blog-site/package-lock.json',
      'blog-site/.npmrc',
      'scripts/package.json',
      'scripts/package-lock.json',
      'scripts/.npmrc',
      '.npmrc',
    ]) {
      assert.ok(key.includes(`'${input}'`), `nested-deps key must hash ${input}`);
    }
  });

  it('installs and saves only on a miss, after the restore', () => {
    for (const step of [blogInstall, scriptsInstall, save]) {
      assert.ok(step, 'nested install and save steps must exist');
      assert.equal(step.if, miss);
      assert.ok(steps.indexOf(restore) < steps.indexOf(step));
    }
    assert.ok(steps.indexOf(blogInstall) < steps.indexOf(save));
    assert.ok(steps.indexOf(scriptsInstall) < steps.indexOf(save));
    assert.equal(save.with.path, restore.with.path);
  });

  // A restored tree skips both installs, so the tests must still notice a
  // tree that lacks what they need, and a changed install command must
  // change the key.
  it('keeps the scripts/ presence guard on the test step', () => {
    assert.equal(tests.env?.WM_EXPECT_SCRIPTS_DEPS, '1');
  });

  it('versions the key with the blog-site install command', () => {
    const scripts = JSON.parse(read(resolve(root, 'package.json'))).scripts;
    assert.equal(
      scripts['ci:blog-site'],
      'cross-env npm_config_allow_scripts= npm --prefix blog-site ci --prefer-offline',
      'ci:blog-site changed: bump nested-deps-vN in the unit-shards cache key, then update this string',
    );
    assert.match(restore.with.key, /^nested-deps-v1-/);
  });
});

describe('unit-built-output nested dependency cache', () => {
  // setup-node restored the npm download cache for three lockfiles (6-9s,
  // mostly the root's), then blog-site and pro-test installed from it (3s and
  // 12s). The installed trees are restored instead and installed only on a
  // miss, like the unit shards' nested-deps cache.
  const steps = YAML.parse(testWorkflow).jobs['unit-built-output'].steps
    .flatMap((step: { parallel?: unknown[] }) => step.parallel ?? [step]);
  const restore = steps.find((step) => step.id === 'built-output-deps');
  const blogInstall = steps.find((step) => step.run === 'npm run ci:blog-site');
  const proInstall = steps.find((step) => step.run === 'npm --prefix pro-test ci --prefer-offline');
  const save = steps.find((step) => step.uses?.startsWith('actions/cache/save@') && step.with?.key === '${{ steps.built-output-deps.outputs.cache-primary-key }}');
  const blogBuild = steps.find((step) => step.run?.includes('npm --prefix blog-site run build'));
  const proBuild = steps.find((step) => step.run === 'npm --prefix pro-test run build');
  const miss = "steps.built-output-deps.outputs.cache-hit != 'true'";

  it('restores both installed trees before the builds that read them', () => {
    assert.ok(restore?.uses?.startsWith('actions/cache/restore@'));
    assert.deepEqual(restore.with.path.trim().split('\n'), ['blog-site/node_modules', 'pro-test/node_modules']);
    assert.ok(blogBuild && proBuild, 'the blog-site and /pro builds must exist');
    assert.ok(steps.indexOf(save) < steps.indexOf(blogBuild));
    assert.ok(steps.indexOf(save) < steps.indexOf(proBuild));
  });

  it('keys the trees on the inputs the Vercel build install marker hashes', async () => {
    // scripts/install-nested-deps.mjs reuses a cached tree on Vercel when its
    // marker matches. Its inputs and this cache key must stay the same set.
    const { keyInputs, NESTED_WORKSPACES } = await import('../scripts/install-nested-deps.mjs');
    const hashed = new Set<string>();
    for (const workspace of NESTED_WORKSPACES) {
      for (const file of keyInputs(workspace, root)) {
        const rel = file.slice(root.length + 1).split('\\').join('/');
        hashed.add(rel.startsWith('vendor/') ? 'vendor/**' : rel);
      }
    }
    const ciInputs = [...restore.with.key.matchAll(/'([^']+)'/g)].map((match) => match[1]);
    assert.deepEqual([...hashed].sort(), [...ciInputs].sort());
  });

  it('keys the trees on every install input', () => {
    const key = restore.with.key;
    assert.match(key, /^built-output-deps-v1-\$\{\{ runner\.os \}\}-\$\{\{ runner\.arch \}\}-node24-/);
    for (const input of [
      'blog-site/package.json',
      'blog-site/package-lock.json',
      'blog-site/.npmrc',
      'pro-test/package.json',
      'pro-test/package-lock.json',
      'pro-test/.npmrc',
      '.npmrc',
      'vendor/**',
    ]) {
      assert.ok(key.includes(`'${input}'`), `built-output-deps key must hash ${input}`);
    }
  });

  it('installs and saves only on a miss, after the restore and before the save', () => {
    for (const step of [blogInstall, proInstall, save]) {
      assert.ok(step, 'nested install and save steps must exist');
      assert.equal(step.if, miss);
      assert.ok(steps.indexOf(restore) < steps.indexOf(step));
    }
    assert.ok(steps.indexOf(blogInstall) < steps.indexOf(save));
    assert.ok(steps.indexOf(proInstall) < steps.indexOf(save));
    assert.equal(save.with.path, restore.with.path);
    // A hit must skip every nested install, or the restore buys nothing.
    assert.equal(steps.some((step) => /ci:blog-site|pro-test ci/.test(step.run ?? '') && step.if !== miss), false,
      'no unconditional nested install may remain');
  });

  it('runs the same install and build build:pro runs, with install scripts off', async () => {
    const scripts = JSON.parse(read(resolve(root, 'package.json'))).scripts;
    assert.equal(
      scripts['build:pro'],
      'node scripts/install-nested-deps.mjs pro-test && npm --prefix pro-test run build',
      'build:pro changed: mirror it in unit-built-output\'s /pro install and build steps, bump built-output-deps-vN, then update this string',
    );
    // build:pro installs through install-nested-deps; its npm ci must be the
    // command this job runs on a miss, with install scripts off in both.
    const { installArgs } = await import('../scripts/install-nested-deps.mjs');
    assert.equal(['npm', ...installArgs('pro-test')].join(' '), proInstall.run);
    assert.match(read(resolve(root, 'scripts/install-nested-deps.mjs')), /npm_config_allow_scripts: ''/);
    assert.equal(proInstall.env?.npm_config_allow_scripts, '');
    assert.equal(
      scripts['ci:blog-site'],
      'cross-env npm_config_allow_scripts= npm --prefix blog-site ci --prefer-offline',
      'ci:blog-site changed: bump built-output-deps-vN in the unit-built-output cache key, then update this string',
    );
  });
});

describe('shipped desktop Node coverage (#5909, #9906)', () => {
  const steps = YAML.parse(testWorkflow).jobs.sidecar.steps;
  const setup = steps.find((step) => step.name === 'Setup the shipped Node.js runtime');
  const bundle = steps.find((step) => step.name === 'Bundle the shipped Node.js runtime');
  const build = steps.find((step) => step.name === 'Build the sidecar handler bundles');
  const shippedTest = steps.find((step) => step.name === 'Test sidecar with the shipped Node.js runtime');

  it('installs and copies the pinned runtime after the repository Node suite', () => {
    assert.ok(setup && bundle && build && shippedTest);
    const repoSuite = steps.findIndex((step) => step.run === 'npm run test:sidecar');
    assert.ok(repoSuite >= 0);
    assert.ok(steps.indexOf(setup) > repoSuite);
    assert.ok(steps.indexOf(setup) > steps.indexOf(build), 'Node 24 must build the handler bundles before setup-node switches the job to the shipped runtime');
    assert.ok(steps.indexOf(bundle) > steps.indexOf(setup));
    assert.ok(steps.indexOf(shippedTest) > steps.indexOf(bundle));
    assert.ok(steps.indexOf(shippedTest) > steps.indexOf(build));
    assert.match(setup.uses, /^actions\/setup-node@[a-f0-9]{40}$/);
    assert.equal(setup.with?.['node-version-file'], 'scripts/bundled-node-version');
    assert.equal(setup.with?.architecture, 'x64');
    assert.equal(bundle.run, 'node scripts/bundle-node-runtime.mjs --target x86_64-unknown-linux-gnu');
    for (const step of [setup, bundle, build, shippedTest]) assert.equal(step['continue-on-error'], undefined);
    for (const step of [setup, bundle, build, shippedTest]) assert.equal(step.if, undefined);
  });

  for (const exitCode of [0, 37]) {
    it(`uses the bundled binary and preserves suite exit ${exitCode}`, () => {
      assert.ok(shippedTest);
      const dir = mkdtempSync(resolve(tmpdir(), 'wm-shipped-node-'));
      try {
        const bundledDir = resolve(dir, 'src-tauri/sidecar/node');
        const toolsDir = resolve(dir, 'tools');
        mkdirSync(bundledDir, { recursive: true });
        mkdirSync(toolsDir);
        writeFileSync(resolve(bundledDir, 'node'), '#!/bin/sh\necho shipped-node "$@"\n', { mode: 0o755 });
        writeFileSync(resolve(toolsDir, 'npm'), `#!/bin/sh\n[ "$*" = 'run test:sidecar:desktop' ] || exit 99\nnode\nexit ${exitCode}\n`, { mode: 0o755 });
        const result = spawnSync('bash', ['-e', '-c', shippedTest.run], {
          cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${toolsDir}:${process.env.PATH}` },
        });
        assert.equal(result.status, exitCode, result.stderr);
        // The shipped-route check runs on the bundled binary, and only after the suite passed.
        const lines = ['shipped-node --version', 'shipped-node'];
        if (exitCode === 0) lines.push('shipped-node scripts/check-sidecar-shipped-routes.mjs');
        assert.equal(result.stdout, `${lines.join('\n')}\n`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

describe('browser-loss artifact capture (#6501, #7880)', () => {
  for (const exitCode of [0, 17]) {
    it(`retains logs after output cleanup and preserves smoke exit ${exitCode}`, () => {
      const workflow = YAML.parse(testWorkflow);
      const step = workflow.jobs['variant-smoke-shards'].steps.find(
        (candidate: { name?: string }) => candidate.name === 'Run ci-smoke with browser-loss diagnostics',
      );
      assert.ok(step, 'both current smoke shards must run the diagnostic capture');
      const dir = mkdtempSync(resolve(tmpdir(), 'wm-browser-loss-capture-'));
      try {
        mkdirSync(resolve(dir, 'bin'));
        // Model Playwright opening its debug file before clearing outputDir.
        // Two workers then emit evidence that must survive the same invocation.
        writeFileSync(resolve(dir, 'bin/npm'), `#!${process.execPath}
const fs = require('node:fs');
if (process.env.DEBUG !== 'pw:browser') process.exit(98);
const fd = process.env.DEBUG_FILE ? fs.openSync(process.env.DEBUG_FILE, 'w') : 2;
fs.rmSync('test-results', { recursive: true, force: true });
fs.mkdirSync('test-results');
fs.writeFileSync('test-results/trace.zip', 'retained trace');
fs.writeSync(fd, 'pw:browser [pid=101] <process did exit: exitCode=null, signal=SIGKILL>\\n');
fs.writeSync(fd, 'pw:browser [pid=102] <process did exit: exitCode=0, signal=null>\\n');
console.log('smoke completed');
process.exit(${exitCode});
`, { mode: 0o755 });
        writeFileSync(resolve(dir, 'bin/free'), '#!/bin/sh\nprintf "Mem: 16384 2048 14336\\n"\n', { mode: 0o755 });
        const result = spawnSync('bash', ['-c', step.run.replaceAll('${{ matrix.shard }}', '1')], {
          cwd: dir,
          env: { ...process.env, ...step.env, PATH: `${dir}/bin:${process.env.PATH}` },
          encoding: 'utf8',
          timeout: 15_000,
        });
        assert.equal(result.status, exitCode, result.stderr);
        const log = read(resolve(dir, 'test-results/browser-loss/playwright.log'));
        assert.match(log, /pid=101.*signal=SIGKILL/);
        assert.match(log, /pid=102.*exitCode=0/);
        assert.match(log, /smoke completed/);
        assert.match(read(resolve(dir, 'test-results/browser-loss/memory-samples.log')), /Mem: 16384 2048 14336/);
        assert.equal(read(resolve(dir, 'test-results/trace.zip')), 'retained trace');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
const workflowText = readdirSync(workflowsDir)
  .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
  .map((name) => read(resolve(workflowsDir, name)))
  .join('\n');

const REQUIRED_PR_SCRIPTS = [
  'test:data',
  'test:sidecar',
  'test:convex',
  'test:resilience-validation-smoke',
] as const;

// Every regression guard the combined ci-smoke invocation must keep exercising.
// Dropping a spec from its command line is how a guard can stop being invoked
// while CI stays green, so the required spec list is pinned here.
const REQUIRED_CI_SMOKE_SPECS = [
  'e2e/variant-live-smoke.spec.ts',
  'e2e/country-brief.spec.ts',
  'e2e/mcp-grant-consent.spec.ts',
  'e2e/mcp-upgrade.spec.ts',
  'e2e/bootstrap-request-budget.spec.ts',
  'e2e/settings-panel-live-apply.spec.ts',
  'e2e/dashboard-lcp-attribution.spec.ts',
  'e2e/keyword-spike-flow.spec.ts',
  'e2e/dompurify-regression.spec.ts',
  'e2e/a11y-axe-scan.spec.ts',
  'e2e/map-overlay-marker-budget.spec.ts',
  'e2e/blocked-storage-services.spec.ts',
  'e2e/circuit-breaker-persistence.spec.ts',
  'e2e/imd-hydration.spec.ts',
  'e2e/mcp-webcam.spec.ts',
  'e2e/news-panel-activity.spec.ts',
  'e2e/dev-server-hermetic.spec.ts',
  'e2e/pinned-webcams.spec.ts',
  'e2e/pro-activation.spec.ts',
  'e2e/pro-banner-mobile.spec.ts',
  'e2e/runtime-fetch.spec.ts',
  'e2e/widget-sandbox.spec.ts',
  'e2e/widget-builder.spec.ts',
  'e2e/rag-vector-store.spec.ts',
  'e2e/verify-physical.spec.ts',
  'e2e/zoom-hidden-marker-hits.spec.ts',
  'e2e/economic-calendar.spec.ts',
  'e2e/mobile-touch-controls.spec.ts',
] as const;

const REQUIRED_TEST_JOBS = [
  'unit',
  'sidecar',
  'convex-tests',
  'variant-smoke-full',
  'resilience-validation-smoke',
  'desktop-config',
  'desktop-node-windows',
  'desktop-rust',
] as const;

const TIMEOUT_CAPPED_TEST_JOBS = [
  'consumer-prices',
  'sidecar',
  'convex-tests',
  'variant-smoke-shards',
  'variant-smoke-pro-webmcp',
  'variant-smoke-full',
  'resilience-validation-smoke',
  'desktop-config',
  'desktop-node-windows',
  'desktop-rust',
] as const;

const REQUIRED_GATE_WORKFLOWS = [
  'Test',
  'Typecheck',
  'Lint Code',
  'Security Audit',
  'Stacked Merge Guard',
  'Proto Generation Check',
] as const;

const REQUIRED_NON_TEST_GATE_CHECKS = [
  'typecheck',
  'biome',
  'docs-lint',
  'security-audit',
  'stacked-merge-guard',
  'proto-freshness',
] as const;

// Jobs covered by an aggregate check rather than required under their own
// names. Matrix jobs publish one check run per entry and have no single name
// for the gate to match. A companion non-matrix job can share the same
// aggregate so branch protection retains one stable public contract. Each
// exemption is valid only while the required aggregate directly needs it.
const GATE_CHECK_EXEMPTIONS: Record<string, { workflow: string; coveredBy: string }> = {
  'audit-lockfile': { workflow: 'Security Audit', coveredBy: 'security-audit' },
  'audit-rust': { workflow: 'Security Audit', coveredBy: 'security-audit' },
  'unit-shards': { workflow: 'Test', coveredBy: 'unit' },
  'unit-built-output': { workflow: 'Test', coveredBy: 'unit' },
  'variant-smoke-shards': { workflow: 'Test', coveredBy: 'variant-smoke-full' },
  'variant-smoke-pro-webmcp': { workflow: 'Test', coveredBy: 'variant-smoke-full' },
};

const REQUIRED_RESILIENCE_VALIDATION_INPUTS = [
  'Dockerfile.seed-bundle-resilience-validation',
  'docker/resilience-validation/',
  'docs/methodology/country-resilience-index/validation/',
  'scripts/benchmark-resilience-external.mjs',
  'scripts/backtest-resilience-outcomes.mjs',
  'scripts/validate-resilience-sensitivity.mjs',
  'scripts/seed-bundle-resilience-validation.mjs',
  'scripts/_bundle-runner.mjs',
] as const;

// Desktop drift gates (#5902): the literal awk patterns each change filter
// must keep, so a filter refactor cannot silently un-gate a desktop-breaking
// path class (the exact drift class #5902 exists to close).
const REQUIRED_DESKTOP_CONFIG_INPUTS = [
  'src-tauri/',
  'package.json',
  'scripts/repack-linux-appimage.sh',
  'scripts/prefetch-appimage-tools.sh',
  'scripts/fetch-with-retry.sh',
  'scripts/sync-desktop-version.mjs',
  'scripts/check-changelog-release.mjs',
  'CHANGELOG.md',
  'scripts/check-desktop-build-env.mjs',
  'scripts/check-rust-security-floors.mjs',
  'scripts/bundle-node-runtime.mjs',
  'scripts/bundled-node-version',
] as const;

const REQUIRED_DESKTOP_RUST_INPUTS = [
  'src-tauri/sidecar/',
  'src-tauri/',
] as const;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function workflowRegexNeedle(path: string): string {
  return path.replaceAll('/', '\\/').replaceAll('.', '\\.');
}

function shellAwkAssignmentBlock(variable: string): string {
  const start = `${variable}=$(printf '%s\\n' "$FILES" | awk '`;
  const startIndex = testWorkflow.indexOf(start);
  assert.notEqual(startIndex, -1, `test.yml must define ${variable}`);
  const end = "\n          ')";
  const endIndex = testWorkflow.indexOf(end, startIndex);
  assert.notEqual(endIndex, -1, `test.yml must terminate ${variable}`);
  return testWorkflow.slice(startIndex, endIndex + end.length);
}

function evaluateAwkAssignmentBlock(block: string, files: string[]): number {
  const program = block.slice(block.indexOf("awk '") + 5, block.lastIndexOf("'"));
  const output = execFileSync('awk', [program], {
    input: `${files.join('\n')}\n`,
    encoding: 'utf8',
  });
  return Number(output.trim());
}

function testJobBlock(job: string): string {
  const match = testWorkflow.match(new RegExp(`\\n  ${escapeRegExp(job)}:\\n[\\s\\S]*?(?=\\n  [\\w-]+:\\n|\\n$)`));
  assert.ok(match, `test.yml must define ${job}`);
  return match[0];
}

function workflowJobBlock(workflow: string, job: string): string {
  const match = workflow.match(new RegExp(`\\n  ${escapeRegExp(job)}:\\n[\\s\\S]*?(?=\\n  [\\w-]+:\\n|\\n$)`));
  assert.ok(match, `workflow must define ${job}`);
  return match[0];
}

// On push, schedule, and workflow_dispatch, github.event.pull_request.number is
// empty. A group that interpolates only that field collapses to a shared prefix
// (`proto-freshness-`), and cancel-in-progress: true then evicts sibling
// mainline runs that still owe the deploy gate a verdict (#8445).
// The empty-on-non-PR operand must sit immediately before the unique fallback:
// `github.ref || github.sha` still matches a bare `|| github.sha` and still
// collapses every push to main onto one group.
const NON_PR_CONCURRENCY_FALLBACK =
  /github\.event\.pull_request\.number\s*\|\|\s*github\.(?:sha|run_id)\b/;
const PR_ONLY_CANCEL_IN_PROGRESS = "${{ github.event_name == 'pull_request' }}";
// Test is the one gated workflow whose main pushes deliberately share a group:
// deploy-gate.sh recognises a cancelled main Test run as superseded (pending,
// never failure), and only for the workflow named Test. Any other workflow that
// collapses main pushes still trips the #8445 guard.
const TEST_SUPERSEDING_GROUP =
  "test-${{ github.event.pull_request.number || (github.event_name == 'push' && github.ref == 'refs/heads/main' && github.run_attempt == '1' && 'main') || github.run_id }}";

function workflowLevelConcurrency(source: string): {
  group?: unknown;
  'cancel-in-progress'?: unknown;
} | null {
  const concurrency = (YAML.parse(source) as { concurrency?: unknown }).concurrency;
  if (typeof concurrency !== 'object' || concurrency === null) return null;
  return concurrency as { group?: unknown; 'cancel-in-progress'?: unknown };
}

function cancelsUnconditionallyWithoutNonPrFallback(source: string): boolean {
  const concurrency = workflowLevelConcurrency(source);
  if (!concurrency) return false;
  const cancel = concurrency['cancel-in-progress'];
  // Boolean true always evicts. Any other expression does too, unless it is
  // exactly the #8443 PR-only form. `${{ true }}` used to skip this helper.
  const isUnconditionalCancel =
    cancel === true || (typeof cancel === 'string' && cancel !== PR_ONLY_CANCEL_IN_PROGRESS);
  if (!isUnconditionalCancel) return false;
  if (concurrency.group === TEST_SUPERSEDING_GROUP && (YAML.parse(source) as { name?: string }).name === 'Test') return false;
  return typeof concurrency.group !== 'string' || !NON_PR_CONCURRENCY_FALLBACK.test(concurrency.group);
}

function workflowStepBlock(workflow: string, stepName: string): string {
  const marker = `\n      - name: ${stepName}\n`;
  const startIndex = workflow.indexOf(marker);
  assert.notEqual(startIndex, -1, `workflow must define step ${stepName}`);
  const nextStepIndex = workflow.indexOf('\n      - ', startIndex + marker.length);
  return workflow.slice(startIndex, nextStepIndex === -1 ? workflow.length : nextStepIndex);
}

function workflowStepBlocksByUses(workflow: string, action: string): string[] {
  const marker = new RegExp(`\\n      - uses: ${escapeRegExp(action)}@[^\\n]+\\n`, 'g');
  const blocks: string[] = [];
  for (const match of workflow.matchAll(marker)) {
    const startIndex = match.index ?? -1;
    assert.notEqual(startIndex, -1, `workflow must define ${action}`);
    const nextStepIndex = workflow.indexOf('\n      - ', startIndex + match[0].length);
    blocks.push(workflow.slice(startIndex, nextStepIndex === -1 ? workflow.length : nextStepIndex));
  }
  assert.ok(blocks.length > 0, `workflow must define ${action}`);
  return blocks;
}

// Every step of a job block, with the offset it starts at so a caller can ask
// where a step sits relative to another (step ORDER decides whether an
// `if: failure()` step can see what an earlier step produced).
function jobSteps(jobBlock: string): { block: string; offset: number }[] {
  // Anchored with `m` rather than a leading `\n`: consuming the newline that
  // separates two steps would leave the next step with no `\n` to match on,
  // and matchAll would silently return every OTHER step.
  const steps: { block: string; offset: number }[] = [];
  for (const match of jobBlock.matchAll(/^ {6}- [^\n]*\n(?:(?! {6}- )[^\n]*\n)*/gm)) {
    steps.push({ block: `\n${match[0]}`, offset: match.index ?? 0 });
  }
  return steps;
}

// The `path:` of an upload step, normalized, as a list — the input accepts a
// single path or a block scalar of several, and a guard that only understood
// the single-path form would redden the day someone adds a second path.
function stepPaths(stepBlock: string): string[] {
  const inline = stepBlock.match(/\n {10}path: (?!\|)([^\n]+)/);
  if (inline) return [inline[1].trim().replace(/\/$/, '')];
  const block = stepBlock.match(/\n {10}path: \|[-+]?\n((?: {12}[^\n]*\n)+)/);
  if (!block) return [];
  return block[1]
    .split('\n')
    .map((line) => line.trim().replace(/\/$/, ''))
    .filter((line) => line.length > 0);
}

function shellArgvTokens(command: string): string[] {
  const tokens: string[] = [];
  for (const token of command.trim().split(/\s+/)) {
    if (token.startsWith('#')) break;
    tokens.push(token);
  }
  return tokens;
}

function workflowRunScript(stepBlock: string): string {
  const marker = '\n        run: |\n';
  const startIndex = stepBlock.indexOf(marker);
  assert.notEqual(startIndex, -1, 'workflow step must have a block run script');
  return stepBlock
    .slice(startIndex + marker.length)
    .split('\n')
    .map((line) => line.replace(/^ {10}/, ''))
    .join('\n');
}

function runReleasePreflight(stepBlock: string, eventName: string, draft: string, value: string): void {
  const script = workflowRunScript(stepBlock)
    .replaceAll('${{ github.event_name }}', eventName)
    .replaceAll('${{ github.event.inputs.draft }}', draft);
  const names = [
    'VITE_CLERK_PUBLISHABLE_KEY',
    'VITE_WS_RELAY_URL',
    'VITE_PMTILES_URL_PUBLIC',
    'CONVEX_URL',
  ];
  const env = Object.fromEntries(names.map((name) => [name, value]));
  execFileSync('bash', ['-e', '-o', 'pipefail', '-c', script], { env, encoding: 'utf8' });
}

function evaluateDesktopConfigFilter(filter: string, files: string[]): string {
  const fileArgs = files.map((file) => JSON.stringify(file)).join(' ');
  const script = `FILES=$(printf '%s\\n' ${fileArgs}); ${filter}; printf '%s' "$DESKTOP_CONFIG"`;
  return execFileSync('bash', ['-euo', 'pipefail', '-c', script], { encoding: 'utf8' }).trim();
}

function workflowJobNames(workflow: string, label: string): string[] {
  const jobs: string[] = [];
  let inJobs = false;

  for (const line of workflow.split('\n')) {
    if (/^jobs:\s*$/.test(line)) {
      inJobs = true;
      continue;
    }
    if (inJobs && /^\S[^:]*:\s*$/.test(line)) {
      break;
    }
    const match = inJobs ? line.match(/^ {2}([A-Za-z0-9_-]+):(?:\s|$)/) : null;
    if (match?.[1]) {
      jobs.push(match[1]);
    }
  }

  assert.ok(jobs.length > 0, `${label} must define at least one job under jobs:`);
  return jobs;
}

// Maps a workflow's display name (`name:` at column 0) to its source, so the
// gate checks below key off the same names deploy-gate.yml's `workflow_run`
// trigger uses rather than a hand-maintained name-to-filename table.
//
// Two workflows sharing a display name would make this map silently keep one
// and drop the other, so the checks below could pass while the dropped
// workflow's jobs gate nothing. `workflow_run` matches by name too, so the
// ambiguity is real for the gate, not just for this test — fail on it here.
function gatedWorkflowSources(): Map<string, string> {
  const byName = new Map<string, string>();
  const filesByName = new Map<string, string>();

  for (const file of readdirSync(workflowsDir).filter((n) => n.endsWith('.yml') || n.endsWith('.yaml'))) {
    const source = read(resolve(workflowsDir, file));
    const name = source.match(/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, '');
    if (!name) continue;

    assert.ok(
      !filesByName.has(name),
      `workflows must have unique names; ${filesByName.get(name)} and ${file} are both named "${name}", so workflow_run and the deploy gate cannot tell them apart`,
    );
    filesByName.set(name, file);
    byName.set(name, source);
  }

  return byName;
}

// The check-run name GitHub publishes for a job: its `name:` override when it
// has one, otherwise the job id. A `name:` containing a `${{ … }}` expression
// (matrix fan-out) resolves per matrix entry, so no single literal name exists
// for the gate to match.
function effectiveCheckName(workflow: string, job: string): { name: string; templated: boolean } {
  const nameOverride = workflowJobBlock(workflow, job).match(/^ {4}name:\s*(.+)$/m)?.[1];
  if (!nameOverride) {
    return { name: job, templated: false };
  }

  const value = nameOverride.trim().replace(/^['"]|['"]$/g, '');
  return { name: value, templated: value.includes('${{') };
}

function parseJsonArrayLiteral(source: string, regex: RegExp, label: string): string[] {
  const match = source.match(regex);
  assert.ok(match?.[1], `deploy-gate.yml must define ${label}`);
  const parsed = JSON.parse(match[1]);
  assert.ok(Array.isArray(parsed), `${label} must be a JSON array`);
  for (const value of parsed) {
    assert.equal(typeof value, 'string', `${label} entries must be strings`);
  }
  return parsed;
}

// The checks the gate requires of a commit built from these workflows. While
// open PRs still run the old Lint Code and Typecheck layout, deploy-gate.sh
// keeps the old names in `required` and swaps them for `lint_layout.marker`
// when a commit publishes it (#11220). These workflows publish the marker, so
// apply the same swap.
function deployGateRequiredChecks(): string[] {
  const required = parseJsonArrayLiteral(deployGateScript, /\n\s*required='(\[[^\n]+])'/, 'required checks');
  const layoutLiteral = deployGateScript.match(/\n\s*lint_layout='(\{[^\n]+\})'/)?.[1];
  if (!layoutLiteral) {
    return required;
  }
  const layout = JSON.parse(layoutLiteral) as { marker: string; replaces: string[] };
  const effective = required.filter((check) => !layout.replaces.includes(check));
  if (!effective.includes(layout.marker)) {
    effective.push(layout.marker);
  }
  return effective;
}

function deployGateWorkflowRunNames(): string[] {
  return parseJsonArrayLiteral(deployGateWorkflow, /workflows:\s*(\[[^\n]+])/, 'workflow_run workflows');
}

function collectPackageLockfiles(): string[] {
  return execFileSync('git', ['ls-files', '*package-lock.json'], { cwd: root, encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
    .sort();
}

function collectDockerfiles(): string[] {
  return execFileSync('git', ['ls-files', '*Dockerfile*'], { cwd: root, encoding: 'utf8' })
    .split('\n')
    .filter((file) => /(^|\/)Dockerfile(\.|$)/.test(file))
    .sort();
}

function collectActionFiles(repoRoot: string): string[] {
  const workflows = readdirSync(resolve(repoRoot, '.github/workflows'))
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => `.github/workflows/${name}`);
  const collectDefinitions = (dir: string): string[] => {
    if (!existsSync(resolve(repoRoot, dir))) return [];
    return readdirSync(resolve(repoRoot, dir), { withFileTypes: true }).flatMap((entry) => {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) return collectDefinitions(path);
      return /^action\.ya?ml$/.test(entry.name) ? [path] : [];
    });
  };
  return [...workflows, ...collectDefinitions('.github/actions')].sort();
}

function unpinnedActionUses(source: string): string[] {
  type Step = { uses?: unknown; steps?: Step[]; parallel?: Step[] };
  const document = YAML.parse(source) as {
    jobs?: Record<string, Step>;
    runs?: { steps?: Step[] };
  } | null;
  const steps = [
    ...Object.values(document?.jobs ?? {}).flatMap((job) => [job, ...(job.steps ?? [])]),
    ...(document?.runs?.steps ?? []),
  ];
  const expandGroups = (entries: Step[]): Step[] => entries.flatMap((step) => [step, ...expandGroups(step.parallel ?? [])]);
  return expandGroups(steps).flatMap(({ uses }) => {
    if (uses === undefined) return [];
    if (typeof uses !== 'string') return [String(uses)];
    if (uses.startsWith('./')) return [];
    const pinned = uses.startsWith('docker://')
      ? /^docker:\/\/[^@\s]+@sha256:[0-9a-f]{64}$/i.test(uses)
      : /^[^@\s]+@[0-9a-f]{40}$/i.test(uses);
    return pinned ? [] : [uses];
  });
}

describe('GitHub Actions pinning guard', () => {
  const sha = 'a'.repeat(40);
  const workflow = (uses: string) => `jobs:\n  check:\n    steps:\n      - uses: ${uses}\n`;

  it('rejects mutable actions in list entries, quoted values and flow mappings', () => {
    for (const source of [
      workflow('example/action@v1'),
      workflow('"example/action@main"'),
      'jobs: { check: { steps: [{ uses: example/action@v1 }] } }',
      workflow('example/action@abcdef0'),
      workflow('example/action'),
    ]) {
      assert.equal(unpinnedActionUses(source).length, 1, source);
    }
  });

  it('checks reusable workflow jobs and composite action steps', () => {
    assert.equal(unpinnedActionUses('jobs:\n  call:\n    uses: example/repo/.github/workflows/check.yml@main\n').length, 1);
    assert.equal(unpinnedActionUses('runs:\n  using: composite\n  steps:\n    - uses: example/action@v1\n').length, 1);
  });

  it('checks actions inside parallel groups in workflows and composites', () => {
    const steps = [{ parallel: [
      { name: 'Mutable action', uses: 'example/action@v1' },
      { parallel: [{ uses: 'example/action@main' }, { uses: `example/action@${sha}` }] },
    ] }];
    for (const document of [{ jobs: { check: { steps } } }, { runs: { using: 'composite', steps } }]) {
      assert.deepEqual(unpinnedActionUses(YAML.stringify(document)), ['example/action@v1', 'example/action@main']);
    }
  });

  it('allows full commit SHAs, local actions and immutable Docker actions', () => {
    for (const uses of [`example/action@${sha}`, `"example/action@${sha}"`, './.github/actions/local', `docker://alpine@sha256:${'b'.repeat(64)}`]) {
      assert.deepEqual(unpinnedActionUses(workflow(uses)), [], uses);
    }
    assert.deepEqual(unpinnedActionUses(`jobs:\n  call:\n    uses: example/repo/.github/workflows/check.yml@${sha}\n`), []);
  });

  it('rejects mutable Docker actions and malformed YAML', () => {
    assert.equal(unpinnedActionUses(workflow('docker://alpine:latest')).length, 1);
    assert.throws(() => unpinnedActionUses('jobs: [invalid'));
  });

  it('flags non-string uses values instead of skipping them', () => {
    assert.deepEqual(unpinnedActionUses('jobs:\n  check:\n    steps:\n      - uses:\n'), ['null']);
    assert.deepEqual(unpinnedActionUses(workflow('123')), ['123']);
  });

  it('ignores uses text inside shell scripts and action inputs', () => {
    assert.deepEqual(unpinnedActionUses('jobs:\n  check:\n    steps:\n      - run: |\n          uses: example/action@v1\n      - uses: ./.github/actions/local\n        with:\n          uses: example/input@v1\n'), []);
  });

  it('discovers workflows and nested composite definitions with either YAML extension', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'wm-action-pins-'));
    try {
      const files = ['.github/workflows/check.yml', '.github/workflows/release.yaml', '.github/actions/local/action.yml', '.github/actions/nested/local/action.yaml'];
      for (const file of [...files, '.github/actions/local/README.md']) {
        mkdirSync(dirname(resolve(dir, file)), { recursive: true });
        writeFileSync(resolve(dir, file), '');
      }
      assert.deepEqual(collectActionFiles(dir), files.sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function securityAuditSteps() {
  const job = YAML.parse(securityAuditWorkflow).jobs['audit-lockfile'];
  assert.equal(job.strategy, undefined, 'lockfile audits must share one job without matrix fan-out');
  return job.steps.filter((step: { run?: string }) => step.run?.includes('node .github/scripts/audit-production-dependencies.mjs'));
}

function securityAuditLockfiles(): string[] {
  return securityAuditSteps().map((step: { run: string }) => step.run.match(/--lockfile "([^"]+)"/)?.[1]).sort();
}

describe('MCP live smoke — the production detection net', () => {
  const smokeWorkflow = read(resolve(workflowsDir, 'mcp-live-smoke.yml'));

  // A 2026-09-03 FUNCTION_INVOCATION_FAILED outage ran 13:24→16:30 UTC and was
  // caught by neither Sentry nor Axiom (the platform kills the function before
  // any handler code runs, so nothing first-party can observe it). The schedule
  // is therefore the only net for a failure BETWEEN deploys, and its cadence is
  // the upper bound on how long one can run unnoticed. At `23 */6 * * *` the
  // outage fell entirely between the 12:23 and 18:23 runs.
  it('probes production at least four times an hour, not six-hourly', () => {
    const crons = Array.from(
      smokeWorkflow.matchAll(/^\s+- cron:\s*['"]([^'"]+)['"]/gm),
      ([, value]) => value.trim(),
    );
    assert.equal(crons.length, 1, 'exactly one schedule entry');
    const fields = crons[0].split(/\s+/);
    assert.equal(fields.length, 5, `schedule must have exactly five fields; got "${crons[0]}"`);
    const [minute, hour, dayOfMonth, month, dayOfWeek] = fields;
    assert.match(
      minute,
      /^\*\/([1-9]|1[0-5])$/,
      `schedule must run at least every 15 minutes; got "${crons[0]}". A sparser `
        + 'cadence is how a multi-hour outage slips between two runs.',
    );
    assert.equal(hour, '*', 'the hour field must not narrow the schedule back down');
    assert.equal(dayOfMonth, '*', 'the day-of-month field must not narrow the schedule back down');
    assert.equal(month, '*', 'the month field must not narrow the schedule back down');
    assert.equal(dayOfWeek, '*', 'the day-of-week field must not narrow the schedule back down');
  });

  // These three literals are the entire gate. GitHub's API returns
  // environment 'Production' (capital P) and creator 'vercel[bot]' — verified
  // against repos/koala73/worldmonitor/deployments on 2026-09-04. A drift to
  // 'production' would skip every run while looking exactly like the healthy
  // case, because most deployment_status events SHOULD skip (Preview, Railway,
  // Mintlify, and the pending/in_progress states of all of them).
  it('gates the per-deploy trigger on the shapes the GitHub API actually sends', () => {
    assert.match(smokeWorkflow, /^\s+deployment_status:\s*$/m, 'per-deploy trigger present');
    assert.match(smokeWorkflow, /deployment_status\.state == 'success'/);
    assert.match(smokeWorkflow, /deployment\.environment == 'Production'/);
    assert.match(smokeWorkflow, /deployment\.creator\.login == 'vercel\[bot\]'/);
    // Without the escape hatch the schedule/push/dispatch runs would ALSO be
    // evaluated against deployment_status fields and skip — disabling the net
    // entirely rather than just the per-deploy half.
    assert.match(smokeWorkflow, /github\.event_name != 'deployment_status' \|\|/);
  });

  it('checks out the deployed sha on a per-deploy run, not the branch tip', () => {
    assert.match(
      smokeWorkflow,
      /ref:\s*\$\{\{\s*github\.event_name == 'deployment_status' && github\.event\.deployment\.sha/,
    );
  });

  it('runs on pushes that change MCP smoke helpers', () => {
    const pushBlock = smokeWorkflow.match(/\n {2}push:\n[\s\S]*?(?=\n {2}[a-z_]+:)/)?.[0];
    assert.ok(pushBlock, 'MCP live smoke workflow must define a push trigger');
    assert.match(pushBlock, /^\s+- 'scripts\/mcp-proxy-live-smoke\.mjs'\s*$/m);
    assert.match(pushBlock, /^\s+- 'scripts\/mcp-smoke-http\.mjs'\s*$/m);
  });

  // A push that also changes web paths starts a Vercel build, and the push run
  // probed production minutes before that build was live. Every PR that changed
  // MCP behaviour and its smoke expectation together went red on main (#7572,
  // #10293, #11012) and green on its own deployment_status run. Smoke-only
  // merges never deploy, so the push trigger must still probe those.
  describe('push runs defer only to a production deploy that exists', () => {
    const smokeJob = YAML.parse(smokeWorkflow).jobs.smoke;
    const gateIndex = smokeJob.steps.findIndex((step: { id?: string }) => step.id === 'deploy');
    const gate = smokeJob.steps[gateIndex];

    // Runs the step's real shell with stub `git`, `gh` and vercel-ignore.sh.
    // `deployment` is what GitHub lists for this SHA: a vercel[bot]
    // Production deployment with that latest status, or none at all.
    function runGate({ vercelBuilds, deployment }: { vercelBuilds: boolean; deployment: 'success' | 'failure' | 'none' | 'hang' }) {
      const dir = mkdtempSync(resolve(tmpdir(), 'mcp-smoke-gate-'));
      try {
        const bin = resolve(dir, 'bin');
        mkdirSync(bin);
        mkdirSync(resolve(dir, 'scripts'));
        writeFileSync(resolve(dir, 'scripts/vercel-ignore.sh'), `exit ${vercelBuilds ? 1 : 0}\n`);
        writeFileSync(resolve(bin, 'git'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
        const ghLog = resolve(dir, 'gh.log');
        // The list call yields a statuses URL; only the status call yields a state.
        const listReply = deployment === 'none' ? '' : 'echo https://api.github.test/statuses/1';
        const statusReply = deployment === 'none' ? '' : `echo ${deployment}`;
        writeFileSync(
          resolve(bin, 'gh'),
          `#!/bin/bash\necho "$*" >> ${JSON.stringify(ghLog)}\n`
            + (deployment === 'hang' ? 'exec sleep 600\n' : '')
            + `case "$2" in\n  repos/*/deployments\\?*) ${listReply || ':'} ;;\n  */statuses/*) ${statusReply || ':'} ;;\n esac\n`,
          { mode: 0o755 },
        );
        const output = resolve(dir, 'output');
        writeFileSync(output, '');
        const result = spawnSync('bash', ['-e', '-c', gate.run], {
          cwd: dir,
          encoding: 'utf8',
          timeout: 60_000,
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            GITHUB_OUTPUT: output,
            BEFORE: 'b'.repeat(40),
            SHA: 'c'.repeat(40),
            REPO: 'koala73/worldmonitor',
            DEPLOY_WAIT_SECONDS: '2',
            DEPLOY_POLL_SECONDS: '1',
            GH_CALL_TIMEOUT_SECONDS: '1',
          },
        });
        assert.equal(result.status, 0, result.stderr);
        return {
          pending: readFileSync(output, 'utf8').match(/^pending=(.*)$/m)?.[1],
          ghCalls: existsSync(ghLog) ? readFileSync(ghLog, 'utf8').trim().split('\n') : [],
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it('gates the probe and report on a push-only deploy step', () => {
      assert.ok(gate, 'a step with id "deploy" decides whether this push deploys');
      assert.equal(gate.if, "github.event_name == 'push'");
      assert.equal(gate.env?.BEFORE, '${{ github.event.before }}');
      assert.equal(gate.env?.SHA, '${{ github.sha }}');
      const probeIndex = smokeJob.steps.findIndex((step: { run?: string }) => step.run?.includes('mcp-live-smoke.mjs'));
      assert.ok(gateIndex < probeIndex, 'the deploy check runs before the probe');
      assert.equal(smokeJob.steps[probeIndex].if, "steps.deploy.outputs.pending != 'true'");
      assert.equal(YAML.parse(smokeWorkflow).permissions?.deployments, 'read');
      assert.ok(
        smokeJob['timeout-minutes'] >= 20 + 12,
        'the job must outlast the deploy wait plus the probe budget',
      );
    });

    it('probes a smoke-only push at once without asking for deployments', () => {
      assert.deepEqual(runGate({ vercelBuilds: false, deployment: 'none' }), { pending: 'false', ghCalls: [] });
    });

    // Skipping is safe only for a vercel[bot] Production deployment of THIS
    // SHA, so the query must keep all three identity checks.
    it('skips the probe once Vercel deploys this SHA to production', () => {
      const { pending, ghCalls } = runGate({ vercelBuilds: true, deployment: 'success' });
      assert.equal(pending, 'true');
      assert.equal(ghCalls.length, 2, 'one deployment lookup, then one status lookup');
      assert.ok(
        ghCalls[0].includes(`api repos/koala73/worldmonitor/deployments?sha=${'c'.repeat(40)}&environment=Production`),
        `deployment lookup must filter by this SHA and Production; got: ${ghCalls[0]}`,
      );
      assert.ok(
        ghCalls[0].includes('select(.creator.login == "vercel[bot]")'),
        `deployment lookup must keep only vercel[bot] deployments; got: ${ghCalls[0]}`,
      );
      assert.match(ghCalls[1], /^api https:\/\/api\.github\.test\/statuses\/1 /);
    });

    it('probes when the production deploy of this SHA fails', () => {
      assert.equal(runGate({ vercelBuilds: true, deployment: 'failure' }).pending, 'false');
    });

    // B changes a web file and its deploy fails; C reverts that file and edits
    // the smoke. The B→C diff predicts a build, but Vercel compares against A,
    // the last successful deploy, and skips. No deployment_status run follows,
    // so the push run must still probe.
    // A gh api call with no limit can stall past the deadline; the step then
    // hits timeout-minutes without setting `pending`, and the probe is lost.
    it('probes when the deployments API hangs', () => {
      const started = Date.now();
      assert.equal(runGate({ vercelBuilds: true, deployment: 'hang' }).pending, 'false');
      assert.ok(Date.now() - started < 30_000, 'each gh call is bounded, so the deadline still applies');
    });

    it('probes when the predicted deploy never appears', () => {
      const { pending, ghCalls } = runGate({ vercelBuilds: true, deployment: 'none' });
      assert.equal(pending, 'false');
      assert.ok(ghCalls.length >= 2, 'it polled for the deployment before giving up');
    });
  });

  it('writes and uploads a diagnostic report for both passing and failing runs', () => {
    const smokeJob = YAML.parse(smokeWorkflow).jobs.smoke;
    const probe = smokeJob.steps.find((step: { run?: string }) => step.run?.includes('mcp-live-smoke.mjs'));
    assert.match(probe?.run ?? '', /--report\s+"\$RUNNER_TEMP\/mcp-live-smoke-report\.json"/);

    const upload = smokeJob.steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/upload-artifact@'));
    assert.equal(upload?.if, "${{ always() && steps.deploy.outputs.pending != 'true' }}");
    assert.equal(upload?.uses, 'actions/upload-artifact@b7c566a772e6b6bfb58ed0dc250532a479d7789f');
    assert.equal(upload?.with?.path, '${{ runner.temp }}/mcp-live-smoke-report.json');
    assert.equal(upload?.with?.['if-no-files-found'], 'error');
    assert.equal(upload?.with?.['retention-days'], 14);
    assert.match(upload?.with?.name ?? '', /github\.run_id.*github\.run_attempt/);
  });

  // Workflow-level concurrency lets a pending or in-progress Production event
  // evict a QUEUED successful-production smoke before the job gate skips it.
  // An evicted run reads as neither pass nor fail, which is the worst outcome
  // for a detection net.
  it('applies concurrency only after the deployment-status gate', () => {
    const smokeJob = workflowJobBlock(smokeWorkflow, 'smoke');
    assert.doesNotMatch(
      smokeWorkflow,
      /^concurrency:\s*$/m,
      'workflow-level concurrency applies before the job gate, so a skipped deployment event can evict a queued probe',
    );
    assert.match(smokeJob, /^\s{4}concurrency:\s*$/m);
    assert.match(smokeJob, /group:\s*mcp-live-smoke-\$\{\{[^}]*deployment\.environment/);
    assert.match(smokeJob, /cancel-in-progress:\s*false/);
  });
});

describe('live cache sweep deployment timing', () => {
  it('runs after successful production deploys and retains scheduled and manual checks', () => {
    const workflow = YAML.parse(read(resolve(workflowsDir, 'live-api-cache-auth.yml')));
    assert.ok(Object.hasOwn(workflow.on, 'deployment_status'));
    assert.equal(workflow.on.push, undefined, 'a merge is not a completed production deployment');
    assert.deepEqual(workflow.on.schedule, [{ cron: '47 */6 * * *' }]);
    assert.ok(Object.hasOwn(workflow.on, 'workflow_dispatch'));

    const job = workflow.jobs.sweep;
    for (const [event, state, environment, creator, expected] of [
      ['deployment_status', 'success', 'Production', 'vercel[bot]', true],
      ['deployment_status', 'pending', 'Production', 'vercel[bot]', false],
      ['deployment_status', 'failure', 'Production', 'vercel[bot]', false],
      ['deployment_status', 'success', 'Preview', 'vercel[bot]', false],
      ['deployment_status', 'success', 'Production', 'railway[bot]', false],
      ['schedule', '', '', '', true],
      ['workflow_dispatch', '', '', '', true],
    ]) {
      const github = { event_name: event, repository: 'koala73/worldmonitor', event: event === 'deployment_status' ? {
        deployment_status: { state },
        deployment: { environment, creator: { login: creator } },
      } : {} };
      assert.equal(runInNewContext(job.if, { github }, { timeout: 1000 }), expected, `${event}/${state}/${environment}/${creator}`);
    }
    assert.equal(workflow.concurrency, undefined);
    assert.equal(job.concurrency['cancel-in-progress'], false);
    // Keyed on the deployment environment, as in mcp-live-smoke: one shared group
    // would let schedule, dispatch and Production runs evict each other while pending.
    assert.match(job.concurrency.group, /deployment\.environment/);
    assert.match(job.steps[0].with.ref, /github\.event\.deployment\.sha/);
    assert.match(job.steps[0].with.ref, /\|\| github\.sha/, 'schedule and dispatch runs must fall back to github.sha');
    const probe = job.steps.find((step: { env?: Record<string, string> }) => step.env?.LIVE_API_CACHE_TESTS === '1');
    assert.ok(probe);
    // The marker list and the pass count are both load-bearing (see the run step's
    // comment): a name dropped from the loop silently stops enforcing that probe
    // group, and the count must track the suite's markers plus its self-check.
    const probeLoop = probe.run.match(/for probe in ([a-z -]+); do/);
    assert.ok(probeLoop, 'the run step must enumerate the mandatory probe markers');
    const enforced = probeLoop[1].split(' ');
    assert.deepEqual(enforced, [
      'bootstrap-auth', 'warm-cache', 'generated-rpc', 'premium-rpc', 'premium-rpc-cookie',
      'mcp-protocol', 'oauth-metadata', 'corpus-edge-cache', 'document-edge-cache',
      'entry-document-edge-cache', 'agent-api-errors',
    ]);
    const suite = read(resolve(root, 'tests/live-api-cache-auth-regression.test.mjs'));
    const emitted = [...suite.matchAll(/markProbeCompleted\('([a-z-]+)'\)/g)].map((m) => m[1]);
    assert.deepEqual([...enforced].sort(), [...emitted].sort(), 'the workflow must enforce exactly the markers the suite emits');
    const required = probe.run.match(/"\$pass_count" -lt (\d+)/);
    assert.ok(required, 'the run step must require a minimum pass count');
    assert.equal(Number(required[1]), emitted.length + 1, 'required passes = mandatory probe groups + the suite self-check');
  });
});

// #7593: a `deployment_status` trigger is privileged — repo secrets and a
// write-capable GITHUB_TOKEN are in scope — and these workflows check out
// `github.event.deployment.sha`, so a dependency install there would resolve
// THAT commit's lockfile and could write its package cache into the shared
// Actions cache scope that main-branch runs restore from. PR #7591 shipped
// exactly that shape (`cache: 'npm'` + `npm ci --ignore-scripts`) and the
// #7605 emergency revert removed it; this guard keeps it from coming back.
// Deliberately file-level and fail-closed: if a deployment_status workflow
// ever genuinely needs npm, extend this guard consciously with the
// event-scoping argument rather than special-casing around it.
describe('deployment_status triggers — npm cache scope hygiene (#7593)', () => {
  // Comment lines are not executable: the workflows themselves explain the
  // absence ("no npm ci", #7593) and must not self-trip the guard. Round-trip
  // through the YAML parser, which drops comments AND normalizes flow-map
  // inputs (with: {cache: 'npm'}) into the same block form the ban patterns
  // match, so neither spelling can hide behind syntax. If a future workflow
  // carries YAML this parser rejects, fall back to the plain comment-line
  // filter: weaker (comments survive), but the ban patterns themselves stay
  // fail-closed on whatever text remains.
  const executableText = (source: string): string =>
  {
    try {
      const doc = YAML.parse(source);
      return doc == null ? '' : YAML.stringify(doc);
    } catch {
      return source
        .split('\n')
        .filter((line) => !/^\s*#/.test(line))
        .join('\n');
    }
  }

  // Block-style (`on:\n  deployment_status:`) and flow-style (`on: [ … ]`)
  // triggers; the block is the `on:` value up to the next column-0 key. Both
  // forms tolerate a trailing YAML comment (`on: # ...`,
  // `deployment_status: # ...`) — the guard is fail-closed, so a comment must
  // never silently exclude a workflow from the sweep.
  const triggersOnDeploymentStatus = (source: string): boolean => {
    const flow = source.match(/^on:[ \t]*(?:#[^\n]*)?\s*\[([^\]]*)\]/m);
    if (flow) return /['"]?deployment_status['"]?/.test(flow[1]);
    const onIndex = source.search(/^on:(?:[ \t]*#[^\n]*)?\s*$/m);
    if (onIndex === -1) return false;
    const block = source.slice(onIndex).split(/\n(?=\S)/)[0];
    return /^ {2}deployment_status:(?:[ \t]*#[^\n]*)?\s*$/m.test(block);
  };

  // The two ban patterns and the single detection path both tests below read.
  // The sweep asserts real workflows stay clean; the self-test asserts the
  // patterns can still fire, so a corrupted pattern reddens this suite
  // instead of silently covering nothing.
  // After the YAML round-trip a truthy cache input always appears as a
  // block-mapping key, so the line-start anchor no longer depends on the
  // author's block vs flow-map spelling. Only falsy scalars (false, null, ~)
  // are exempt.
  const CACHE_BAN_PATTERN = /^[ \t]*cache:[ \t]*(?!false\b)(?!null\b)(?!~)[^\s#]/m;
  // `npm i` resolves the deployed SHA's lockfile exactly like `npm install`,
  // so the alias spelling is banned too, under any shell whitespace
  // (double space or a tab before the verb is the same command). The word
  // boundaries keep npm info, npm init and pnpm i out of the ban.
  const NPM_INSTALL_BAN_PATTERN = /\bnpm[ \t]+(?:ci|install|i)\b/;

  const deploymentCacheProblems = (executable: string): string[] => {
    const problems: string[] = [];
    if (CACHE_BAN_PATTERN.test(executable)) {
      problems.push(
        'a step carries a truthy `cache:` input, so a privileged deployment_status run could save a package cache resolved from github.event.deployment.sha',
      );
    }
    if (NPM_INSTALL_BAN_PATTERN.test(executable)) {
      problems.push("the job runs npm ci/install, resolving the deployed SHA's lockfile instead of main's");
    }
    return problems;
  };

  it('keeps every deployment_status-triggered workflow free of package-cache writes and lockfile installs (#7593)', () => {
    const scanned: string[] = [];
    const offenders: string[] = [];

    for (const file of readdirSync(workflowsDir)
      .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
      .sort()) {
      const source = read(resolve(workflowsDir, file));
      if (!triggersOnDeploymentStatus(source)) continue;
      scanned.push(file);

      const problems = deploymentCacheProblems(executableText(source));
      if (problems.length > 0) offenders.push(`${file}\n    - ${problems.join('\n    - ')}`);
    }

    // Not vacuous: mcp-live-smoke.yml's deployment_status trigger is pinned
    // by the describe above, so if the sweep stops seeing that file the
    // trigger parser has broken and this guard is green while covering
    // nothing.
    assert.ok(
      scanned.includes('mcp-live-smoke.yml'),
      'the sweep matched no workflows — mcp-live-smoke.yml still triggers on deployment_status, so the trigger parser here is broken and this guard covers nothing',
    );
    assert.deepEqual(
      offenders,
      [],
      '#7593: a deployment_status trigger is privileged (repo secrets, write-capable GITHUB_TOKEN) and these workflows check out github.event.deployment.sha, so resolving dependencies there could write a package cache built from a non-main lockfile into the shared scope main-branch runs restore from. PR #7591 shipped that shape and #7605 reverted it; if one of these workflows genuinely needs npm, extend this guard deliberately:\n' +
        offenders.join('\n'),
    );
  });

  // The sweep only asserts the absence of offenders, so a ban pattern that
  // stopped matching (lost indentation anchor, dropped alternation branch)
  // would keep this suite green while the guard detects nothing. This
  // self-test feeds inline sources through the same deploymentCacheProblems
  // path the sweep uses and pins the firing half of the guard.
  it('keeps the ban patterns load-bearing: offenders fire and safe look-alikes stay silent (#7593)', () => {
    const cacheProblem =
      'a step carries a truthy `cache:` input, so a privileged deployment_status run could save a package cache resolved from github.event.deployment.sha';
    const npmProblem = "the job runs npm ci/install, resolving the deployed SHA's lockfile instead of main's";

    const offender = [
      'name: offender',
      'on:',
      '  deployment_status:',
      'jobs:',
      '  smoke:',
      '    steps:',
      '      - uses: actions/setup-node@v4',
      '        with:',
      "          cache: 'npm'",
      '      - run: npm ci --ignore-scripts --omit=optional',
    ].join('\n');
    assert.deepEqual(deploymentCacheProblems(executableText(offender)), [cacheProblem, npmProblem]);

    // Flow-map syntax must trip the same bans: the parser normalizes the
    // mapping, so the block-style fixture reshaped into a flow map detects
    // identically (review finding: line-anchored pattern missed
    // with: {node-version: '24', cache: 'npm'}).
    const flowMapOffender = [
      "name: flow-map-offender",
      'on:',
      '  deployment_status:',
      'jobs:',
      '  smoke:',
      '    steps:',
      "      - uses: actions/setup-node@v4",
      "        with: { node-version: '24', cache: 'npm' }",
      "      - run: npm ci --ignore-scripts --omit=optional",
    ].join('\n');
    assert.deepEqual(deploymentCacheProblems(executableText(flowMapOffender)), [cacheProblem, npmProblem]);

    const aliasOffender = offender.replace(
      'npm ci --ignore-scripts --omit=optional',
      'npm i --omit=optional',
    );
    assert.ok(
      deploymentCacheProblems(executableText(aliasOffender)).includes(npmProblem),
      'npm i must be flagged the same as npm install',
    );

    // Shell whitespace between npm and the verb is legal and equally
    // dangerous: double space and tab must fire like the single-space form
    // (review finding: literal single space escaped detection).
    for (const spaced of ['npm  ci --ignore-scripts', 'npm\tinstall --no-audit', 'npm\ti']) {
      assert.ok(
        deploymentCacheProblems(executableText(offender.replace('npm ci --ignore-scripts --omit=optional', spaced)))
          .includes(npmProblem),
        'irregular shell whitespace before the npm verb must not escape the ban: ' + spaced,
      );
    }

    for (const safe of [
      '        with:\n          cache: false',
      "      # cache: 'npm'",
      '        with:\n          cache-dependency-path: package-lock.json',
      '      - run: npm run build',
      "      - run: pnpm i --frozen-lockfile",
      "      - run: npm info webpack",
    ]) {
      assert.deepEqual(deploymentCacheProblems(executableText(safe)), [], `must not flag safe input:\n${safe}`);
    }

    // Both trigger spellings must stay recognized through a trailing YAML
    // comment, and a flow list without deployment_status must not be swept.
    assert.equal(
      triggersOnDeploymentStatus('on: # deploy hook\n  deployment_status: # success only'),
      true,
      'a trailing comment on either trigger line must not hide a deployment_status trigger',
    );
    assert.equal(triggersOnDeploymentStatus('on: [push, deployment_status]'), true);
    assert.equal(triggersOnDeploymentStatus('on: [push, workflow_dispatch]'), false);
  });
});

describe('CI workflow coverage', () => {
  it('stages the regenerated sitemap and software dates in the weekly pulse PR', () => {
    const pulseWorkflow = read(resolve(workflowsDir, 'crawlable-pulse-refresh.yml'));
    const openPrStep = workflowStepBlock(pulseWorkflow, 'Open the weekly pulse PR');
    // Every tracked file the rebuild rewrote (sitemap, llms-full, llms.txt,
    // teasers and both shared software dates), not a hand-kept list (#11629).
    assert.match(
      openPrStep,
      /git add "\$snapshot_path"\n\s+git add --update\n\s+git commit -m "chore\(corpus\): refresh/,
      'weekly pulse PRs must carry every tracked file the rebuild rewrote',
    );
    assert.match(
      openPrStep,
      /git commit -m "chore\(corpus\): refresh[^\n]+\n[\s\S]*npm run build:sitemap\n\s+git add --update\n[\s\S]*git commit -m "chore\(corpus\): align[^\n]+\n[\s\S]*node --import tsx scripts\/build-sitemap\.mjs --check\n[\s\S]*git status --porcelain[\s\S]*git push/,
      'publish the sitemap only after regenerating its dates from committed material sources',
    );
  });

  it('keeps a capture whose verification failed as a draft PR instead of a lost run (#8417)', () => {
    const pulseWorkflow = read(resolve(workflowsDir, 'crawlable-pulse-refresh.yml'));
    const buildStep = workflowStepBlock(pulseWorkflow, 'Rebuild published artifacts');
    assert.match(buildStep, /^\s+id: build$/m);
    assert.match(buildStep, /npm run build:crawlable-corpus/, 'the coverage floor that rejects a capture lives in the build step');
    const verifyStep = workflowStepBlock(pulseWorkflow, 'Verify published artifacts');
    assert.match(verifyStep, /^\s+id: verify$/m);
    assert.match(verifyStep, /node scripts\/run-data-tests\.mjs/);
    assert.doesNotMatch(
      verifyStep,
      /continue-on-error/,
      'a failed verification must still fail the job so the freshness monitor reports it',
    );
    for (const stepName of ['Prune superseded pulse snapshots', 'Open the weekly pulse PR']) {
      assert.match(
        workflowStepBlock(pulseWorkflow, stepName),
        /^\s+if: \$\{\{ !cancelled\(\) && steps\.build\.outcome == 'success' \}\}$/m,
        `${stepName} requires a successful build and must not run after cancellation`,
      );
    }
    const openPrStep = workflowStepBlock(pulseWorkflow, 'Open the weekly pulse PR');
    const pruneStep = workflowStepBlock(pulseWorkflow, 'Prune superseded pulse snapshots');
    assert.ok(pulseWorkflow.indexOf(pruneStep) > pulseWorkflow.indexOf(buildStep));
    assert.ok(
      pulseWorkflow.indexOf(verifyStep) > pulseWorkflow.indexOf(pruneStep),
      'verify the pruned snapshot set that the PR will publish',
    );
    assert.ok(pulseWorkflow.indexOf(openPrStep) > pulseWorkflow.indexOf(verifyStep));
    const pulseConsumers = verifyStep.match(/PULSE_CONSUMERS:\s*'([^']+)'/)?.[1];
    assert.ok(pulseConsumers, 'Verify published artifacts must declare PULSE_CONSUMERS');
    for (const suite of ['tests/brief-relevance.test.mjs', 'tests/ci-workflow-coverage.test.mts']) {
      assert.match(read(resolve(root, suite)), new RegExp(pulseConsumers), `PULSE_CONSUMERS must select ${suite}`);
    }
    assert.match(openPrStep, /VERIFY_OUTCOME: \$\{\{ steps\.verify\.outcome \}\}/);
    assert.match(openPrStep, /if \[ "\$VERIFY_OUTCOME" != "success" \]; then\n\s+draft=\(--draft\)/);
    assert.match(openPrStep, /gh pr create[\s\S]*"\$\{draft\[@\]\}"/);
    for (const stepName of ['Reconcile the weekly review branch', 'Open the weekly pulse PR']) {
      assert.match(
        workflowStepBlock(pulseWorkflow, stepName),
        /GH_TOKEN: \$\{\{ secrets\.REVIEW_PR_TOKEN \}\}/,
        `${stepName} must open the PR with REVIEW_PR_TOKEN, so the PR gets CI`,
      );
    }
    assert.match(
      openPrStep,
      /if \[ "\$VERIFY_OUTCOME" = "success" \]; then\n\s+gh pr merge --auto --squash "\$pr_url"/,
      'auto-merge only a verified capture, never the draft',
    );
  });

  it('runs the proto breaking check against the full main history (#6114)', () => {
    const breakingJob = workflowJobBlock(protoCheckWorkflow, 'proto-breaking');
    assert.match(breakingJob, /^\s+needs: changes\s*$/m);
    assert.match(
      breakingJob,
      /^\s+if: needs\.changes\.outputs\.breaking == 'true'\s*$/m,
      'proto-breaking must run for schema changes from both internal and fork pull requests',
    );
    const [checkoutStep] = workflowStepBlocksByUses(breakingJob, 'actions/checkout');
    assert.match(
      checkoutStep,
      /\n\s+with:\n\s+fetch-depth: 0\n/,
      'proto-breaking must fetch full history so the main baseline is available',
    );
    const breakingStep = workflowStepBlock(protoCheckWorkflow, 'Check for breaking proto changes');
    assert.match(
      breakingStep,
      /^\s+run: make breaking\s*$/m,
      'proto-check.yml must run the canonical buf breaking target against the fetched origin/main proto baseline',
    );
    assert.doesNotMatch(breakingStep, /^\s+continue-on-error:/m);

    // Pin the shared Makefile baseline. `run: make breaking` alone stays green if the
    // recipe regresses to proto/.git#branch=main (no repo) or loses origin/main.
    const makefile = read(resolve(root, 'Makefile'));
    assert.match(
      makefile,
      /^breaking:[^\n]*\n\tcd \$\(PROTO_DIR\) && buf breaking --against '\.\.\/\.git#branch=origin\/main,subdir=proto'\s*$/m,
      "make breaking must use '../.git#branch=origin/main,subdir=proto' from PROTO_DIR",
    );

    // Pin the documented FILE/PACKAGE/WIRE_JSON policy (binary WIRE intentionally off).
    const bufYaml = read(resolve(root, 'proto/buf.yaml'));
    const breakingUse = bufYaml.match(/\nbreaking:\n(?:[^\n]*\n)*?[ \t]+use:\n((?:[ \t]+-[^\n]*\n)+)/);
    assert.ok(breakingUse, 'proto/buf.yaml must declare breaking.use');
    const rules = [...breakingUse[1].matchAll(/^[ \t]+-[ \t]+(\S+)\s*$/gm)].map((m) => m[1]).sort();
    assert.deepEqual(
      rules,
      ['FILE', 'PACKAGE', 'WIRE_JSON'].sort(),
      'breaking.use must be exactly FILE, PACKAGE, WIRE_JSON (binary WIRE intentionally omitted)',
    );

    assert.ok(
      deployGateWorkflowRunNames().includes('Proto Generation Check'),
      'Deploy Gate must re-evaluate when proto checks finish',
    );
    assert.ok(
      deployGateRequiredChecks().includes('proto-freshness'),
      'the required gate must include the proto freshness aggregate',
    );
  });

  it('runs the public documentation boundary on docs-only pull requests', () => {
    const step = (YAML.parse(lintCodeWorkflow) as { jobs: Record<string, { steps: { run?: string; if?: string }[] }> })
      .jobs['docs-lint'].steps.find((candidate) => candidate.run === 'npm run lint:public-docs');
    assert.ok(step, 'docs-lint must run the public documentation boundary');
    assert.equal(step.if, '${{ !cancelled() }}', 'the boundary runs on every PR, docs-only included');
  });

  it('keeps required PR smoke scripts defined and wired into workflows', () => {
    for (const script of REQUIRED_PR_SCRIPTS) {
      assert.equal(typeof packageScripts[script], 'string', `package.json must define ${script}`);
      assert.match(
        workflowText,
        new RegExp(`npm\\s+run\\s+${escapeRegExp(script)}(?:\\s|$)`),
        `A workflow must run npm run ${script}`,
      );
    }
  });

  it('keeps every smoke spec on the combined command and exactly one shard', () => {
    const ciSmoke = packageScripts['test:e2e:ci-smoke'] ?? '';
    // Tokenize as the shell would, and stop at the first comment token: npm
    // scripts run under `sh -c`, where a word-initial `#` comments out the
    // rest of the line. A substring check would stay green with the spec
    // paths sitting in the commented-out tail while playwright never runs
    // them — the argv-token check is what gives this guard teeth.
    const argvTokens = shellArgvTokens(ciSmoke);
    for (const spec of REQUIRED_CI_SMOKE_SPECS) {
      assert.ok(
        argvTokens.includes(spec),
        `test:e2e:ci-smoke must pass ${spec} as a live argv token — a spec dropped ` +
          '(or commented out) from this command has no other CI invocation',
      );
      assert.ok(
        existsSync(resolve(root, spec)),
        `${spec} must exist on disk — a missing file would only fail once Playwright starts`,
      );
    }
    assert.ok(
      argvTokens.includes('VITE_VARIANT=full'),
      'test:e2e:ci-smoke must pin VITE_VARIANT=full — variant-live-smoke asserts the full-variant panel set',
    );

    const smokeSpecs = argvTokens.filter((token) => token.startsWith('e2e/') && token.endsWith('.spec.ts'));
    assert.equal(new Set(smokeSpecs).size, smokeSpecs.length, 'test:e2e:ci-smoke must not repeat a spec');
    assert.deepEqual(
      [...smokeSpecs].sort(),
      [...REQUIRED_CI_SMOKE_SPECS].sort(),
      'test:e2e:ci-smoke must contain exactly the pinned smoke-spec inventory',
    );
    // One script per CI shard, read from the matrix so adding a shard without
    // its spec list (or the reverse) fails here.
    const smokeShards: number[] = YAML.parse(testWorkflow).jobs['variant-smoke-shards'].strategy.matrix.shard;
    assert.deepEqual(smokeShards, smokeShards.map((_, i) => i + 1), 'smoke shard indices must be 1..N');
    const shardScripts = Object.keys(packageScripts).filter((name) => /^test:e2e:ci-smoke:\d+$/.test(name));
    assert.deepEqual(
      shardScripts.sort(),
      smokeShards.map((n) => `test:e2e:ci-smoke:${n}`).sort(),
      'package.json must define exactly one test:e2e:ci-smoke:<n> script per CI smoke shard',
    );
    const shardSpecs = smokeShards.map((n) => `test:e2e:ci-smoke:${n}`).map((script) => {
      const command = packageScripts[script] ?? '';
      const tokens = shellArgvTokens(command);
      assert.deepEqual(
        tokens.slice(0, 4),
        ['cross-env', 'VITE_VARIANT=full', 'playwright', 'test'],
        `${script} must invoke the full-variant Playwright command before its smoke specs`,
      );
      const specs = tokens.filter((token) => token.startsWith('e2e/') && token.endsWith('.spec.ts'));
      assert.ok(specs.length > 0, `${script} must pass smoke specs as live argv tokens`);
      assert.equal(new Set(specs).size, specs.length, `${script} must not repeat a spec`);
      return specs;
    });
    const allShardSpecs = shardSpecs.flat();
    assert.equal(new Set(allShardSpecs).size, allShardSpecs.length, 'ci-smoke shards must be disjoint');
    assert.ok(shardSpecs.every((specs) => specs.length > 0), 'no ci-smoke shard may be empty');
    assert.deepEqual(
      [...allShardSpecs].sort(),
      [...REQUIRED_CI_SMOKE_SPECS].sort(),
      'the ci-smoke shard union must equal the pinned smoke-spec inventory',
    );
  });

  it('keeps the main Test workflow jobs for defensibility smoke gates', () => {
    for (const job of REQUIRED_TEST_JOBS) {
      assert.match(testWorkflow, new RegExp(`\\n  ${escapeRegExp(job)}:\\n`), `test.yml must define ${job}`);
    }
  });

  it('keeps required smoke jobs capped with explicit timeouts', () => {
    for (const job of TIMEOUT_CAPPED_TEST_JOBS) {
      assert.match(testJobBlock(job), /\n {4}timeout-minutes: \d+\n/, `${job} must set timeout-minutes`);
    }
  });

  it('does not let a hung playwright install-deps eat a browser job budget', () => {
    const browserJobs = workflowJobNames(testWorkflow, 'test.yml')
      .filter((jobName) => /npm run test:e2e:/.test(testJobBlock(jobName)));
    assert.deepEqual(browserJobs, ['variant-smoke-shards', 'variant-smoke-pro-webmcp']);
    for (const jobName of browserJobs) {
      const job = testJobBlock(jobName);
      assert.match(job, /\n {4}timeout-minutes: 20\n/);
      assert.match(
        job,
        /id: playwright-install-deps[\s\S]*timeout-minutes: 8[\s\S]*continue-on-error: true[\s\S]*npx playwright install-deps chromium/,
      );
      // install-deps runs only when ldd finds a library a Playwright browser
      // cannot resolve. An unconditional install would download ~32 MB of
      // fonts and Mesa upgrades on every run.
      const installDeps = YAML.parse(testWorkflow).jobs[jobName].steps
        .flatMap((step: { parallel?: unknown[] }) => step.parallel ?? [step])
        .find((step: { id?: string }) => step.id === 'playwright-install-deps');
      assert.match(installDeps.run, /ldd "\$browser" \| grep 'not found'[\s\S]*exit 0[\s\S]*npx playwright install-deps chromium/);
      assert.match(installDeps.run, /missing="no Playwright browser binary found"/, 'a missing browser binary must fall through to install-deps');
      assert.match(
        job,
        /steps\.playwright-install-deps\.outcome == 'failure'[\s\S]*pkill -9 apt-get[\s\S]*npx playwright install --with-deps chromium/,
      );
    }
  });

  // The Redis-backed suites self-skip without the binaries, so the install must
  // fail loudly, and it must not wait on the Ubuntu mirror: a slow mirror put
  // 24-58s on the slowest unit shard in 9 of 12 runs (run 39922207309: 29s for
  // 1.5 MB at 51 kB/s).
  // A blobless fetch-depth 0 checkout spent 11.8s fetching the checked-out
  // blobs lazily (run 51690160751). These jobs check out at depth 1 and
  // complete the history beside the dependency restore, which reads none.
  it('completes the history of every history-reading Test job before any step reads it', () => {
    const jobs = YAML.parse(testWorkflow).jobs;
    for (const name of ['docs-stats', 'unit-shards', 'unit-built-output']) {
      const top = jobs[name].steps;
      const checkout = top.find((step: { uses?: string }) => step.uses?.startsWith('actions/checkout@'));
      assert.equal(checkout.with?.['fetch-depth'], undefined, `${name}: fetch-full-history must unshallow a depth-1 checkout`);
      const group = top.findIndex((step: { parallel?: { uses?: string }[] }) =>
        step.parallel?.some((s) => s.uses === './.github/actions/fetch-full-history'));
      assert.ok(group > top.indexOf(checkout), `${name}: the history fetch must run in a parallel group after checkout`);
      const siblings = top[group].parallel.map((s: { uses?: string; run?: string }) => s.uses ?? s.run);
      assert.deepEqual(siblings, ['./.github/actions/fetch-full-history', './.github/actions/install-root-deps'],
        `${name}: only the dependency restore, which reads no history, may run beside the fetch`);
      const fetch = top[group].parallel[0];
      assert.equal(fetch.if, undefined, `${name}: the history fetch must not be conditional`);
      assert.equal(fetch['continue-on-error'], undefined, `${name}: a failed history fetch must fail the job`);
      const before = top.slice(0, group);
      assert.deepEqual(before.filter((step: { run?: string }) => step.run), [], `${name}: no run step may precede the history fetch`);
      for (const step of before.filter((s: { uses?: string }) => s.uses?.startsWith('./'))) {
        const scripts = YAML.parse(read(resolve(root, step.uses, 'action.yml'))).runs.steps
          .map((s: { run?: string }) => s.run ?? '').join('\n');
        assert.doesNotMatch(scripts, /\bgit\b/, `${name}: ${step.uses} runs before the history fetch, so it must not call git`);
      }
    }
    const action = YAML.parse(read(resolve(root, '.github/actions/fetch-full-history/action.yml'))).runs.steps;
    assert.equal(action.length, 1);
    assert.equal(action[0].uses, undefined, 'a nested action here would be downloaded twice beside install-root-deps (run 39936254975)');
    assert.match(action[0].run, /--filter=blob:none --unshallow origin \\\n\s+'\+refs\/heads\/\*:refs\/remotes\/origin\/\*' '\+refs\/tags\/\*:refs\/tags\/\*'/);
    assert.match(action[0].run, /--is-shallow-repository\)" != "false" \]; then[\s\S]*exit 1/);
  });

  it('installs Redis in every unit shard from a package cache, and fails without the binaries', () => {
    const unitSteps = YAML.parse(testWorkflow).jobs['unit-shards'].steps
      .flatMap((step: { parallel?: unknown[] }) => step.parallel ?? [step]);
    const redis = unitSteps.find((step: { uses?: string }) => step.uses === './.github/actions/install-redis');
    assert.ok(redis, 'unit shards must install Redis through the cached action');
    assert.equal(redis['continue-on-error'], undefined, 'a failed Redis install must fail the shard');
    assert.equal(unitSteps.some((step: { run?: string }) => /apt-get install[^\n]*redis-server/.test(step.run ?? '')), false,
      'unit shards must not install Redis from the mirror directly');

    const steps = YAML.parse(read(resolve(root, '.github/actions/install-redis/action.yml'))).runs.steps;
    const restore = steps.find((step: { id?: string }) => step.id === 'redis-debs');
    assert.match(restore.uses, /^actions\/cache\/restore@[a-f0-9]{40}$/);
    const download = steps.find((step: { name?: string }) => step.name === 'Download Redis packages on cache miss');
    assert.equal(download.if, "steps.redis-debs.outputs.cache-hit != 'true'");
    assert.match(download.run, /--download-only/);
    // download() runs before ||, so without errexit: a failed dependency
    // download must fail the function, or the stale-index refresh is skipped.
    assert.match(download.run, /redis-server redis-tools \\\n\s*&& \(cd ~\/\.cache\/wm-redis-debs && sudo apt-get download redis-server redis-tools\)/);
    // ...and a failed download refreshes the stale index, then retries once.
    assert.match(download.run, /\ndownload \|\| \{ sudo apt-get update -qq && download; \}\n/);
    const install = steps.find((step: { name?: string }) => step.name === 'Install Redis packages');
    // The fast path unpacks the cached packages and puts exec wrappers on
    // PATH only after both binaries start; dpkg stays as the fallback.
    assert.match(install.run, /for deb in "\$\{debs\[@\]\}"; do dpkg-deb -x "\$deb" "\$root"; done/);
    assert.match(install.run, /exec "%s" "\$@"/, 'the wrappers must exec so a spawned server PID is Redis itself');
    assert.match(install.run, /if "\$bin\/redis-server" --version && "\$bin\/redis-cli" --version; then\n\s+echo "\$bin" >> "\$GITHUB_PATH"\n\s+exit 0\n\s*fi\n/);
    assert.match(install.run, /sudo dpkg -i "\$\{debs\[@\]\}"/);
    assert.doesNotMatch(install.run, /apt-get install[^\n]*\.deb/, 'apt-get must not install the cached .deb paths');
    assert.match(install.run, /\n\s*redis-server --version\n\s*redis-cli --version\s*$/, 'the dpkg fallback must still fail the job without the binaries');
    assert.equal(install['continue-on-error'], undefined);
    const save = steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/cache/save@'));
    assert.equal(save.if, download.if);
  });

  // Runs the step's own script against fake dpkg-deb, sudo, dpkg and apt-get
  // on a PATH holding nothing else but the coreutils it calls (GNU find's
  // -printf, so Linux only: CI's unit shards run there).
  it('falls back to dpkg only when the unpacked Redis cannot start, and fails if dpkg leaves no Redis', { skip: process.platform !== 'linux' }, () => {
    const steps = YAML.parse(read(resolve(root, '.github/actions/install-redis/action.yml'))).runs.steps;
    const script: string = steps.find((step: { name?: string }) => step.name === 'Install Redis packages').run;
    const run = (unpackedStarts: boolean, dpkgInstalls: boolean) => {
      const dir = mkdtempSync(resolve(tmpdir(), 'wm-redis-step-'));
      try {
        const fakes = resolve(dir, 'fakes');
        const tools = resolve(dir, 'tools');
        mkdirSync(resolve(dir, 'home/.cache/wm-redis-debs'), { recursive: true });
        mkdirSync(fakes);
        mkdirSync(tools);
        for (const deb of ['redis-server.deb', 'redis-tools.deb', 'liblzf1.deb']) {
          writeFileSync(resolve(dir, 'home/.cache/wm-redis-debs', deb), '');
        }
        for (const tool of ['find', 'sort', 'paste', 'mkdir', 'chmod', 'cat']) {
          execFileSync('ln', ['-s', execFileSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim(), resolve(tools, tool)]);
        }
        const fake = (name: string, body: string) => {
          writeFileSync(resolve(fakes, name), `#!/bin/sh\necho "${name} $*" >> "$CALLS"\n${body}\n`);
          chmodSync(resolve(fakes, name), 0o755);
        };
        fake('dpkg-deb', [
          'mkdir -p "$3/usr/bin" "$3/usr/lib/x86_64-linux-gnu"',
          ': > "$3/usr/lib/x86_64-linux-gnu/liblzf.so.1"',
          `for t in redis-server redis-cli; do printf '#!/bin/sh\\nexit ${unpackedStarts ? 0 : 1}\\n' > "$3/usr/bin/$t"; chmod +x "$3/usr/bin/$t"; done`,
        ].join('\n'));
        fake('sudo', '"$@"');
        fake('dpkg', dpkgInstalls
          ? `for t in redis-server redis-cli; do printf '#!/bin/sh\\nexit 0\\n' > "${fakes}/$t"; chmod +x "${fakes}/$t"; done`
          : 'exit 1');
        fake('apt-get', 'exit 0');
        const env = {
          HOME: resolve(dir, 'home'),
          RUNNER_TEMP: resolve(dir, 'runner-temp'),
          GITHUB_PATH: resolve(dir, 'github-path'),
          CALLS: resolve(dir, 'calls'),
          PATH: `${fakes}:${tools}`,
        };
        writeFileSync(env.GITHUB_PATH, '');
        writeFileSync(env.CALLS, '');
        const result = spawnSync('/bin/bash', ['-e', '-c', script], { env, encoding: 'utf8' });
        return {
          status: result.status,
          githubPath: readFileSync(env.GITHUB_PATH, 'utf8'),
          calls: readFileSync(env.CALLS, 'utf8').split('\n').filter(Boolean),
          bin: resolve(env.RUNNER_TEMP, 'wm-redis/bin'),
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    const fast = run(true, true);
    assert.equal(fast.status, 0);
    assert.equal(fast.githubPath, `${fast.bin}\n`, 'the wrappers go on PATH when the unpacked binaries start');
    assert.deepEqual(fast.calls.filter((c) => !c.startsWith('dpkg-deb ')), [], 'the fast path must not run dpkg or apt-get');
    assert.equal(fast.calls.length, 3, 'every cached package is unpacked');

    const fallback = run(false, true);
    assert.equal(fallback.status, 0);
    assert.equal(fallback.githubPath, '', 'wrappers that cannot start must stay off PATH');
    assert.ok(fallback.calls.some((c) => /^dpkg -i .*redis-server\.deb/.test(c)), 'the fallback installs the cached packages with dpkg');

    const broken = run(false, false);
    assert.notEqual(broken.status, 0, 'the step must fail when neither path leaves a working Redis');
    assert.equal(broken.githubPath, '');
    assert.ok(broken.calls.includes('apt-get install -y -f --no-install-recommends'), 'a failed dpkg -i asks apt for the missing dependencies');
  });

  it('requires real Redis before the consumer-prices publisher regressions', () => {
    const steps = YAML.parse(testWorkflow).jobs['consumer-prices'].steps;
    const installIndex = steps.findIndex((step: { uses?: string }) => step.uses === './.github/actions/install-redis');
    const testIndex = steps.findIndex((step: { run?: string }) => step.run === 'npm test --prefix consumer-prices-core');
    assert.ok(installIndex >= 0 && installIndex < testIndex, 'consumer-prices must install Redis before its tests');
    assert.equal(steps[installIndex].if, undefined, 'Redis must be installed on every consumer-prices run');
    assert.equal(steps[installIndex]['continue-on-error'], undefined, 'Redis installation failure must fail CI');
    assert.equal(steps[testIndex]['continue-on-error'], undefined, 'publisher regression failure must fail CI');
  });

  it('compiles the production consumer-prices package before running its tests', () => {
    const steps = YAML.parse(testWorkflow).jobs['consumer-prices'].steps;
    const installIndex = steps.findIndex((step: { run?: string }) => step.run === 'npm ci --prefix consumer-prices-core');
    const buildIndex = steps.findIndex((step: { run?: string }) => step.run === 'npm run build --prefix consumer-prices-core');
    const testIndex = steps.findIndex((step: { run?: string }) => step.run === 'npm test --prefix consumer-prices-core');
    assert.ok(installIndex >= 0 && installIndex < buildIndex && buildIndex < testIndex);
    assert.equal(steps[buildIndex].if, undefined, 'compile on every consumer-prices job run');
    assert.equal(steps[buildIndex]['continue-on-error'], undefined, 'compile errors must fail the job');
  });

  it('gives the consumer-prices tests a real Postgres for the chained-index proof', () => {
    const job = YAML.parse(testWorkflow).jobs['consumer-prices'];
    assert.match(job.services?.postgres?.image ?? '', /^mirror\.gcr\.io\/library\/postgres:17-alpine@sha256:[0-9a-f]{64}$/);
    const test = job.steps.find((step: { run?: string }) => step.run === 'npm test --prefix consumer-prices-core');
    assert.match(test.env?.CONSUMER_PRICES_TEST_DATABASE_URL ?? '', /^postgres:\/\/.+@localhost:5432\/consumer_prices_test$/);
  });

  it('installs the locale font subset from a package cache in every browser job', () => {
    const action = YAML.parse(read(resolve(root, '.github/actions/install-browser-fonts/action.yml')));
    const steps = action.runs.steps;
    const download = steps.find((step: { name?: string }) => step.name === 'Download browser font packages on cache miss');
    const packages = download.run.match(/packages=\(([^)]+)\)/)[1].trim().split(/\s+/);
    assert.deepEqual(packages, ['fonts-wqy-zenhei', 'fonts-tlwg-loma-otf', 'fonts-lohit-deva']);
    const keyStep = steps.find((step: { id?: string }) => step.id === 'font-key');
    for (const pkg of packages) {
      assert.ok(keyStep.run.includes(pkg), `the font cache key must change when ${pkg} leaves the list`);
    }
    assert.equal(download.if, "steps.font-debs.outputs.cache-hit != 'true'");
    assert.equal(steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/cache/save@')).if, download.if);
    // `apt-get install <cached .deb paths>` downloads every package again when
    // the mirror carries the same version, so a cache hit still waited on the
    // mirror (3m04s at 41.5 kB/s in run 39839159870). dpkg reads the files.
    const install = steps.find((step: { name?: string }) => step.name === 'Install browser font packages');
    assert.match(install.run, /debs=\(~\/\.cache\/wm-browser-fonts\/\*\.deb\)/);
    assert.match(install.run, /sudo dpkg -i "\$\{debs\[@\]\}"/);
    assert.doesNotMatch(install.run, /apt-get install[^\n]*\.deb/, 'apt-get must not install the cached .deb paths');
    // apt-get -f can repair a missing dependency by removing the font packages
    // and still exit 0, so the fallback must prove they are installed.
    assert.match(install.run, /dpkg-query -W[^\n]*\$\{Status\}/, 'the fallback must check every font package is installed');
    for (const jobName of ['variant-smoke-shards', 'variant-smoke-pro-webmcp']) {
      const fonts = YAML.parse(testWorkflow).jobs[jobName].steps
        .flatMap((step: { parallel?: unknown[] }) => step.parallel ?? [step])
        .find((step: { uses?: string }) => step.uses === './.github/actions/install-browser-fonts');
      assert.ok(fonts, `${jobName} must install the browser fonts`);
      assert.equal(fonts['continue-on-error'], true, `${jobName}: a font install failure must not fail the job`);
    }
  });

  // #6496: playwright.config.ts retained a trace, a video and a screenshot for
  // every failed test and CI collected none of them, so run 31584738075 died
  // with the only evidence that could have named its browser close. The job is
  // required, so it reddens on flakes nobody can then diagnose.
  it('collects what every playwright run in each browser job leaves behind (#6496)', () => {
    const browserJobs = workflowJobNames(testWorkflow, 'test.yml')
      .filter((jobName) => /npm run test:e2e:/.test(testJobBlock(jobName)));
    assert.deepEqual(browserJobs, ['variant-smoke-shards', 'variant-smoke-pro-webmcp']);
    for (const jobName of browserJobs) {
      const job = testJobBlock(jobName);

    // The uploaded path has to be the directory Playwright actually writes.
    // The config leaves outputDir at its default, so that is `test-results`;
    // pinning one later without repointing the uploads would strand them on an
    // empty folder while every run still reported green.
    const configuredOutputDir = playwrightConfig.match(/^\s*outputDir:\s*['"]([^'"]+)['"]/m);
    const outputDir = (configuredOutputDir?.[1] ?? 'test-results').replace(/^\.\//, '').replace(/\/$/, '');

    const steps = jobSteps(job);
    // Include direct run values and commands inside a multiline shell step.
    const smokeCommand = /\n\s*(?:(?:- )?run: )?npm run test:e2e:/g;
    const runs = steps
      .map((step, index) => ({ ...step, index }))
      .filter((step) => [...step.block.matchAll(smokeCommand)].length > 0);
    assert.ok(runs.length > 0, `${jobName} must invoke playwright`);
    assert.equal(
      runs.length,
      [...job.matchAll(smokeCommand)].length,
      'every `npm run test:e2e:*` line in the job must be attributed to exactly one step — if this ' +
        'fails the step splitter has drifted and the per-run checks below cover less than they claim',
    );

    const rejected: string[] = [];
    const qualifies = (block: string): boolean => {
      if (!/\n\s*uses: actions\/upload-artifact@/.test(block)) return false;
      const why: string[] = [];
      // The condition has to survive a failed step AND a green run. With no
      // `if:` the step is skipped the moment a run above it fails — the only
      // time it matters. With `failure()` it skips the green-but-flaky run,
      // which retries make the COMMON shape here: the failed attempt's trace
      // is retained, the job is green, and the evidence would be dropped.
      if (!/\n {8}if: [^\n]*(?:!\s*cancelled\(\)|always\(\))/.test(block)) {
        why.push('is not guarded by an `if:` that runs on both failure and success (`!cancelled()`)');
      }
      if (!stepPaths(block).includes(outputDir)) why.push(`does not upload ${outputDir}/`);
      // A re-run keeps the same run_id and upload-artifact rejects a duplicate
      // name within one run, so a name without run_attempt fails to upload
      // exactly when someone re-runs the job to reproduce the flake.
      if (!/\n {10}name: [^\n]*github\.run_attempt/.test(block)) why.push('has no github.run_attempt in its name');
      if (why.length > 0) {
        rejected.push(`  - "${block.trim().split('\n')[0].replace(/^-\s*/, '')}" ${why.join('; ')}`);
        return false;
      }
      return true;
    };

    // Each playwright run needs its OWN collector, before the next one starts:
    // `playwright test` clears the output dir on startup, so a single upload at
    // the end of the job carries only the last run's leftovers and silently
    // drops the earlier run's traces (observed in run 31587725167).
    const artifactNames: string[] = [];
    for (const [position, run] of runs.entries()) {
      const script = run.block.match(/npm run (test:e2e:[\w:-]+)/)?.[1] ?? 'playwright';
      const nextRun = runs[position + 1]?.index ?? steps.length;
      const collector = steps.slice(run.index + 1, nextRun).find((step) => qualifies(step.block));
      assert.ok(
        collector,
        `${script} has no artifact upload between it and the next playwright run — the next run wipes ` +
          `${outputDir}/ on startup, so its traces would be gone before anything collected them (#6496).` +
          (rejected.length > 0 ? `\nUpload steps that do not qualify:\n${rejected.join('\n')}` : ''),
      );
      artifactNames.push(collector.block.match(/\n {10}name: ([^\n]+)/)?.[1]?.trim() ?? '');
    }

    // Distinct names, or the second upload 409s against the first and the run
    // ends up with one of the two sets of traces.
    assert.equal(
      new Set(artifactNames).size,
      artifactNames.length,
      `each playwright run's artifact needs its own name — upload-artifact rejects a duplicate name ` +
        `within one run, so a collision drops one run's traces entirely. Got: ${artifactNames.join(', ')}`,
    );
    }

    const shardJob = testJobBlock('variant-smoke-shards');
    assert.match(
      shardJob,
      /name: playwright-ci-smoke-\$\{\{ matrix\.shard \}\}-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}/,
      'matrix shards must publish distinct ci-smoke artifact names',
    );
  });

  it('keeps the deploy gate wired to every Test workflow check job', () => {
    const workflowRunNames = deployGateWorkflowRunNames();
    const requiredChecks = deployGateRequiredChecks();

    for (const workflowName of REQUIRED_GATE_WORKFLOWS) {
      assert.ok(
        workflowRunNames.includes(workflowName),
        `deploy-gate.yml must run after ${workflowName} completes`,
      );
    }
    for (const job of workflowJobNames(testWorkflow, 'test.yml')) {
      const coveredBy = GATE_CHECK_EXEMPTIONS[job]?.coveredBy ?? job;
      assert.ok(
        requiredChecks.includes(coveredBy),
        `deploy-gate.yml must require every test.yml job; missing ${coveredBy}`,
      );
    }
    for (const check of REQUIRED_NON_TEST_GATE_CHECKS) {
      assert.ok(requiredChecks.includes(check), `deploy-gate.yml must require ${check}`);
    }
    assert.match(
      deployGateScript,
      /post_gate_status "success" "All required PR gates passed"/,
      'deploy-gate.yml success status must describe the full gate set',
    );
    assert.doesNotMatch(
      deployGateWorkflow,
      /unit \+ typecheck/i,
      'deploy-gate.yml must not regress to the old unit+typecheck-only gate',
    );
  });

  // #5402: `sidecar` runs in CI but is not one of branch protection's four
  // required contexts (biome, typecheck, unit, gate). It blocks merge anyway,
  // because the required `gate` context aggregates it — but only because
  // someone remembered to list it. Nothing forced that, and the same omission
  // is invisible for every other job: a job absent from `required` is simply
  // never inspected, so it reports red on the PR and the gate still goes green.
  // The check below covers every workflow the gate aggregates, not just
  // test.yml, so a new job cannot land in an advisory-only state.
  it('requires every job of every workflow the deploy gate aggregates', () => {
    const requiredChecks = deployGateRequiredChecks();
    const sources = gatedWorkflowSources();
    const advisoryOnly: string[] = [];

    for (const workflowName of REQUIRED_GATE_WORKFLOWS) {
      const source = sources.get(workflowName);
      assert.ok(source, `a workflow named ${workflowName} must exist for the deploy gate to aggregate it`);

      for (const job of workflowJobNames(source, workflowName)) {
        const { name, templated } = effectiveCheckName(source, job);
        const exemption = GATE_CHECK_EXEMPTIONS[job];

        if (exemption && exemption.workflow === workflowName) {
          assert.ok(
            requiredChecks.includes(exemption.coveredBy),
            `${workflowName}/${job} is exempt because ${exemption.coveredBy} blocks on its behalf, so ${exemption.coveredBy} must itself be a required gate check`,
          );
          const parsed = YAML.parse(source) as { jobs?: Record<string, { needs?: string | string[] }> };
          const aggregateNeedsValue = parsed.jobs?.[exemption.coveredBy]?.needs ?? [];
          const aggregateNeeds = Array.isArray(aggregateNeedsValue) ? aggregateNeedsValue : [aggregateNeedsValue];
          assert.ok(
            aggregateNeeds.includes(job),
            `${workflowName}/${job} is exempt because ${exemption.coveredBy} blocks on its behalf, so that aggregate must directly need ${job}`,
          );
          continue;
        }

        assert.ok(
          !templated,
          `${workflowName}/${job} publishes a per-matrix check-run name (${name}) that the gate cannot match, and has no GATE_CHECK_EXEMPTIONS entry naming the aggregate that covers it`,
        );

        if (!requiredChecks.includes(name)) {
          advisoryOnly.push(`${workflowName}/${name}`);
        }
      }
    }

    assert.deepEqual(
      advisoryOnly,
      [],
      `deploy-gate.yml must require every job of every workflow it aggregates. These run in CI but a red result does not block merge (#5402): ${advisoryOnly.join(', ')}`,
    );
  });

  // The mirror-image failure of the check above, and the more disruptive one:
  // a `required` entry that no job publishes never resolves, so the gate holds
  // at "Waiting for required PR gates" on every PR until someone edits the
  // workflow. Renaming or deleting a gated job must fail here, not in the queue.
  it('keeps the deploy gate required list free of checks no gated workflow publishes', () => {
    const sources = gatedWorkflowSources();
    const published = new Set<string>();

    for (const workflowName of REQUIRED_GATE_WORKFLOWS) {
      const source = sources.get(workflowName);
      assert.ok(source, `a workflow named ${workflowName} must exist for the deploy gate to aggregate it`);

      for (const job of workflowJobNames(source, workflowName)) {
        const { name, templated } = effectiveCheckName(source, job);
        if (!templated) {
          published.add(name);
        }
      }
    }

    const phantom = deployGateRequiredChecks().filter((check) => !published.has(check));

    assert.deepEqual(
      phantom,
      [],
      `deploy-gate.yml requires checks no gated workflow publishes, so the gate can never leave "pending": ${phantom.join(', ')}`,
    );
  });

  // #5822: the gate matches check runs by name alone, then keeps only the one
  // that finished last. Two jobs publishing the same name — in different
  // workflows or the same one — collapse to that single run and the others'
  // conclusions are discarded, so a failure in any of them is invisible.
  //
  // For a `changes`-style filter job that is fail-open twice over: its
  // dependents are `if: needs.changes.outputs.code == 'true'`, so when it fails
  // they are *skipped* rather than failed, and the gate deliberately counts
  // `skipped` as passing (docs-only PRs). A masked `changes` failure therefore
  // takes an entire required suite green with it.
  //
  // Scan every workflow, not just the four the gate aggregates: the gate reads
  // all check runs on the SHA regardless of which workflow published them, and
  // it evaluates main pushes too, where a push- or schedule-triggered workflow
  // lands its check runs on the very same commit.
  it('keeps every gate-required check-run name published by exactly one job', () => {
    const publishers = new Map<string, string[]>();

    for (const file of readdirSync(workflowsDir).filter((n) => n.endsWith('.yml') || n.endsWith('.yaml'))) {
      const source = read(resolve(workflowsDir, file));

      for (const job of workflowJobNames(source, file)) {
        const { name, templated } = effectiveCheckName(source, job);
        if (templated) {
          continue;
        }
        publishers.set(name, [...(publishers.get(name) ?? []), `${file}:${job}`]);
      }
    }

    // Every gated job's effective name has to be in `required` (asserted
    // above), so keying off `required` still covers all gated workflows
    // while leaving harmless duplicates alone — two cron-only workflows may
    // both call a job `monitor` without the gate ever reading either.
    //
    // Exactly one, not at-least-one: a zero-publisher name hangs the gate at
    // "pending" forever, and checking both directions means an empty or
    // mis-parsed scan above fails here instead of vacuously passing.
    const misrouted = deployGateRequiredChecks()
      .map((check) => ({ check, sites: publishers.get(check) ?? [] }))
      .filter(({ sites }) => sites.length !== 1)
      .map(({ check, sites }) => `${check} <- ${sites.length > 0 ? sites.join(', ') : 'no job publishes it'}`);

    assert.deepEqual(
      misrouted,
      [],
      `deploy-gate.yml keys on the check-run name only and keeps just the last-completed run, so a required name published by more than one job masks every other publisher's failure, and one published by none never leaves "pending" (#5822). Give each job a distinct name: ${misrouted.join('; ')}`,
    );
  });

  it('batches blocked and stale-contract gate discovery during the scheduled self-healing sweep', () => {
    const deployGateJob = deployGateScript;

    assert.match(
      deployGateWorkflow,
      /^ {6}group: deploy-gate-\$\{\{ matrix\.sha \}\}$/m,
      'all writer jobs use the same SHA-keyed group',
    );
    assert.match(
      deployGateWorkflow,
      /^run-name: Deploy Gate \$\{\{ github\.event\.workflow_run\.head_sha \|\| github\.event\.inputs\.sha \|\| github\.event_name \}\}$/m,
    );
    assert.match(deployGateJob, /graphql --paginate --slurp/);
    assert.match(deployGateJob, /falling back to REST/);
    assert.match(deployGateJob, /commits\/\$eval_sha\/check-runs\?per_page=100/);
    assert.match(deployGateJob, /pullRequests\(first: 100, states: \[OPEN\], after: \$endCursor\)/);
    assert.match(deployGateJob, /pageInfo \{ hasNextPage endCursor \}/);
    assert.match(deployGateJob, /contexts\(first: 100, after: \$endCursor\)/);
    assert.match(deployGateJob, /status \{ context\(name: "gate"\) \{ state description createdAt \} \}/);
    assert.match(deployGateJob, /stale_terminal_shas=/);
    assert.match(deployGateJob, /\$gate\.state == "SUCCESS"/);
    for (const state of ['PENDING', 'FAILURE', 'ERROR']) {
      assert.ok(deployGateJob.includes(`$gate.state == "${state}"`));
    }
    assert.match(deployGateJob, /endswith\(\$gate_stamp\) \| not/);
    assert.match(deployGateJob, /awk '!seen\[\$0\]\+\+'/);
    assert.match(deployGateJob, /context == null/);
    assert.match(
      deployGateJob,
      /actions\/workflows\/deploy-gate\.yml\/runs\?event=workflow_run&status=failure&created=>=\$recent_run_cutoff_iso/,
    );
    assert.match(deployGateJob, /created_at \| fromdateiso8601/);
    assert.match(deployGateJob, /display_title \| test\("\^Deploy Gate \[0-9a-f\]\{40\}\$"\)/);
    assert.doesNotMatch(
      deployGateJob,
      /commits\/\$s\/statuses/,
      'the sweep must not spend one paginated REST request per open PR',
    );
  });

  it('coalesces completion events before any writer starts without evicting recovery runs (#8726)', () => {
    const workflow = YAML.parse(deployGateWorkflow);
    const admission = workflow.concurrency;
    assert.ok(admission, 'completion bursts need workflow-level admission control');
    assert.equal(admission.queue, 'single');
    assert.equal(admission['cancel-in-progress'], false, 'never interrupt an active workflow');
    assert.equal(admission.group, 'deploy-gate-events-${{ github.event_name == \'workflow_run\' && github.event.workflow_run.head_sha || github.run_id }}');

    const group = (event: string, id: number, sha?: string) => admission.group.replace(
      /\$\{\{(.*?)\}\}/g,
      (_: string, expression: string) => String(runInNewContext(expression, {
        github: { event_name: event, run_id: id, event: sha ? { workflow_run: { head_sha: sha } } : {} },
      }, { timeout: 1000 })),
    );
    const sha = 'a'.repeat(40);
    assert.equal(group('workflow_run', 1, sha), group('workflow_run', 2, sha));
    assert.notEqual(group('workflow_run', 1, sha), group('workflow_run', 2, 'b'.repeat(40)));
    assert.notEqual(group('workflow_run', 1, sha), `deploy-gate-${sha}`, 'admission must not acquire its own writer lock');
    for (const event of ['schedule', 'workflow_dispatch']) {
      assert.notEqual(group(event, 1), group(event, 2), `${event} runs must not replace each other`);
      assert.notEqual(group(event, 1), group('workflow_run', 1, sha));
    }
  });

  it('routes completion events through one writer job and retains recovery phases (#8726)', () => {
    const { jobs } = YAML.parse(deployGateWorkflow);
    const direct = jobs['evaluate-direct'];
    assert.ok(direct, 'completion events must not run planner and aggregate jobs');
    assert.equal(direct.needs, undefined);
    assert.deepEqual(direct.strategy.matrix, { sha: ['${{ github.event.workflow_run.head_sha }}'] });
    const evaluate = direct.steps.find((step: { run?: string }) => step.run === 'bash -e .github/scripts/deploy-gate.sh evaluate');
    assert.equal(evaluate.env.SHA, '${{ matrix.sha }}');
    assert.equal(evaluate.env.CHECK_ATTEMPTS, 2, 'retain the stale-read retry');
    assert.equal(
      evaluate.env.TRIGGER_RUN_ID,
      '${{ github.event.workflow_run.id }}',
      'a stale listing of the run that fired this event must not skip the last re-poll',
    );
    // base_drift unshallows on demand, so both evaluators check out one commit
    // and only the script; a full-history checkout on every event cost a
    // median 11s (p90 62s) of runner time for a graph few evaluations read.
    for (const job of [direct, jobs.evaluate]) {
      const checkout = job.steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/checkout@'));
      assert.equal(checkout.with['fetch-depth'], undefined);
      assert.equal(checkout.with.filter, 'blob:none');
      assert.equal(checkout.with['sparse-checkout'], '.github/scripts');
    }
    assert.match(deployGateScript, /--is-shallow-repository\)" = "true" \]; then\n\s+deepen=\(--unshallow\)/);

    for (const event of ['workflow_run', 'schedule', 'workflow_dispatch']) {
      const completion = event === 'workflow_run';
      const needs = {
        discover: { result: completion ? 'skipped' : 'success', outputs: { count: '0' } },
        recover: { result: completion ? 'skipped' : 'success', outputs: { count: '1' } },
      };
      const admitted = Object.entries(jobs).filter(([, job]) => {
        const expression = (job as { if: string }).if.replace(/^\$\{\{\s*|\s*\}\}$/g, '');
        return runInNewContext(expression, { github: { event_name: event, repository: 'koala73/worldmonitor' }, needs, always: () => true });
      }).map(([name]) => name);
      assert.deepEqual(admitted, completion ? ['evaluate-direct'] : ['discover', 'recover', 'evaluate', 'gate'], event);
    }
  });

  it('serializes every deploy-gate writer by SHA behind the sweep phase barriers', () => {
    const workflow = YAML.parse(deployGateWorkflow) as {
      concurrency?: unknown;
      jobs?: Record<string, {
        concurrency?: { group?: string; queue?: string; 'cancel-in-progress'?: boolean };
        needs?: string | string[];
        if?: string;
        strategy?: { 'fail-fast'?: boolean };
        steps?: Array<{ uses?: string; with?: Record<string, unknown>; if?: string; run?: string }>;
      }>;
    };
    const jobs = workflow.jobs ?? {};

    assert.match(
      (workflow.concurrency as { group: string }).group,
      /^deploy-gate-events-/,
      'workflow admission must use a separate namespace from the SHA writer lock',
    );
    assert.deepEqual(jobs.recover?.needs, ['discover', 'invalidate']);
    assert.equal(jobs.evaluate?.needs, 'recover');
    assert.deepEqual(jobs.gate?.needs, ['discover', 'invalidate', 'recover', 'evaluate']);
    assert.match(jobs.recover?.if ?? '', /always\(\).*needs\.discover\.result == 'success'/);
    assert.match(jobs.evaluate?.if ?? '', /always\(\).*needs\.recover\.result == 'success'.*outputs\.count != '0'/);
    assert.match(jobs.invalidate?.if ?? '', /needs\.discover\.result == 'success'.*outputs\.count != '0'/);
    assert.equal(jobs.gate?.if, "${{ (always() && github.event_name != 'workflow_run') && (github.event_name != 'schedule' || github.repository == 'koala73/worldmonitor') }}");

    for (const name of ['invalidate', 'evaluate', 'evaluate-direct']) {
      assert.equal(jobs[name]?.concurrency?.group, 'deploy-gate-${{ matrix.sha }}', `${name} must own the SHA lock`);
      assert.equal(jobs[name]?.concurrency?.queue, 'max', `${name} must not replace older pending writers`);
      assert.equal(jobs[name]?.concurrency?.['cancel-in-progress'], false, `${name} must not interrupt an active writer`);
      assert.equal(jobs[name]?.strategy?.['fail-fast'], false, `${name} must finish unrelated SHA work`);
    }

    for (const name of ['discover', 'invalidate', 'recover', 'evaluate', 'evaluate-direct']) {
      const checkout = jobs[name]?.steps?.find((step) => step.uses?.startsWith('actions/checkout@'));
      assert.equal(checkout?.with?.ref, '${{ github.workflow_sha }}', `${name} must execute trusted workflow code`);
      assert.equal(checkout?.with?.['persist-credentials'], false);
    }
    const upload = jobs.invalidate?.steps?.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
    assert.equal(upload?.if, '${{ always() }}');
    assert.equal(upload?.with?.name, 'deploy-gate-invalidate-${{ github.run_attempt }}-${{ matrix.sha }}');
    assert.equal(upload?.with?.['if-no-files-found'], 'error');
    const download = jobs.recover?.steps?.find((step) => step.uses?.startsWith('actions/download-artifact@'));
    assert.equal(download?.with?.pattern, 'deploy-gate-invalidate-${{ github.run_attempt }}-*');
    assert.notEqual(download?.with?.['merge-multiple'], true, 'per-SHA result files must not overwrite one another');
  });

  it('names exactly the triggering workflows as the ones whose runs skip the stale-read wait', () => {
    // An evaluation skips its 60s re-poll while a gated run for the head is
    // unfinished, because that run's completion event evaluates again. A name
    // missing here only keeps a wait; an extra name could skip the wait on the
    // head's last event, which is #5479.
    const workflow = YAML.parse(deployGateWorkflow);
    assert.deepEqual(workflow.env.GATED_WORKFLOWS.split(','), workflow.on.workflow_run.workflows);
  });

  it('treats sidecar changes as code for PR smoke gating', () => {
    assert.ok(
      testWorkflow.includes('^src-tauri\\/sidecar\\/'),
      'test.yml must not classify src-tauri/sidecar changes as docs-only changes',
    );
  });

  it('shares tracked edge bundle discovery with pre-push', () => {
    const edgeBundleStep = workflowStepBlock(testWorkflow, 'Edge function bundle check');
    assert.match(
      edgeBundleStep,
      /^\s+run: node scripts\/check-edge-function-bundles\.mjs --caller=ci\s*$/m,
    );
    assert.doesNotMatch(edgeBundleStep, /find api\//);
  });

  it('routes Tauri config edits into the job that runs the one-binary gate (#5908)', () => {
    // Executes the real awk from test.yml rather than string-matching it: a
    // regex typo in the carve-out would silently exempt Tauri-config changes
    // from CI while a source-text assertion stayed green — the same drift class
    // #5908 was filed to fix. tests/desktop-one-binary-model.test.mjs runs in
    // `unit`, which is gated on this `code` output.
    const awkBlock = shellAwkAssignmentBlock('CODE');
    const codeFilterSays = (path: string) => evaluateAwkAssignmentBlock(awkBlock, [path]) > 0;

    for (const path of [
      'src-tauri/tauri.conf.json',
      'src-tauri/tauri.tech.conf.json',
      'src-tauri/profiles/commodity.json',
      'api/download.js',
      'src/config/variant.ts',
      'scripts/desktop-package.mjs',
      'package.json',
      '.github/workflows/build-desktop.yml',
    ]) {
      assert.ok(codeFilterSays(path), `${path} must set code=true so the one-binary gate runs`);
    }

    // The carve-out must stay a carve-out: Rust and capability edits are still
    // covered by desktop-config/desktop-rust, not by the full unit suite.
    for (const path of ['src-tauri/Cargo.toml', 'src-tauri/src/main.rs', 'README.md', 'docs/desktop-app.mdx']) {
      assert.ok(!codeFilterSays(path), `${path} must not set code=true`);
    }
  });

  it('routes generated OpenAPI artifacts into the owning unit job (#6558, #6650)', () => {
    // Executes the real awk rather than matching its source. These artifacts
    // live under `docs/`, which the blanket `/^docs\// { next }` rule excludes,
    // so the carve-outs are the only thing keeping an OpenAPI-only PR from
    // setting code=false and skipping the contract tests in `unit`.
    const awkBlock = shellAwkAssignmentBlock('CODE');
    const codeFilterSays = (path: string) => evaluateAwkAssignmentBlock(awkBlock, [path]) > 0;

    assert.ok(
      codeFilterSays('docs/api/worldmonitor.openapi.yaml'),
      'a PR that only regenerates the unified OpenAPI bundle must still run the unit job',
    );
    for (const path of [
      'docs/api/MarketService.openapi.json',
      'docs/api/MarketService.openapi.yaml',
    ]) {
      assert.ok(
        codeFilterSays(path),
        `${path} must set code=true so the OpenAPI filter-parameter contract test runs`,
      );
    }
    // Prose under docs/ stays excluded — the carve-out is for the machine
    // artifact, not for the directory.
    for (const path of ['docs/api-reference.mdx', 'docs/perf/openapi-bundle-capacity-2026-08-13.md']) {
      assert.ok(!codeFilterSays(path), `${path} must not set code=true`);
    }

    const unit = testJobBlock('unit-built-output');
    assert.match(
      unit,
      /^\s+run: node scripts\/openapi-capacity-report\.mjs --out "\$RUNNER_TEMP\/openapi-capacity\.json"\s*$/m,
      'unit job must publish the OpenAPI capacity report',
    );
    // No `--budget`: the step must measure against the real 950,000 guard. The
    // flag exists for local what-if analysis and to exercise the over-budget
    // exit in tests, and passing it here would be the one-line way to make the
    // reported headroom mean nothing.
    assert.ok(
      !/openapi-capacity-report\.mjs[^\n]*--budget/.test(unit),
      'the CI step must not override the scanner budget',
    );
    assert.match(
      unit,
      /name: openapi-capacity-\$\{\{ github\.run_attempt \}\}/,
      'the capacity artifact name must carry run_attempt — upload-artifact v6 rejects a duplicate name within a run, which collides on the re-run started to chase the failure',
    );
    assert.match(
      unit,
      /path: \$\{\{ runner\.temp \}\}\/openapi-capacity\.json/,
      'the capacity artifact must be read from the same path the step wrote',
    );
    // `if: failure()` would publish nothing on a green run and `if: success()`
    // nothing on a red one; the breakdown is worth reading in both cases, and
    // an over-budget run is when it matters most. Narrowing this to either
    // would stop publishing on exactly the runs someone goes looking for it.
    const upload = unit.slice(unit.indexOf('- name: Upload OpenAPI capacity report'));
    assert.match(
      upload.slice(0, upload.indexOf('- name: ', 1)),
      /if: \$\{\{ !cancelled\(\) \}\}/,
      'the capacity artifact must be uploaded whether the step passed or failed',
    );
    // The report must run BEFORE the suite: an over-budget artifact fails
    // test:data anyway, and failing at the front costs 30s instead of 10min.
    assert.ok(
      unit.indexOf('openapi-capacity-report.mjs') < unit.indexOf('npm run test:data'),
      'the capacity report must run before the test suite',
    );
  });

  it('keeps resilience validation bundle inputs in the CI change filter', () => {
    assert.ok(
      // The reuse step may only switch it off on a push whose tree unit already
      // passed (tests/ci-reuse-pr-test-verdict.test.mjs).
      testWorkflow.includes('validation: ${{ steps.reuse.outputs.validation || steps.diff.outputs.validation }}'),
      'test.yml must expose a validation change output',
    );
    for (const input of REQUIRED_RESILIENCE_VALIDATION_INPUTS) {
      assert.ok(testWorkflow.includes(workflowRegexNeedle(input)), `test.yml must cover ${input}`);
    }
  });

  it('runs resilience-validation-smoke only for validation changes that skip unit', () => {
    const job = testJobBlock('resilience-validation-smoke');
    assert.match(
      job,
      /\n {4}if: needs\.changes\.outputs\.validation == 'true' && needs\.changes\.outputs\.code != 'true'\n/,
      'the smoke job is the validation-docs path; unit already runs the same files whenever code changed (#7772)',
    );
    assert.doesNotMatch(
      job,
      /outputs\.code == 'true'/,
      'a second npm ci on every code PR re-runs tests already inside test:data',
    );
  });

  it('lints markdown once, in a gate-required job that skips when no markdown changed (#7772)', () => {
    const docsLint = (YAML.parse(lintCodeWorkflow) as {
      jobs: Record<string, { 'timeout-minutes'?: number; steps: { name?: string; run?: string; if?: string; 'timeout-minutes'?: number; 'continue-on-error'?: boolean }[] }>;
    }).jobs['docs-lint'];
    assert.ok(
      Number(docsLint['timeout-minutes']) > 0,
      'a stalled dependency install or docs export must not hold the required docs-lint check for the 360-minute default; the step timeout covers lint:md only',
    );
    const markdownStep = docsLint.steps.find((step) => step.run === 'npm run lint:md');
    assert.ok(markdownStep, 'docs-lint must own markdown lint');
    assert.equal(
      markdownStep.if,
      "${{ !cancelled() && steps.diff.outputs.markdown == 'true' }}",
      'markdown lint must skip on PRs that touch no markdown, and still run after an earlier docs check fails',
    );
    assert.equal(
      docsLint.steps.some((step) => step['continue-on-error']),
      false,
      'a continue-on-error on a lint step would turn the required check green while lint is red',
    );
    assert.ok(Number(markdownStep['timeout-minutes']) > 0, 'a hung lint must not hold the deploy gate for the 360-minute default');
    assert.doesNotMatch(
      workflowJobBlock(lintCodeWorkflow, 'biome'),
      /lint:md/,
      'biome used to lint markdown too, so a code+markdown PR linted it twice',
    );
    assert.equal(
      (workflowText.match(/npm run lint:md(?=\s|$)/g) ?? []).length,
      1,
      'exactly one workflow step owns markdown lint',
    );
    assert.ok(
      !existsSync(resolve(workflowsDir, 'lint.yml')),
      'lint.yml was the second owner; a path-filtered workflow publishes no check run on code PRs, so it can never be gate-required',
    );
    assert.ok(
      deployGateRequiredChecks().includes('docs-lint'),
      'markdown lint left biome (a branch-protection context), so it must block through the gate instead',
    );

    assert.match(lintCodeClassifier, /echo "markdown=true" >> "\$GITHUB_OUTPUT"/, 'pushes to main keep markdown coverage');

    // The filter must fire for every lint:md input (the markdown, its config,
    // and package.json, which holds the command and pins markdownlint-cli2:
    // LINT_MD_INPUTS from .husky/pre-push plus the lockfile) and stay quiet
    // for a code-only PR, or the job either never runs or runs on every PR.
    const filter = lintCodeClassifier.match(/^ *MARKDOWN=\$\([^\n]*\)\n *echo "markdown=[^\n]*$/m)?.[0];
    assert.ok(filter, 'the Lint Code classifier must derive markdown= from the PR file list');
    const markdownSays = (files: string[]): string => {
      const fileArgs = files.map((file) => JSON.stringify(file)).join(' ');
      const body = filter.replace(/>> "\$GITHUB_OUTPUT"/, '');
      const script = `FILES=$(printf '%s\\n' ${fileArgs})\n${body}`;
      return execFileSync('bash', ['-euo', 'pipefail', '-c', script], { encoding: 'utf8' }).trim();
    };
    assert.equal(markdownSays(['docs/solutions/example.md']), 'markdown=true');
    assert.equal(markdownSays(['.markdownlint-cli2.jsonc']), 'markdown=true');
    assert.equal(markdownSays(['.markdownlintignore']), 'markdown=true');
    assert.equal(markdownSays(['package.json']), 'markdown=true', 'package.json defines lint:md');
    assert.equal(markdownSays(['package-lock.json']), 'markdown=true', 'the lockfile pins markdownlint-cli2');
    assert.equal(markdownSays(['src/app/App.ts', 'README.md']), 'markdown=true');
    assert.equal(markdownSays(['src/app/App.ts', 'api/bootstrap.js']), 'markdown=false');
    assert.equal(markdownSays(['docs/adding-endpoints.mdx']), 'markdown=false', 'lint:md targets **/*.md only');
    // The .md-only expectation above is only right while lint:md itself
    // targets nothing else; widening the script must fail here until the
    // filter is widened with it, or an mdx-only PR would skip a lint that
    // covers it and the gate would read the skip as passing.
    const lintMdGlobs = shellArgvTokens(packageScripts['lint:md'] ?? '').filter((token) => /^'[^!]/.test(token));
    assert.deepEqual(lintMdGlobs, ["'**/*.md'"], 'the markdown change filter mirrors the positive lint:md glob; widen both together');
  });

  it('path-filters Test jobs on push to main instead of compiling everything', () => {
    const changes = testWorkflow.slice(testWorkflow.indexOf('id: diff'));
    const pushGate = changes.slice(0, changes.indexOf('CODE=$('));
    assert.match(
      pushGate,
      /compare\/\$\{BEFORE\}\.\.\.\$\{\{ github\.sha \}\}/,
      'push to main must classify files from the compare API',
    );
    assert.match(
      pushGate,
      /No usable parent SHA; running every Test job/,
      'a zero parent SHA must fail open',
    );
    assert.match(
      pushGate,
      /Compare listing is truncated at 300 files; running every Test job/,
      'a truncated compare must fail open',
    );
    assert.match(pushGate, /emit_all_true/);
    assert.ok(
      pushGate.indexOf('compare/${BEFORE}') < pushGate.lastIndexOf('emit_all_true'),
      'the compare must run; fail-open is only the truncated/error path',
    );
  });

  it('runs unit but no browser job for an OSS Scanner Dockerfile bump', () => {
    const scannerBump = ['.oss-scanner/Dockerfile'];
    assert.equal(evaluateAwkAssignmentBlock(shellAwkAssignmentBlock('BROWSER'), scannerBump), 0, 'browser jobs cannot build or load the scanner image');
    assert.ok(evaluateAwkAssignmentBlock(shellAwkAssignmentBlock('CODE'), scannerBump) > 0, 'unit still checks the Dockerfile digest pins');
    assert.ok(evaluateAwkAssignmentBlock(shellAwkAssignmentBlock('BROWSER'), ['.oss-scanner/Dockerfile', 'src/main.ts']) > 0);
  });

  it('does not rebuild Umami images for an unrelated Test workflow edit', () => {
    const umamiFilter = shellAwkAssignmentBlock('UMAMI');
    assert.equal(
      evaluateAwkAssignmentBlock(umamiFilter, ['.github/workflows/test.yml']),
      0,
      'editing test.yml must not set umami=true — unit pins the job shape',
    );
    assert.ok(
      evaluateAwkAssignmentBlock(umamiFilter, ['Dockerfile.umami']) > 0,
      'Dockerfile.umami must still set umami=true',
    );
    assert.ok(
      evaluateAwkAssignmentBlock(umamiFilter, ['scripts/umami-retention.sql']) > 0,
      'the retention SQL must still set umami=true',
    );
  });

  it('routes the root Docker context policy into image build jobs', () => {
    for (const variable of ['DIGEST', 'UMAMI']) {
      const awkBlock = shellAwkAssignmentBlock(variable);
      assert.ok(
        evaluateAwkAssignmentBlock(awkBlock, ['.dockerignore']) > 0,
        `.dockerignore must set ${variable.toLowerCase()}=true`,
      );
    }
  });

  it('keeps desktop drift-gate inputs in the CI change filter (#5902)', () => {
    assert.ok(
      testWorkflow.includes('desktop_config: ${{ steps.diff.outputs.desktop_config }}'),
      'test.yml must expose a desktop_config change output',
    );
    assert.ok(
      testWorkflow.includes('desktop_rust: ${{ steps.diff.outputs.desktop_rust }}'),
      'test.yml must expose a desktop_rust change output',
    );
    const desktopConfigFilter = shellAwkAssignmentBlock('DESKTOP_CONFIG');
    const desktopRustFilter = shellAwkAssignmentBlock('DESKTOP_RUST');
    for (const input of REQUIRED_DESKTOP_CONFIG_INPUTS) {
      assert.ok(
        desktopConfigFilter.includes(workflowRegexNeedle(input)),
        `test.yml desktop_config filter must cover ${input}`,
      );
    }
    assert.ok(
      desktopConfigFilter.includes('/^\\.github\\/workflows\\/.*\\.ya?ml$/'),
      'test.yml desktop_config filter must cover every workflow file for dynamic Tauri inventory',
    );
    assert.equal(
      evaluateDesktopConfigFilter(desktopConfigFilter, ['.github/workflows/nightly.yaml']),
      '1',
      'desktop_config must trigger for a newly added workflow file',
    );
    assert.equal(
      evaluateDesktopConfigFilter(desktopConfigFilter, ['src/app.ts']),
      '0',
      'desktop_config must not trigger for an unrelated source file',
    );
    for (const changelog of ['docs/changelog.mdx', 'docs/zh/changelog.mdx']) {
      assert.equal(
        evaluateDesktopConfigFilter(desktopConfigFilter, [changelog]),
        '1',
        `desktop_config must trigger for ${changelog}, which the release-heading check reads (#11511)`,
      );
    }
    for (const input of REQUIRED_DESKTOP_RUST_INPUTS) {
      assert.ok(
        desktopRustFilter.includes(workflowRegexNeedle(input)),
        `test.yml desktop_rust filter must cover ${input}`,
      );
    }
    assert.equal(
      evaluateAwkAssignmentBlock(desktopRustFilter, ['src-tauri/src/lib.rs']),
      1,
      'desktop-rust must compile when the Tauri crate changes',
    );
    assert.equal(
      evaluateAwkAssignmentBlock(desktopRustFilter, ['src-tauri/sidecar/local-api-server.js']),
      0,
      'desktop-rust must skip sidecar-only changes (those ride the code filter)',
    );
    assert.equal(
      evaluateAwkAssignmentBlock(desktopRustFilter, ['.github/workflows/test.yml']),
      0,
      'desktop-rust must not compile the Tauri crate for a Test workflow edit',
    );
    assert.match(
      testJobBlock('desktop-config'),
      /if: needs\.changes\.outputs\.desktop_config == 'true'/,
      'desktop-config job must use the desktop_config change output',
    );
    // Cargo.lock is the only thing that decides which crate versions ship, and
    // no other job inspects it (security-audit covers npm lockfiles only), so
    // dropping this step would let a cargo update silently reintroduce a known
    // advisory — CVE-2026-42184 / #5518 is the case that motivated it.
    const floorStep = workflowStepBlock(testWorkflow, 'Rust dependency security floors (#5518)');
    assert.match(
      floorStep,
      /^\s+run: node scripts\/check-rust-security-floors\.mjs\s*$/m,
      'desktop-config job must run the Rust dependency security-floor check',
    );
    // A presence-only assertion would stay green with the step neutered, so
    // pin that it still fails the job (same guard the AppImage step carries).
    assert.doesNotMatch(floorStep, /^\s+continue-on-error:/m);
    const releaseFloorStep = workflowStepBlock(desktopBuildWorkflow, 'Rust dependency security floors (#5518)');
    assert.match(
      releaseFloorStep,
      /^\s+run: node scripts\/check-rust-security-floors\.mjs\s*$/m,
      'release workflow must verify the security floors of the lockfile it ships',
    );
    assert.doesNotMatch(releaseFloorStep, /^\s+continue-on-error:/m);
    // A version bump must carry a dated changelog heading (#11511): the bump PR
    // fails in desktop-config, and the release build fails through version:check.
    const changelogStep = workflowStepBlock(testWorkflow, 'Changelog heading for the package.json version (#11511)');
    assert.match(
      changelogStep,
      /^\s+run: node scripts\/check-changelog-release\.mjs\s*$/m,
      'desktop-config job must run the changelog release-heading check',
    );
    assert.doesNotMatch(changelogStep, /^\s+continue-on-error:/m);
    assert.match(
      packageScripts['version:check'] ?? '',
      /node scripts\/check-changelog-release\.mjs/,
      'version:check, which the release build runs, must include the changelog release-heading check',
    );
    assert.match(desktopBuildWorkflow, /^\s+run: npm run version:check\s*$/m);
    assert.match(
      testJobBlock('desktop-rust'),
      /if: needs\.changes\.outputs\.desktop_rust == 'true'/,
      'desktop-rust job must use the desktop_rust change output',
    );
    // The sidecar handler bundle build must live in the `unit` job: its
    // esbuild input graph spans src/ and server/ via the @/ alias, and only
    // the `code` filter tracks that whole surface (#5902). A refactor moving
    // it back to a narrower path-gated job would silently re-open the
    // "bundle-breaking change with green PR CI" gap.
    assert.match(
      testJobBlock('unit-built-output'),
      /^\s+node scripts\/build-sidecar-handlers\.mjs\s*$/m,
      'unit job must run the sidecar handler bundle build',
    );
    // Desktop build env parity (#5905) runs in BOTH legs deliberately:
    // desktop-config fires on workflow edits (build-desktop.yml is excluded
    // from the `code` filter), while unit fires when src/ gains a new
    // import.meta.env.VITE_ read. Dropping either leg reopens half the gap.
    assert.match(
      testJobBlock('desktop-config'),
      /^\s+run: node scripts\/check-desktop-build-env\.mjs\s*$/m,
      'desktop-config job must run the desktop build env parity check',
    );
    assert.match(
      testJobBlock('unit-built-output'),
      /^\s+run: node scripts\/check-desktop-build-env\.mjs\s*$/m,
      'unit job must run the desktop build env parity check',
    );
    const releasePreflight = workflowStepBlock(
      workflowJobBlock(desktopBuildWorkflow, 'client-env'), 'Release client-env preflight (#5905)',
    );
    assert.match(releasePreflight, /\[ "\$\{\{ github\.event_name \}\}" = "push" \] \|\|/);
    assert.match(releasePreflight, /\[ "\$\{\{ github\.event_name \}\}" = "workflow_dispatch" \]/);
    assert.match(releasePreflight, /\[ "\$\{\{ github\.event\.inputs\.draft \}\}" != "true" \]/);
    assert.doesNotMatch(releasePreflight, /VITE_VAPID_PUBLIC_KEY/);
    const canaryPreflight = workflowStepBlock(desktopCanaryWorkflow, 'Client env preflight (#5905)');
    assert.match(canaryPreflight, /requires non-empty client env/);
    assert.match(canaryPreflight, /VITE_CLERK_PUBLISHABLE_KEY/);
    assert.match(canaryPreflight, /VITE_CONVEX_URL/);
    assert.doesNotMatch(canaryPreflight, /VITE_VAPID_PUBLIC_KEY/);
    assert.throws(
      () => runReleasePreflight(releasePreflight, 'push', '', ''),
      (error) => error.status === 1,
      'tag pushes must fail when client env secrets are empty',
    );
    assert.throws(
      () => runReleasePreflight(releasePreflight, 'workflow_dispatch', 'false', ''),
      (error) => error.status === 1,
      'published manual dispatches must fail when client env secrets are empty',
    );
    assert.doesNotThrow(
      () => runReleasePreflight(releasePreflight, 'workflow_dispatch', 'true', ''),
      'draft manual dispatches may run with empty client env secrets',
    );
    assert.doesNotThrow(
      () => runReleasePreflight(releasePreflight, 'push', '', 'configured'),
      'populated tag releases must pass the client env preflight',
    );
    // #5908: one published desktop binary means exactly one local build script,
    // so the env gate has one place to live. Asserting the absence of the
    // per-variant scripts keeps this from silently covering less than it did —
    // a reintroduced `desktop:build:tech` would otherwise never be gate-checked.
    assert.match(
      packageScripts['desktop:tauri:build'] ?? '',
      /npm run desktop:check-env/,
      'desktop:tauri:build must run the local desktop env gate',
    );
    assert.deepEqual(
      Object.keys(packageScripts).filter((name) => /^desktop:(tauri:)?build:/.test(name)),
      [],
      'per-variant desktop build scripts were retired with the one-binary model (#5908)',
    );
    const releasePostProcess = workflowStepBlock(desktopBuildWorkflow, 'Strip GPU libraries from AppImage');
    assert.match(
      releasePostProcess,
      /^\s+bash scripts\/repack-linux-appimage\.sh "\$APPIMAGE" "\$TOOL_ARCH"\s*$/m,
      'release workflow must apply the shared AppImage post-processing',
    );
    assert.match(releasePostProcess, /^\s+if: contains\(matrix\.platform, 'ubuntu'\)\s*$/m);
    assert.doesNotMatch(releasePostProcess, /^\s+continue-on-error:/m);
    const canaryPostProcess = workflowStepBlock(
      desktopCanaryWorkflow,
      'Apply release AppImage post-processing',
    );
    assert.match(
      canaryPostProcess,
      /^\s+bash scripts\/repack-linux-appimage\.sh "\$\{IMAGES\[0]}" x86_64\s*$/m,
      'desktop canary must smoke-test the release-processed AppImage',
    );
    assert.doesNotMatch(canaryPostProcess, /^\s+(?:if|continue-on-error):/m);
    const desktopCanarySmoke = workflowStepBlock(desktopCanaryWorkflow, 'Smoke-test AppImage');
    assert.doesNotMatch(desktopCanarySmoke, /^\s+continue-on-error:/m);
    assert.match(
      desktopCanarySmoke,
      /if CODE=\$\(curl[\s\S]{0,200}\[\[ "\$CODE" =~ \^\[1-5]\[0-9]\[0-9]\$ \]\]; then/,
      'desktop canary readiness must require curl success and a real HTTP status',
    );
    assert.match(
      desktopCanarySmoke,
      /if FINAL_CODE=\$\(curl[\s\S]{0,200}\[\[ "\$FINAL_CODE" =~ \^\[1-5]\[0-9]\[0-9]\$ \]\]; then/,
      'desktop canary must re-probe sidecar liveness after the observation window',
    );
    assert.ok(
      desktopCanarySmoke.indexOf('if kill -0 "$APP_PID"') >
        desktopCanarySmoke.indexOf('if FINAL_CODE=$(curl'),
      'desktop canary must check app liveness after the final sidecar probe',
    );
    assert.match(
      desktopCanarySmoke,
      /^\s+if grep -q "SIDECAR_FINAL_STATUS=alive" \/tmp\/display-server\.log 2>\/dev\/null; then\s*$/m,
      'desktop canary must gate success on final sidecar liveness',
    );
  });

  it('counts Linux canary screenshot colors even for rich renders (#10008)', () => {
    const smoke = workflowStepBlock(desktopCanaryWorkflow, 'Smoke-test AppImage');
    assert.match(
      smoke,
      /^\s*COLORS=\$\(identify\s+-format\s+['"]%k['"]\s+['"]?screenshot\.png['"]?\s/m,
      'the verbose output omits the color count for high-color screenshots',
    );
  });

  it('prefetches the AppImage tools before every Linux Tauri build', () => {
    // One GitHub 504 on a bundler tool download failed the canary
    // (run 42567226797): the bundler fetches them without retry.
    for (const [label, workflow, buildStep, arch] of [
      ['desktop canary', desktopCanaryWorkflow, 'Build Tauri app', 'x86_64'],
      [
        'release workflow',
        desktopBuildWorkflow,
        'Build Tauri app (signed)',
        "${{ matrix.label == 'Linux-ARM64' && 'aarch64' || 'x86_64' }}",
      ],
    ] as const) {
      const restore = workflowStepBlock(workflow, 'Restore Tauri AppImage tools');
      assert.match(restore, /^\s+path: ~\/\.cache\/tauri\s*$/m, `${label} must cache the bundler tool dir`);
      assert.match(
        restore,
        /hashFiles\('scripts\/prefetch-appimage-tools\.sh'\)/,
        `${label} must key the tool cache on the prefetch script`,
      );
      const prefetch = workflowStepBlock(workflow, 'Prefetch Tauri AppImage tools');
      assert.ok(
        prefetch.includes(`run: bash scripts/prefetch-appimage-tools.sh ${arch}\n`),
        `${label} must prefetch the AppImage tools for its architecture`,
      );
      assert.doesNotMatch(prefetch, /^\s+continue-on-error:/m);
      const prefetchAt = workflow.indexOf('\n      - name: Prefetch Tauri AppImage tools\n');
      assert.ok(
        workflow.indexOf('\n      - name: Restore Tauri AppImage tools\n') < prefetchAt &&
          prefetchAt < workflow.indexOf(`\n      - name: ${buildStep}\n`),
        `${label} must restore, then prefetch, then build`,
      );
    }
  });

  it('runs workflow coverage when the release workflow changes', () => {
    const codeFilter = shellAwkAssignmentBlock('CODE');
    assert.doesNotMatch(
      codeFilter,
      /build-desktop\.yml/,
      'build-desktop.yml changes must run the unit workflow-coverage assertions',
    );
  });

  it('runs scheduled and per-PR production dependency audits for every package lockfile', () => {
    const packageLockfiles = collectPackageLockfiles();

    assert.match(securityAuditWorkflow, /\n {2}pull_request:\n/, 'security-audit.yml must run on PRs');
    assert.match(securityAuditWorkflow, /\n {2}push:\n {4}branches: \[main\]\n/, 'security-audit.yml must run on main pushes');
    assert.match(securityAuditWorkflow, /\n {2}schedule:\n/, 'security-audit.yml must run on a schedule');
    assert.match(securityAuditWorkflow, /\n {2}security-audit:\n/, 'security-audit.yml must define the aggregate security-audit check');
    assert.match(securityAuditWorkflow, /\n {4}name: security-audit\n/, 'security-audit.yml must publish a security-audit check run');
    assert.match(
      securityAuditWorkflow,
      /if:\s*\$\{\{\s*\(always\(\)\)\s*&&\s*\(github\.event_name != 'schedule' \|\| github\.repository == 'koala73\/worldmonitor'\)\s*\}\}/,
      'security-audit.yml must always publish the aggregate check',
    );
    assert.match(
      securityAuditWorkflow,
      /AUDIT_RESULT"\s*=\s*"cancelled"/,
      'security-audit.yml must publish a failing aggregate check when the audit job is cancelled',
    );
    assert.match(
      securityAuditWorkflow,
      /node \.github\/scripts\/audit-production-dependencies\.mjs/,
      'security-audit.yml must run the production dependency audit gate',
    );
    assert.match(
      securityAuditScript,
      /npm['"],\s*\[\s*['"]audit['"],\s*['"]--omit=dev['"],\s*['"]--json['"]/,
      'the production dependency audit gate must run npm audit --omit=dev --json',
    );
    assert.match(
      securityAuditScript,
      /collectUnbaselinedFindings/,
      'the production dependency audit gate must fail on unbaselined high-severity production advisories',
    );
    assert.deepEqual(
      securityAuditLockfiles(),
      packageLockfiles,
      'security-audit.yml must cover exactly the repo package-lock.json files',
    );

    const auditSteps = securityAuditSteps();
    const auditJob = YAML.parse(securityAuditWorkflow).jobs['audit-lockfile'];
    assert.ok(
      auditJob['timeout-minutes'] >= auditSteps.length * 10 + 5,
      'the job must allow every audit its former budget plus setup and upload time',
    );
    for (const step of auditSteps) {
      assert.equal(step['timeout-minutes'], 10, 'a stalled audit must not consume later audits budgets');
      assert.equal(step.if, '${{ !cancelled() }}', 'later audits must run after a blocking finding');
      assert.notEqual(step['continue-on-error'], true, 'blocking audits must still fail the job');
      const lockfile = step.run.match(/--lockfile "([^"]+)"/)?.[1];
      assert.ok(lockfile, 'audit step must name its lockfile');
      assert.ok(step.run.includes(`--workspace "${dirname(lockfile)}"`), `audit must use the workspace for ${lockfile}`);
      const manifest = lockfile.replace('package-lock.json', 'package.json');
      assert.ok(step.run.includes(`--package-json "${manifest}"`), `audit must use the manifest for ${lockfile}`);
    }
  });

  it('includes every audited npm manifest and lockfile in the sparse checkout', () => {
    const checkout = YAML.parse(securityAuditWorkflow).jobs['audit-lockfile'].steps[0];
    assert.equal(checkout.with['sparse-checkout-cone-mode'], false);
    assert.equal(checkout.with.filter, undefined, 'an explicit filter overrides the checkout action sparse patterns');
    const paths = new Set(checkout.with['sparse-checkout'].trim().split('\n'));
    assert.ok(paths.has('/.github/scripts/audit-production-dependencies.mjs'));
    for (const step of securityAuditSteps()) {
      for (const option of ['package-json', 'lockfile']) {
        const path = step.run.match(new RegExp(`--${option} "([^"]+)"`))?.[1];
        assert.ok(paths.has(`/${path}`), `sparse checkout must include ${path}`);
      }
    }
  });

  it('preserves npm configuration for each sparse audit workspace', () => {
    const checkout = YAML.parse(securityAuditWorkflow).jobs['audit-lockfile'].steps[0];
    const paths = new Set(checkout.with['sparse-checkout'].trim().split('\n'));
    const configs = execFileSync('git', ['ls-files', '--', '.npmrc', '**/.npmrc'], { cwd: root, encoding: 'utf8' })
      .trim().split('\n').filter(Boolean);
    const workspaces = new Set(securityAuditLockfiles().map(dirname));
    for (const config of configs.filter((path) => workspaces.has(dirname(path)))) {
      assert.ok(paths.has(`/${config}`), `sparse checkout must retain npm configuration ${config}`);
    }
  });

  it('includes Rust policy inputs and every local audit helper in the sparse checkout', () => {
    const checkout = YAML.parse(securityAuditWorkflow).jobs['audit-rust'].steps[0];
    assert.equal(checkout.with['sparse-checkout-cone-mode'], false);
    assert.equal(checkout.with.filter, undefined);
    const paths = new Set(checkout.with['sparse-checkout'].trim().split('\n'));
    for (const path of ['src-tauri/Cargo.lock', '.github/rust-advisory-decisions.json']) {
      assert.ok(paths.has(`/${path}`), `sparse checkout must include ${path}`);
    }
    const pending = ['.github/scripts/audit-rust-dependencies.mjs'];
    const visited = new Set<string>();
    while (pending.length) {
      const path = pending.pop()!;
      if (visited.has(path)) continue;
      visited.add(path);
      assert.ok(paths.has(`/${path}`), `sparse checkout must include local helper ${path}`);
      const source = read(resolve(root, path));
      for (const match of source.matchAll(/(?:import|export)[^;]*?from ['"](\.[^'"]+)['"]/g)) {
        pending.push(resolve(root, dirname(path), match[1]).slice(root.length + 1));
      }
    }
  });

  it('loads audit modules and reads PR base objects from the configured sparse checkouts', () => {
    const jobs = YAML.parse(securityAuditWorkflow).jobs;
    const auditJobs = ['audit-lockfile', 'audit-rust'];
    const patterns = auditJobs.map((name) => jobs[name].steps[0].with['sparse-checkout'] as string);
    const dir = mkdtempSync(resolve(tmpdir(), 'wm-sparse-audit-'));
    const env = { ...process.env };
    for (const name of execFileSync('git', ['rev-parse', '--local-env-vars'], { cwd: root, encoding: 'utf8' }).trim().split('\n')) {
      delete env[name];
    }
    const git = (args: string[], input?: string) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8', input });
    try {
      git(['init', '--quiet']);
      for (const path of new Set(patterns.flatMap((pattern) => pattern.trim().split('\n').map((line) => line.slice(1))))) {
        const target = resolve(dir, path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, readFileSync(resolve(root, path)));
      }
      writeFileSync(resolve(dir, 'unrelated.txt'), 'base-only content\n');
      git(['add', '.']);
      git(['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'user.name=Audit fixture',
        '-c', 'user.email=audit@example.invalid', 'commit', '--quiet', '-m', 'audit inputs']);
      for (const [index, name] of auditJobs.entries()) {
        git(['sparse-checkout', 'set', '--no-cone', '--stdin'], patterns[index]);
        assert.equal(existsSync(resolve(dir, 'unrelated.txt')), false);
        assert.equal(git(['show', 'HEAD:unrelated.txt']), 'base-only content\n');
        for (const path of patterns[index].trim().split('\n')) {
          assert.deepEqual(readFileSync(resolve(dir, path.slice(1))), readFileSync(resolve(root, path.slice(1))));
        }
        const module = name === 'audit-rust' ? 'audit-rust-dependencies.mjs' : 'audit-production-dependencies.mjs';
        execFileSync(process.execPath, ['--input-type=module', '-e', `await import('./.github/scripts/${module}')`], { cwd: dir, env });
        if (name === 'audit-lockfile') {
          const baseLock = git(['show', 'HEAD:package-lock.json']);
          writeFileSync(resolve(dir, 'package-lock.json'), `${baseLock}\n`);
          assert.equal(spawnSync('git', ['diff', '--quiet', 'HEAD', '--', 'package-lock.json'], { cwd: dir, env }).status, 1);
          assert.equal(git(['show', 'HEAD:package-lock.json']), baseLock);
          writeFileSync(resolve(dir, 'package-lock.json'), baseLock);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the aggregate verdict list in step with the audit steps', () => {
    const names = securityAuditSteps().map((step: { env: { AUDIT_STATUS_FILE: string } }) =>
      step.env.AUDIT_STATUS_FILE.match(/audit-status\/([^/]+)\.txt$/)?.[1],
    ).sort();
    const aggregateNames = (securityAuditWorkflow.match(/^\s+AUDIT_NAMES:\s*'([^']+)'/m)?.[1] ?? '')
      .split(/\s+/).filter(Boolean).sort();
    assert.deepEqual(names, aggregateNames, 'every lockfile must publish a distinct required verdict');
    const upload = YAML.parse(securityAuditWorkflow).jobs['audit-lockfile'].steps.find(
      (step: { uses?: string }) => step.uses?.startsWith('actions/upload-artifact@'),
    );
    assert.equal(upload.if, 'always()');
    assert.equal(upload.with.name, 'audit-status-lockfiles');
    assert.equal(upload.with.path, '${{ runner.temp }}/audit-status/*.txt');
  });

  it('separates an unaudited lockfile from a real dependency finding', () => {
    // A GitHub Actions outage (2026-08-06: "Failed to resolve action download
    // info") kills the audit job before it audits anything. The aggregate must
    // report that as an incomplete run, not as "audits failed".
    assert.match(
      securityAuditWorkflow,
      /if-no-files-found: ignore/,
      'security-audit.yml must upload a per-lockfile verdict artifact',
    );
    assert.match(
      securityAuditWorkflow,
      /uses: actions\/download-artifact@[0-9a-f]{40}/,
      'the security-audit aggregate must download the per-lockfile verdicts',
    );
    assert.match(
      securityAuditWorkflow,
      /No audit verdict was produced for/,
      'the aggregate must name the lockfiles that produced no verdict',
    );
  });

  it('gives the audit gate the base ref it needs to attribute new advisories', () => {
    // Without a base ref every finding is "inherited", so a PR that genuinely
    // introduces a vulnerable dependency would only warn.
    assert.match(
      securityAuditWorkflow,
      /AUDIT_BASE_REF: \$\{\{ github\.event_name == 'pull_request'/,
      'security-audit.yml must pass the PR base sha to the audit gate',
    );
    assert.match(
      securityAuditWorkflow,
      /git fetch --no-tags --depth=1 origin \$\{\{ github\.event\.pull_request\.base\.sha \}\}/,
      'security-audit.yml must fetch the base commit so the base lockfile is readable',
    );
    assert.match(
      securityAuditScript,
      /collectIntroducedIds/,
      'the audit gate must compute which advisories the change introduced',
    );
  });

  it('keeps Docker base images pinned to immutable digests', () => {
    const failures: string[] = [];

    for (const dockerfile of collectDockerfiles()) {
      const aliases = new Set<string>();
      const source = readFileSync(resolve(root, dockerfile), 'utf8');
      const lines = source.split('\n');

      lines.forEach((line, index) => {
        const match = line.match(/^FROM\s+(.+)$/i);
        if (!match) return;

        const parts = match[1].trim().split(/\s+/);
        while (parts[0]?.startsWith('--')) {
          parts.shift();
        }

        const image = parts[0];
        const asIndex = parts.findIndex((part) => part.toUpperCase() === 'AS');
        const alias = asIndex >= 0 ? parts[asIndex + 1] : undefined;
        const isKnownStage = image ? aliases.has(image) : false;
        if (alias) {
          aliases.add(alias);
        }

        if (!image || image === 'scratch' || isKnownStage) return;

        if (!/@sha256:[0-9a-f]{64}$/i.test(image)) {
          failures.push(`${dockerfile}:${index + 1} ${line.trim()}`);
        }
      });
    }

    assert.deepEqual(
      failures,
      [],
      `Docker FROM images must be pinned with full @sha256:<64 hex> digests:\n${failures.join('\n')}`,
    );
  });

  it('keeps GitHub Actions external uses pinned to commit SHAs', () => {
    const failures = collectActionFiles(root).flatMap((file) =>
      unpinnedActionUses(read(resolve(root, file))).map((uses) => `${file}: ${uses}`),
    );

    assert.deepEqual(
      failures,
      [],
      `GitHub Actions uses refs must be full commit SHAs or Docker digests:\n${failures.join('\n')}`,
    );
  });
});

// Until #8443 these four workflows declared no concurrency group, so a new
// push never evicted the run it superseded. Across the last 300 runs of each,
// 177 (59%) ran to completion on a SHA that was already dead, 0 were
// cancelled. Those slots are not free. In the 06:20-07:40 window on
// 2026-09-20 the repo peaked at 43 concurrent jobs and live commits waited
// 200-327 s for a runner, turning a 7-minute check wall into 19-27 minutes.
//
// Eviction is safe here precisely because it is unsafe in mcp-live-smoke.yml
// (see 'applies concurrency only after the deployment-status gate' above).
// There an evicted run reads as neither pass nor fail and the detection net
// loses a probe. A superseded PR run has no verdict anyone will read.
// Branch protection and deploy-gate.sh both evaluate the head SHA only.
//
// Cancellation is scoped to pull_request. A push to main feeds the deploy
// gate, and the lint/audit crons are standalone detection nets, so both keep
// a per-run group that nothing can evict.
describe('gated workflows evict superseded PR runs (#8443)', () => {
  const prScopedCancellers = [
    ['typecheck.yml', 'typecheck'],
    ['lint-code.yml', 'lint-code'],
    ['security-audit.yml', 'security-audit'],
  ] as const;

  for (const [file, group] of prScopedCancellers) {
    it(`${file} cancels a superseded pull_request run and nothing else`, () => {
      const workflow = YAML.parse(read(resolve(workflowsDir, file))) as {
        concurrency?: { group?: string; 'cancel-in-progress'?: string };
      };
      assert.ok(workflow.concurrency, `${file} must declare workflow-level concurrency`);
      assert.equal(
        workflow.concurrency.group,
        `${group}-\${{ github.event.pull_request.number || github.run_id }}`,
        `${file} must group by PR number, and fall back to a per-run id so a push or cron run is never evicted`,
      );
      assert.equal(
        workflow.concurrency['cancel-in-progress'],
        PR_ONLY_CANCEL_IN_PROGRESS,
        `${file} must cancel only pull_request runs — a superseded main push still owes the deploy gate a verdict`,
      );
    });
  }

  it('test.yml also cancels a main push run a newer main push supersedes', () => {
    const workflow = YAML.parse(read(resolve(workflowsDir, 'test.yml'))) as {
      name?: string;
      concurrency?: { group?: string; 'cancel-in-progress'?: unknown };
    };
    assert.equal(workflow.name, 'Test', 'deploy-gate.sh matches the superseded run by this name');
    assert.equal(workflow.concurrency?.group, TEST_SUPERSEDING_GROUP);
    assert.match(TEST_SUPERSEDING_GROUP, /github\.run_attempt == '1'/, 'a re-run of an old main run must not cancel the newer one');
    assert.equal(workflow.concurrency?.['cancel-in-progress'], true);
    assert.match(deployGateScript, /select\(\.name == "Test" and \.head_branch == "main"\)/,
      'the gate must recognise a superseded main Test run, or cancelling it posts a permanent red gate');
  });

  it('accepts the superseding group only on the workflow named Test', () => {
    // The exact Test group, so only the workflow-name check can reject it.
    const typecheck = read(resolve(workflowsDir, 'typecheck.yml'))
      .replace(/group:\s*[^\n]+/, `group: ${TEST_SUPERSEDING_GROUP}`)
      .replace(/cancel-in-progress:\s*[^\n]+/, 'cancel-in-progress: true');
    assert.equal(workflowLevelConcurrency(typecheck)?.group, TEST_SUPERSEDING_GROUP, 'the mutation must apply');
    assert.equal(cancelsUnconditionallyWithoutNonPrFallback(typecheck), true);
  });

  // The gate's own trigger list is the definition of "blocks a merge". A new
  // workflow added there without cancellation reintroduces the dead-SHA burn
  // silently, because nothing about a wasted runner is ever red.
  it('leaves no gate-triggering workflow without cancellation', () => {
    const gateWorkflows = (YAML.parse(deployGateWorkflow) as {
      on: { workflow_run: { workflows: string[] } };
    }).on.workflow_run.workflows;
    assert.ok(gateWorkflows.length > 0, 'deploy-gate.yml must trigger on the gated workflows');

    const byName = new Map<string, string>();
    for (const entry of readdirSync(workflowsDir)) {
      if (!entry.endsWith('.yml')) continue;
      const source = read(resolve(workflowsDir, entry));
      const name = (YAML.parse(source) as { name?: string }).name;
      if (name) byName.set(name, source);
    }

    // Text-matching `cancel-in-progress:` would accept a literal `false`, and
    // a job-level group evicts only its own job while the rest of the
    // superseded run keeps burning. A gated workflow has several jobs feeding
    // the gate by definition, so only a workflow-level group with cancellation
    // actually enabled retires the whole run.
    const uncancelled = gateWorkflows.filter((name) => {
      const source = byName.get(name);
      assert.ok(source, `deploy-gate.yml triggers on "${name}", which no workflow file defines`);
      const concurrency = workflowLevelConcurrency(source);
      if (!concurrency) return true;
      const { group, 'cancel-in-progress': cancel } = concurrency;
      if (typeof group !== 'string' || group.length === 0) return true;
      return !(cancel === true || (typeof cancel === 'string' && cancel.includes('${{')));
    });

    assert.deepEqual(
      uncancelled,
      [],
      `every workflow feeding the deploy gate must evict superseded runs: ${uncancelled.join(', ')}`,
    );
  });

  // cancel === true used to pass the test above even when the group had no
  // fallback, so proto-check.yml's mainline collapse was invisible. Parse the
  // group: github.event.pull_request.number must sit immediately before
  // github.sha or github.run_id, the two unique identities the repo already
  // uses for this (#8444, stacked-merge-guard.yml). A string cancel other than
  // the #8443 PR-only form is also unconditional.
  it('requires a non-PR fallback when a gated workflow cancels unconditionally (#8445)', () => {
    const gateWorkflows = (YAML.parse(deployGateWorkflow) as {
      on: { workflow_run: { workflows: string[] } };
    }).on.workflow_run.workflows;

    const byName = new Map<string, string>();
    for (const entry of readdirSync(workflowsDir)) {
      if (!entry.endsWith('.yml')) continue;
      const source = read(resolve(workflowsDir, entry));
      const name = (YAML.parse(source) as { name?: string }).name;
      if (name) byName.set(name, source);
    }

    const collapsed = gateWorkflows.filter((name) => {
      const source = byName.get(name);
      assert.ok(source, `deploy-gate.yml triggers on "${name}", which no workflow file defines`);
      return cancelsUnconditionallyWithoutNonPrFallback(source);
    });
    assert.deepEqual(
      collapsed,
      [],
      `unconditional cancel on a gated workflow must keep a unique group off pull_request: ${collapsed.join(', ')}`,
    );
  });

  it('fails proto-check.yml when its concurrency group is mutated back to PR-number-only (#8445)', () => {
    const collapsedProto = protoCheckWorkflow.replace(
      /group:\s*[^\n]+/,
      'group: proto-freshness-${{ github.event.pull_request.number }}',
    );
    assert.notEqual(collapsedProto, protoCheckWorkflow, 'the collapsed-group mutation must change the live source');
    assert.match(
      collapsedProto,
      /group:\s*proto-freshness-\$\{\{ github\.event\.pull_request\.number \}\}/,
      'the collapsed-group mutation must apply',
    );
    assert.equal(
      cancelsUnconditionallyWithoutNonPrFallback(collapsedProto),
      true,
      'the tightened guard must fail proto-check.yml when the group interpolates only the PR number',
    );

    const uniqueProto = protoCheckWorkflow.replace(
      /group:\s*[^\n]+/,
      'group: proto-freshness-${{ github.event.pull_request.number || github.sha }}',
    );
    assert.equal(
      cancelsUnconditionallyWithoutNonPrFallback(uniqueProto),
      false,
      'a SHA fallback must satisfy the tightened guard',
    );

    const runIdProto = protoCheckWorkflow.replace(
      /group:\s*[^\n]+/,
      'group: proto-freshness-${{ github.event.pull_request.number || github.run_id }}',
    );
    assert.equal(
      cancelsUnconditionallyWithoutNonPrFallback(runIdProto),
      false,
      'a run_id fallback must also satisfy the tightened guard',
    );

    for (const collapsingOperand of [
      'github.ref',
      'github.event_name',
      'github.repository',
      'github.workflow',
    ] as const) {
      const collapsingProto = protoCheckWorkflow.replace(
        /group:\s*[^\n]+/,
        `group: proto-freshness-\${{ ${collapsingOperand} || github.sha }}`,
      );
      assert.notEqual(
        collapsingProto,
        protoCheckWorkflow,
        `${collapsingOperand} mutation must change the live source`,
      );
      assert.equal(
        cancelsUnconditionallyWithoutNonPrFallback(collapsingProto),
        true,
        `the guard must reject ${collapsingOperand} || github.sha — that operand is never empty on push`,
      );
    }

    const expressionCancelCollapsed = protoCheckWorkflow
      .replace(
        /group:\s*[^\n]+/,
        'group: proto-freshness-${{ github.event.pull_request.number }}',
      )
      .replace(/cancel-in-progress:\s*[^\n]+/, 'cancel-in-progress: ${{ true }}');
    assert.notEqual(
      expressionCancelCollapsed,
      protoCheckWorkflow,
      'the expression-cancel mutation must change the live source',
    );
    assert.match(
      expressionCancelCollapsed,
      /cancel-in-progress:\s*\$\{\{ true \}\}/,
      'the expression-cancel mutation must apply',
    );
    assert.equal(
      cancelsUnconditionallyWithoutNonPrFallback(expressionCancelCollapsed),
      true,
      'PR-number-only plus ${{ true }} must still fail the helper — expression cancel is unconditional unless it is the PR-only form',
    );
  });
});

// Two privileged decisions in this repository are made entirely by a GitHub
// expression: which refs may publish the `latest` container tag, and which
// Dependabot pull requests may merge themselves. Both are one edited character
// away from being much wider than intended, and neither leaves a trace when it
// goes wrong -- a too-wide `latest` overwrites what self-hosters pull, and a
// too-wide auto-merge lands code nobody read. Evaluate the real expressions the
// way 'live cache sweep deployment timing' above does, rather than asserting on
// their text.
describe('privileged publish and auto-merge conditions', () => {
  // GitHub expressions are close enough to JavaScript to evaluate, with two
  // exceptions: kebab-case context keys (`steps.metadata.outputs.update-type`)
  // parse as subtraction, and the built-in functions do not exist.
  const evaluateExpression = (expression: string, context: Record<string, unknown>) =>
    runInNewContext(
      expression.replace(/\.([A-Za-z_][A-Za-z0-9_]*(?:-[A-Za-z0-9_]+)+)/g, "['$1']"),
      {
        startsWith: (haystack: unknown, needle: unknown) => String(haystack).startsWith(String(needle)),
        contains: (haystack: unknown, needle: unknown) => String(haystack).includes(String(needle)),
        format: (template: string, ...args: unknown[]) =>
          template.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
        cancelled: () => false,
        ...context,
      },
      { timeout: 1000 },
    );

  // GitHub runs a job or step whose `if` names no status function only while
  // everything before it succeeded (an implicit `success() &&`), and the
  // evaluator above cannot model that. The conditions that exist to run AFTER a
  // failure are therefore pinned by the function they must keep naming.
  const namesStatusFunction = (expression: unknown) => /\b(?:always|cancelled|failure|success)\(\)/.test(String(expression));

  // The environment a step really receives: its own `env:` block with every
  // `${{ ... }}` evaluated against the given context. A test that writes the
  // environment by hand cannot notice a mapping that is wrong or missing.
  const stepEnvironment = (step: { env?: Record<string, unknown> }, context: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(step.env ?? {}).map(([name, value]) => [
        name,
        String(value).replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (_, expression: string) =>
          String(evaluateExpression(expression, context)),
        ),
      ]),
    );

  const dockerPublish = YAML.parse(read(resolve(workflowsDir, 'docker-publish.yml')));
  const autoMerge = YAML.parse(read(resolve(workflowsDir, 'dependabot-auto-merge.yml')));
  const dependabotConfig = YAML.parse(read(resolve(root, '.github/dependabot.yml')));

  // One dependabot-auto-merge.yml run, as its step conditions see it.
  const autoMergeRunBase = {
    actor: 'dependabot[bot]',
    ecosystem: 'github_actions',
    group: 'github-actions',
    updateType: 'version-update:semver-patch',
    trusted: 'true',
  };
  const autoMergeRunContext = (overrides: Partial<typeof autoMergeRunBase>) => {
    const run = { ...autoMergeRunBase, ...overrides };
    return {
      github: { actor: run.actor },
      steps: {
        publisher: { outputs: { trusted: run.trusted } },
        metadata: {
          outputs: {
            'package-ecosystem': run.ecosystem,
            'dependency-group': run.group,
            'update-type': run.updateType,
          },
        },
      },
    };
  };

  it('checks snapshot freshness before any Docker build can use its cache', () => {
    const steps = dockerPublish.jobs.docker.steps;
    const firstBuild = steps.findIndex((step: { uses?: string }) => step.uses?.startsWith('docker/build-push-action@'));
    for (const command of ['node scripts/check-crawlable-live-pulse.mjs', 'node scripts/github-stars-snapshot.mjs']) {
      const gate = steps.findIndex((step: { run?: string }) => step.run === command);
      assert.ok(gate >= 0 && gate < firstBuild, `${command} must run before the first Docker build`);
      assert.equal(steps[gate].if, undefined);
      assert.equal(steps[gate]['continue-on-error'], undefined);
    }
  });

  it('checks snapshot freshness before the self-hosted app image builds', () => {
    const selfHosted = YAML.parse(read(resolve(workflowsDir, 'docker-publish-self-hosted.yml')));
    const job = Object.values(selfHosted.jobs).find((candidate: any) =>
      candidate.strategy?.matrix?.include?.some((leg: { dockerfile?: string }) => leg.dockerfile === 'Dockerfile'),
    ) as { steps: Array<{ run?: string; uses?: string; if?: string; 'continue-on-error'?: unknown }> };
    assert.ok(job, 'docker-publish-self-hosted.yml must build the root Dockerfile');
    const firstBuild = job.steps.findIndex((step) => step.uses?.startsWith('docker/build-push-action@'));
    for (const command of ['node scripts/check-crawlable-live-pulse.mjs', 'node scripts/github-stars-snapshot.mjs']) {
      const gate = job.steps.findIndex((step) => step.run === command);
      assert.ok(gate >= 0 && gate < firstBuild, `${command} must run before the first Docker build`);
      assert.equal(job.steps[gate].if, "matrix.image == 'worldmonitor-selfhosted'");
      assert.equal(job.steps[gate]['continue-on-error'], undefined);
    }
  });

  // A release tag can be published days after it was cut and never receives a
  // newer snapshot, so tag runs judge freshness as of the tagged commit
  // (v2.11.9 was refused by both image workflows on 2026-12-05).
  it('pins snapshot freshness to the tagged commit date on release-tag runs only', () => {
    const selfHosted = YAML.parse(read(resolve(workflowsDir, 'docker-publish-self-hosted.yml')));
    const jobs = [
      { steps: dockerPublish.jobs.docker.steps, gate: "github.ref_type == 'tag'" },
      {
        steps: (Object.values(selfHosted.jobs) as Array<{ steps?: Array<Record<string, any>> }>)
          .find((job) => job.steps?.some((step) => step.run === 'node scripts/check-crawlable-live-pulse.mjs'))!.steps!,
        gate: "github.ref_type == 'tag' && matrix.image == 'worldmonitor-selfhosted'",
      },
    ];
    for (const { steps, gate } of jobs) {
      const pins = steps.filter((step: { name?: string }) => step.name === 'Pin snapshot freshness to the release commit');
      assert.equal(pins.length, 1);
      const pin = steps.indexOf(pins[0]);
      for (const command of ['node scripts/check-crawlable-live-pulse.mjs', 'node scripts/github-stars-snapshot.mjs']) {
        assert.ok(pin < steps.findIndex((step: { run?: string }) => step.run === command), `the pin must precede ${command}`);
      }
      assert.equal(pins[0].if, gate);

      // Run the step against a commit made at 02:30 on 2026-11-27 in UTC+4,
      // which is 22:30 UTC on 2026-11-26: the pinned date is the UTC calendar date.
      const repo = mkdtempSync(resolve(tmpdir(), 'wm-snapshot-pin-'));
      try {
        const git = (...args: string[]) => execFileSync('git', args, {
          cwd: repo,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
            GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
            GIT_COMMITTER_DATE: '2026-11-27T02:30:00+04:00',
          },
        });
        git('init', '-q');
        git('commit', '-q', '--allow-empty', '-m', 'release');
        const envFile = resolve(repo, 'github-env');
        writeFileSync(envFile, '');
        execFileSync('bash', ['-c', pins[0].run], { cwd: repo, env: { ...process.env, GITHUB_ENV: envFile, TZ: 'Asia/Dubai' } });
        assert.equal(readFileSync(envFile, 'utf8'), 'SNAPSHOT_FRESHNESS_AS_OF=2026-11-26\n');
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    }
  });

  const tagEnableExpressions = () => {
    const metaStep = dockerPublish.jobs.docker.steps.find(
      (step: { id?: string }) => step.id === 'meta',
    );
    assert.ok(metaStep, 'docker-publish.yml must keep the metadata-action step id `meta`');
    const enables = new Map<string, string>();
    for (const line of String(metaStep.with.tags).split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const enable = trimmed.match(/enable=\$\{\{(.+?)\}\}/);
      // Keyed on the whole entry: the two semver patterns differ only after the
      // comma. A tag entry with no `enable=` is unconditional; record it as such
      // so a guard silently deleted from a gated entry fails below.
      enables.set(trimmed, enable ? enable[1] : 'true');
    }
    return enables;
  };

  it('moves `latest` only for a non-prerelease v* tag ref, never from a push, the cron or main', () => {
    const enables = tagEnableExpressions();

    const latest = [...enables.entries()].find(([key]) => key.includes('latest'));
    assert.ok(latest, 'docker-publish.yml must keep a type=raw latest tag entry');

    for (const [event_name, ref, latestExpected] of [
      // A release a person publishes by hand moves `latest`.
      ['release', 'refs/tags/v2.5.23', true],
      // build-desktop.yml publishes with GITHUB_TOKEN, which raises no release
      // event, so it dispatches the build on the tag instead. Gating on the
      // event rather than the ref would leave that build without `latest`.
      ['workflow_dispatch', 'refs/tags/v2.5.23', true],
      // A pre-release must not move what self-hosters pull.
      ['release', 'refs/tags/v2.6.0-rc.1', false],
      ['workflow_dispatch', 'refs/tags/v2.6.0-rc.1', false],
      // Main-side runs publish their sha tag alone. The push trigger fires on
      // every docker-relevant merge, so letting it move `latest` would re-point
      // what self-hosters pull to unreleased code several times an hour.
      ['push', 'refs/heads/main', false],
      ['schedule', 'refs/heads/main', false],
      ['workflow_dispatch', 'refs/heads/main', false],
      // The case that must never regress: a feature branch cannot move `latest`.
      ['workflow_dispatch', 'refs/heads/feature/x', false],
      // A tag not named v<version> is not a release.
      ['workflow_dispatch', 'refs/tags/nightly', false],
    ] as [string, string, boolean][]) {
      assert.equal(
        evaluateExpression(latest[1], { github: { event_name, ref } }),
        latestExpected,
        `latest on ${event_name}/${ref}`,
      );
    }

    // The semver entries need no gate of their own: metadata-action reads them
    // only from a tag ref and returns early otherwise. Everything else that
    // publishes must be gated, so that a stray unconditional `latest` line (or
    // any other tag a push could re-point) fails here. Only the sha entry and
    // the two semver ones may be unconditional.
    assert.deepEqual(
      [...enables.entries()].filter(([, expression]) => expression === 'true').map(([key]) => key).sort(),
      [
        'type=semver,pattern={{major}}.{{minor}}',
        'type=semver,pattern={{version}}',
        'type=sha,prefix=sha-',
      ],
      'every tag entry except the semver and sha ones must be gated',
    );
    assert.equal([...enables.keys()].filter((key) => key.includes('latest')).length, 1, 'exactly one entry may move latest');
    // And the build that pushes must consume those gated tags, not a literal.
    const publishing = (dockerPublish.jobs.docker.steps as { with?: Record<string, unknown> }[]).find(
      (step) => step.with?.push === true,
    );
    assert.equal(publishing?.with?.tags, '${{ steps.meta.outputs.tags }}');
  });

  it('keeps the triggers the ARCHITECTURE row promises', () => {
    const on = dockerPublish.on as { release?: { types?: string[] }; schedule?: { cron: string }[]; workflow_dispatch?: unknown };
    assert.deepEqual(on.release?.types, ['published']);
    assert.deepEqual(on.schedule, [{ cron: '19 2 * * *' }], 'one daily rebuild; a per-minute cron would queue a multi-arch build every minute');
    assert.ok('workflow_dispatch' in on, 'the repair path for a failed rebuild is a manual dispatch');
  });

  it('republishes on a push to main only when the image definition changes', () => {
    // `on.push` rather than a job-level `if:` -- docker-publish.yml publishes
    // no gate-required check, so the "never gate on a workflow's paths:"
    // convention (docs/solutions/conventions/…) does not apply here.
    const push = (dockerPublish as { on: { push?: { branches?: string[]; paths?: string[]; 'paths-ignore'?: string[] } } }).on.push;
    assert.ok(push, 'docker-publish.yml must trigger on push');
    assert.deepEqual(push.branches, ['main']);
    assert.equal(push['paths-ignore'], undefined);
    // Application changes are built before merge by Test's unit-built-output
    // job and reach the image through the daily cron; a push rebuild is only
    // for the files nothing else builds.
    assert.deepEqual(push.paths, ['docker/**', '.dockerignore', '.github/workflows/docker-publish.yml']);
    // Every repo file the Dockerfile COPYs by name must sit under a push path,
    // or a change to it waits for the cron.
    const dockerfile = read(resolve(root, 'docker/Dockerfile'));
    const copied = Array.from(dockerfile.matchAll(/^COPY\s+(?!--from)(?:--\S+\s+)*(.+?)\s+\S+$/gm))
      .flatMap((match) => match[1].split(/\s+/))
      .filter((source) => source !== '.');
    assert.ok(copied.length > 0, 'the Dockerfile must still COPY its configs from docker/');
    for (const source of copied) assert.match(source, /^docker\//, `${source} is COPYed into the image but outside docker/**`);
    const testWorkflow = read(resolve(workflowsDir, 'test.yml'));
    assert.match(testWorkflow, /\n {2}unit-built-output:\n/, 'the pre-merge build that covers application changes');
  });

  it('keeps everything that is not main out of the pending slot main rebuilds evict', () => {
    // One pending run per group, and a newer run evicts it. Right for main,
    // where the newest run builds the newest commit; wrong for anything else,
    // whose one shot at publishing (a release's version tags, a feature-branch
    // dispatch testing a Dockerfile change) no other run would take.
    const concurrency = dockerPublish.concurrency as { group: string; 'cancel-in-progress': boolean };
    assert.equal(concurrency['cancel-in-progress'], false, 'cancelling an in-progress push risks a half-published image');
    const group = (event_name: string, ref: string) =>
      evaluateExpression(concurrency.group.replace(/^\$\{\{(.+)\}\}$/s, '$1'), { github: { event_name, ref } });

    const main = group('push', 'refs/heads/main');
    assert.equal(group('schedule', 'refs/heads/main'), main);
    assert.equal(group('workflow_dispatch', 'refs/heads/main'), main);
    const release = group('release', 'refs/tags/v2.10.0');
    assert.notEqual(release, main, 'a release must not share main\'s pending slot');
    assert.equal(group('workflow_dispatch', 'refs/tags/v2.10.0'), release, 'a tag repair dispatch serializes with that tag\'s release');
    assert.notEqual(group('release', 'refs/tags/v2.10.1'), release);
    // Keying on "is this main" rather than "is this a tag" (CodeRabbit,
    // #7808): an earlier version keyed only on `refs/tags/`, so a dispatch
    // against a feature branch -- a supported repair/test path per the tags
    // block above -- still fell into main's group and could evict a pending
    // main rebuild.
    const featureBranch = group('workflow_dispatch', 'refs/heads/some-feature');
    assert.notEqual(featureBranch, main, 'a feature-branch dispatch must not share main\'s pending slot either');
  });

  it('leaves `latest` to the explicit raw entry rather than metadata-action\'s latest=auto', () => {
    const metaStep = dockerPublish.jobs.docker.steps.find((step: { id?: string }) => step.id === 'meta');
    // `latest=auto` is the default and appends `latest` whenever a semver tag
    // resolves, which would put it on any tag ref -- a pre-release included --
    // behind the back of the raw entry above.
    assert.match(String(metaStep.with.flavor ?? ''), /latest=false/);
  });

  it('smoke-tests the image before it is pushed, and caps the unattended job', () => {
    const job = dockerPublish.jobs.docker;
    assert.equal(typeof job['timeout-minutes'], 'number', 'the docker job must cap its own runtime');

    const steps = job.steps as { name?: string; with?: Record<string, unknown> }[];
    const loadIndex = steps.findIndex((step) => step.with?.load === true);
    const pushIndex = steps.findIndex((step) => step.with?.push === true);
    assert.ok(loadIndex >= 0, 'a build with load: true must exist for the smoke test to run the image');
    assert.ok(pushIndex >= 0, 'the publishing build must remain');
    assert.ok(loadIndex < pushIndex, 'the image must be smoke-tested before it is pushed, not after');

    const smoke = steps.slice(loadIndex + 1, pushIndex).map((step) => String((step as { run?: string }).run ?? '')).join('\n');
    assert.match(smoke, /docker run/, 'the smoke step must actually run the image');
    // The requested paths are the gate, so read the loop the way the live cache
    // sweep test reads its probe list: a path quietly dropped from here stops
    // being checked while the step still looks like it verifies the image.
    const pathLoop = smoke.match(/for path in ([^;]+); do/);
    assert.ok(pathLoop, 'the smoke step must enumerate the paths it requests');
    // `/` proves nginx resolved its index (dashboard.html) rather than that a
    // file is non-empty -- the assertion docker/Dockerfile cannot make. `/pro`
    // is a live route that 404s if the pro build did not survive the copy.
    assert.deepEqual(pathLoop[1].trim().split(/\s+/), ['/', '/pro/']);
    assert.match(smoke, /expected 200/, 'a non-200 must fail the job, not just print');
    // The empty-body guard must be scoped to the loop's `$path`, not hardcoded
    // to `/` alone (#8503 review, CodeRabbit) -- otherwise a 200-with-empty
    // response from `/pro/` would pass silently while `/` alone stayed
    // covered.
    assert.match(smoke, /returned 200 with an empty body/, 'a 200 with no body must also fail the job');
    const loopBody = smoke.slice(smoke.indexOf('for path in'));
    assert.match(
      loopBody,
      /elif \[ -z "\$\(curl -fsS "http:\/\/127\.0\.0\.1:8080\$\{path\}"\)" \]/,
      'the empty-body check must read $path, not a hardcoded route',
    );

    // Wiring: nothing may skip, soften or redirect the two builds and the gate
    // between them, and the gate must run the very image the first build loaded.
    const smokeStep = steps.slice(loadIndex + 1, pushIndex).find((step) => String((step as { run?: string }).run ?? '').includes('docker run')) as
      { run: string; if?: string; 'continue-on-error'?: unknown } | undefined;
    assert.ok(smokeStep, 'the smoke step must sit between the two builds');
    for (const step of [steps[loadIndex], smokeStep, steps[pushIndex]] as { if?: string; 'continue-on-error'?: unknown }[]) {
      assert.equal(step.if, undefined, 'no condition may skip a gate, or the build it guards');
      assert.equal(step['continue-on-error'], undefined, 'a failed gate must fail the job');
    }
    assert.equal(steps[loadIndex].with?.file, 'docker/Dockerfile');
    assert.equal(steps[pushIndex].with?.file, 'docker/Dockerfile');
    assert.ok(smokeStep.run.includes(String(steps[loadIndex].with?.tags)), 'the gate must run the image the first build loaded');
  });

  it('fails the smoke step, and so the push, when the image does not serve its routes', () => {
    // Execute the real step against fake docker and curl, because the property
    // that matters is its exit status: a green step here is what lets a broken
    // image reach `latest`, and matching the text of the script proves nothing
    // about that. The scenarios are the ones the step exists to catch.
    const steps = dockerPublish.jobs.docker.steps as { run?: string; with?: Record<string, unknown> }[];
    const smoke = steps.find((step) => String(step.run ?? '').includes('docker run'));
    assert.ok(smoke?.run, 'docker-publish.yml must keep the smoke step');

    const workDir = mkdtempSync(resolve(tmpdir(), 'wm-smoke-'));
    try {
      const callLog = resolve(workDir, 'calls');
      const fake = (name: string, body: string) => writeFileSync(resolve(workDir, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
      fake('docker', `echo "docker $*" >> "${callLog}"
case "$1" in
  run) echo fake-container-id ;;
  logs) echo "nginx: fake log line" ;;
esac`);
      // sleep is a no-op so the 30-try readiness loop does not take 30 seconds.
      fake('sleep', 'exit 0');
      // curl answers per SCENARIO: -w asks for the status code, -o names a file
      // (nothing is written there), and -f turns a status of 400 or more into 22.
      fake('curl', `url="\${@:$#}"
path="\${url#http://127.0.0.1:8080}"
mode=body; out=stdout; prev=""
for arg in "$@"; do
  [ "$arg" = "-w" ] && mode=code
  [ "$prev" = "-o" ] && out="$arg"
  prev="$arg"
done
[ "$SCENARIO" = "down" ] && exit 7
code=200; body="<html>ok</html>"
[ "$SCENARIO" = "pro-404" ] && [ "$path" = "/pro/" ] && { code=404; body="not found"; }
[ "$SCENARIO" = "pro-empty" ] && [ "$path" = "/pro/" ] && body=""
[ "$SCENARIO" = "root-empty" ] && [ "$path" = "/" ] && body=""
if [ "$mode" = code ]; then printf '%s' "$code"; exit 0; fi
if [ "$code" -ge 400 ]; then exit 22; fi
[ "$out" = stdout ] && printf '%s' "$body"
exit 0`);

      const run = (scenario: string) =>
        spawnSync('bash', ['-c', smoke.run as string], {
          env: { PATH: `${workDir}:${process.env.PATH}`, SCENARIO: scenario },
          encoding: 'utf8',
        });

      assert.equal(run('ok').status, 0, 'a healthy image must pass the gate');
      assert.match(readFileSync(callLog, 'utf8'), /docker rm -f/, 'the container must be removed whatever the outcome');
      for (const [scenario, why] of [
        ['pro-404', '/pro/ answering 404 is the regression docker/Dockerfile cannot see'],
        ['pro-empty', '/pro/ answering 200 with no body is not a working page'],
        ['root-empty', '/ answering 200 with no body is not a working page'],
        ['down', 'a server that never comes up must not pass'],
      ]) {
        assert.notEqual(run(scenario).status, 0, `${scenario}: ${why}`);
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('alarms when an unattended rebuild of main fails, because nothing else watches it', () => {
    // A separate job, not a same-job `if: failure()` step (CodeRabbit,
    // #7808): the build job's own 45-minute timeout ends it `cancelled`, not
    // `failed`, so `failure()` stays false and a step gated on it inside that
    // same job would never run for exactly the failure mode the timeout
    // exists to guard against. `needs:` plus `always()` observes the result
    // from outside the job, where a timeout is visible too.
    const reportJob = dockerPublish.jobs['report-failure'] as {
      needs?: string;
      if?: string;
      permissions?: Record<string, string>;
      steps: { run?: string }[];
    };
    assert.ok(reportJob, 'a failed unattended rebuild must report somewhere durable');
    assert.equal(reportJob.needs, 'docker');
    // Without a status function GitHub wraps the condition in `success() &&`,
    // which skips this job exactly when the build job failed or timed out.
    assert.match(String(reportJob.if), /\balways\(\)/, 'the alarm job must not be gated on the build job succeeding');
    assert.equal(dockerPublish.jobs.docker.permissions.issues, undefined, 'the build job itself no longer needs to open issues');
    assert.equal(reportJob.permissions?.issues, 'write');

    const fires = (event_name: string, result: string, repository = 'koala73/worldmonitor') =>
      evaluateExpression(String(reportJob.if), {
        always: () => true,
        github: { event_name, repository },
        needs: { docker: { result } },
      });
    // A push run's failure lands after the PR merged, and a cron run's
    // overnight, where nobody is looking.
    for (const event_name of ['push', 'schedule']) {
      assert.equal(fires(event_name, 'failure'), true, `${event_name} + failure must alarm`);
      assert.equal(fires(event_name, 'cancelled'), true, `${event_name} + a timeout (cancelled) must alarm too`);
      assert.equal(fires(event_name, 'success'), false);
    }
    // A release or manual dispatch has a human watching the run.
    assert.equal(fires('workflow_dispatch', 'failure'), false);
    assert.equal(fires('release', 'failure'), false);
    // A fork's own cron never runs here (the build job is skipped for it too),
    // so the alarm must not open issues in a fork either.
    assert.equal(fires('schedule', 'failure', 'someone/worldmonitor'), false);

    const alarm = reportJob.steps.find((step) => String(step.run ?? '').includes('gh issue create'));
    assert.ok(alarm, 'the report job must keep its issue-filing step');
    assert.match(String(alarm.run), /gh issue create/);
    assert.match(String(alarm.run), /gh issue comment/, 'a repeat failure must not open a duplicate issue');
  });

  it('gives the failure report the repository gh needs, because that job has no checkout', () => {
    // The report job has no checkout, so gh has no git remote to read the
    // repository from and stops at "not a git repository" unless GH_REPO (or
    // --repo) names it. The step used to sit in the build job, whose checkout
    // hid that, and the regex assertions above never run it. Execute the real
    // step against a fake gh that fails the way gh does without a repository.
    const reportJob = dockerPublish.jobs['report-failure'] as {
      steps: { run?: string; env?: Record<string, string> }[];
    };
    const report = reportJob.steps.find((step) => String(step.run ?? '').includes('gh issue create'));
    assert.ok(report?.run && report.env, 'the report job must keep its issue-filing step');
    assert.ok(
      !reportJob.steps.some((step) => String((step as { uses?: string }).uses ?? '').startsWith('actions/checkout')),
      'the report job is meant to stay checkout-free; if that changes, this test and GH_REPO can go',
    );

    const env = stepEnvironment(report, {
      github: {
        repository: 'koala73/worldmonitor',
        server_url: 'https://github.com',
        run_id: '123456',
        token: 'token',
      },
    });

    const workDir = mkdtempSync(resolve(tmpdir(), 'wm-report-'));
    try {
      const callLog = resolve(workDir, 'calls');
      writeFileSync(
        resolve(workDir, 'gh'),
        `#!/bin/bash
echo "$*" >> "${callLog}"
if [ -z "\${GH_REPO:-}" ] && [[ "$*" != *--repo* ]]; then
  echo "fatal: not a git repository (or any of the parent directories): .git" >&2
  exit 1
fi
if [ "$1 $2" = "issue list" ]; then printf '%s' "\${FAKE_EXISTING_ISSUE:-}"; fi
`,
        { mode: 0o755 },
      );
      const runReport = (existingIssue: string) => {
        writeFileSync(callLog, '');
        execFileSync('bash', ['-c', report.run as string], {
          cwd: workDir,
          env: {
            ...env,
            PATH: `${workDir}:${process.env.PATH}`,
            GITHUB_EVENT_NAME: 'push',
            GITHUB_SHA: 'abc1234',
            FAKE_EXISTING_ISSUE: existingIssue,
          },
          stdio: 'pipe',
        });
        return readFileSync(callLog, 'utf8');
      };

      const first = runReport('');
      assert.match(first, /^issue create --title Docker rebuild of main failed --body /m, 'the first failure opens the tracking issue');
      assert.doesNotMatch(first, /issue comment/);
      const repeat = runReport('42');
      assert.match(repeat, /^issue comment 42 --body /m, 'a repeat failure comments on the open issue');
      assert.doesNotMatch(repeat, /issue create/, 'a repeat failure must not open a duplicate');
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('keeps the auto-merge workflow inside the trust envelope its header argues from', () => {
    // The header's safety argument: a fork's token stays read-only under
    // `pull_request` (never pull_request_target, which would hand a fork PR this
    // job's write token), the grant sits on the job and not the workflow,
    // nothing checks out the pull request's code, and arming has no plain-merge
    // fallback, which would merge without waiting for the Deploy Gate.
    const triggers = typeof autoMerge.on === 'string' ? [autoMerge.on] : Object.keys(autoMerge.on);
    assert.deepEqual(triggers, ['pull_request']);
    assert.deepEqual(autoMerge.permissions, {}, 'the workflow level stays default-deny');
    const job = autoMerge.jobs['auto-merge'] as { permissions: Record<string, string>; steps: { uses?: string; run?: string }[] };
    assert.deepEqual(job.permissions, { contents: 'write', 'pull-requests': 'write' });
    assert.ok(
      !job.steps.some((step) => String(step.uses ?? '').startsWith('actions/checkout')),
      'nothing may check out the pull request',
    );
    for (const step of job.steps) {
      const code = String(step.run ?? '')
        .split('\n')
        .filter((line) => !line.trim().startsWith('#'))
        .join('\n');
      for (const merge of code.matchAll(/gh pr merge[^\n]*/g)) {
        assert.match(merge[0], /--auto|--disable-auto/, `no plain merge: ${merge[0]}`);
      }
    }
  });

  it('arms Dependabot auto-merge only for a trusted, grouped, minor or patch action bump', () => {
    const job = autoMerge.jobs['auto-merge'];
    const enable = (job.steps as { name?: string; if?: string }[]).find(
      (step) => step.name === 'Enable auto-merge',
    );
    assert.ok(enable?.if, 'dependabot-auto-merge.yml must keep a guarded Enable auto-merge step');

    const evaluate = (overrides: Partial<typeof autoMergeRunBase>) =>
      evaluateExpression(enable.if as string, autoMergeRunContext(overrides));

    // Arming is bound to the head the guards vetted, so a run that lost a race
    // with a newer push -- or a re-run of an old one -- cannot arm a later head.
    assert.match(String((enable as { run?: string }).run), /gh pr merge --auto --squash --match-head-commit "\$HEAD_SHA"/);
    assert.equal(
      (enable as { env?: Record<string, string> }).env?.HEAD_SHA,
      '${{ github.event.pull_request.head.sha }}',
    );

    assert.equal(evaluate({}), true, 'a trusted grouped patch bump is the whole point');
    assert.equal(evaluate({ updateType: 'version-update:semver-minor' }), true);
    // Each of these is a guard whose removal would widen the automation.
    assert.equal(evaluate({ updateType: 'version-update:semver-major' }), false, 'a major must wait for a human');
    assert.equal(evaluate({ ecosystem: 'docker' }), false, 'base-image bumps are what the push-triggered rebuild publishes');
    assert.equal(evaluate({ ecosystem: 'npm' }), false);
    assert.equal(evaluate({ group: '' }), false, 'an ungrouped or advisory action PR is out of scope');
    assert.equal(evaluate({ trusted: 'false' }), false, 'an untrusted publisher keeps the human merge click');
    assert.equal(evaluate({ actor: 'a-maintainer' }), false, 'a human push must not ride in on the bot\'s arming');
  });

  it('cancels a superseded auto-merge run instead of racing its disarm step', () => {
    // Without this, two `synchronize` runs for the same PR can execute
    // concurrently. The disarm step only checks whether auto-merge IS armed,
    // not which commit armed it, so a slow run evaluating a stale commit can
    // finish after a faster run for the qualifying newer commit and disarm
    // what that run just correctly armed (CodeRabbit, #7808). Cancelling the
    // older run outright removes the race: it is grouped per PR, not per
    // workflow, so it cannot evict a run for a different Dependabot PR.
    const concurrency = autoMerge.concurrency as { group: string; 'cancel-in-progress': boolean };
    assert.ok(concurrency, 'concurrent synchronize runs for one PR must not race');
    assert.equal(concurrency['cancel-in-progress'], true, 'a stale run must not survive to reach its disarm step');
    // The context carries a run id and a head SHA as well, so a key that grew
    // either one would change between two runs of the same PR instead of
    // comparing equal on `undefined` (CodeRabbit, #9676).
    const group = (number: number, run: { id: number; head: string }) =>
      evaluateExpression(concurrency.group.replace(/^\$\{\{(.+)\}\}$/s, '$1'), {
        github: { run_id: run.id, sha: run.head, event: { pull_request: { number, head: { sha: run.head } } } },
      });
    assert.notEqual(group(101, { id: 1, head: 'aaa' }), group(102, { id: 1, head: 'aaa' }), 'PRs must not share a slot and evict each other');
    assert.equal(
      group(101, { id: 1, head: 'aaa' }),
      group(101, { id: 2, head: 'bbb' }),
      'two pushes to the same PR must share one slot, or the older run is never cancelled',
    );
  });

  it('disarms auto-merge whenever the commit under review does not qualify', () => {
    const job = autoMerge.jobs['auto-merge'];
    // The JOB is gated on the author, which stays dependabot[bot] for the life
    // of the PR -- that is what lets a human's push reach the disarm step
    // instead of skipping the workflow and leaving a stale arming in place.
    assert.match(String(job.if), /github\.event\.pull_request\.user\.login == 'dependabot\[bot\]'/);
    assert.equal(
      evaluateExpression(String(job.if), {
        github: { event: { pull_request: { user: { login: 'dependabot[bot]' } } } },
      }),
      true,
    );
    // ...and only on that author: widening it would let any PR reach the
    // arming steps.
    for (const login of ['a-maintainer', 'dependabot-preview[bot]', 'renovate[bot]']) {
      assert.equal(
        evaluateExpression(String(job.if), { github: { event: { pull_request: { user: { login } } } } }),
        false,
        `${login} is not Dependabot`,
      );
    }

    const steps = job.steps as { name?: string; if?: string; run?: string }[];
    const disarm = steps.find((step) => String(step.run ?? '').includes('--disable-auto'));
    const enable = steps.find((step) => step.name === 'Enable auto-merge');
    assert.ok(disarm, 'a disqualified commit must revoke a previous arming, not merely skip renewing it');
    assert.ok(enable?.if);
    // Without a status function GitHub wraps the condition in `success() &&`,
    // so the step would be skipped when the metadata or publisher step failed,
    // leaving the earlier arming on a commit that no longer qualifies.
    assert.match(String(disarm.if), /!cancelled\(\)/, 'the disarm step must still run after a failed guard step');
    assert.equal(namesStatusFunction(enable.if), false, 'the enable step must keep the implicit success() gate');
    const disarms = (overrides: Partial<typeof autoMergeRunBase>) =>
      evaluateExpression(String(disarm.if), autoMergeRunContext(overrides));
    const arms = (overrides: Partial<typeof autoMergeRunBase>) =>
      evaluateExpression(String(enable.if), autoMergeRunContext(overrides));

    // A human's push: the metadata steps are skipped, so their outputs are empty.
    const humanPush = { actor: 'a-maintainer', ecosystem: '', group: '', updateType: '', trusted: '' };
    // Dependabot refreshing its own group PR keeps the actor, so an actor check
    // alone would leave the earlier arming on a group that now carries a major
    // or an untrusted action.
    for (const [label, overrides] of [
      ['a human push', humanPush],
      ['Dependabot adding a major to the group', { updateType: 'version-update:semver-major' }],
      ['Dependabot adding an untrusted action', { trusted: 'false' }],
      ['a guard step that failed and wrote nothing', { trusted: '' }],
    ] as [string, Partial<typeof autoMergeRunBase>][]) {
      assert.equal(disarms(overrides), true, `${label} must disarm`);
    }
    // Every run ends armed or disarmed, never neither and never both.
    for (const overrides of [{}, { updateType: 'version-update:semver-minor' }, humanPush, { group: '' }, { ecosystem: 'docker' }]) {
      assert.equal(disarms(overrides), !arms(overrides), JSON.stringify(overrides));
    }
    assert.match(String(disarm.run), /retry gh pr merge --disable-auto/, 'a transient API failure must not leave a stale arming');
  });

  it('leaves a newer run\'s arming alone when a stale disarm run reaches the API late', () => {
    // cancel-in-progress removes most of the race, but GitHub does not
    // guarantee event ordering (CodeRabbit, citing GitHub's own docs): a
    // disqualified run for an old commit can still execute this step after a
    // newer, qualifying run has already armed for a different head.
    // `--match-head-commit` gives the enable call an atomic guard against
    // exactly this; `--disable-auto` has none, so the script checks by hand.
    // Executes the real step against a fake `gh` rather than evaluating the
    // `if:` expression, because the guard this covers is bash logic inside
    // the step, not a step condition, and takes its environment from the
    // step's own `env:` block, so a wrong mapping there (HEAD_SHA read from
    // `github.sha`, which is the merge commit, never the PR head) fails here.
    const disarm = (autoMerge.jobs['auto-merge'].steps as { name?: string; run?: string; env?: Record<string, string> }[]).find(
      (step) => step.name === 'Disarm auto-merge when this commit does not qualify',
    );
    assert.ok(disarm?.run, 'dependabot-auto-merge.yml must keep the disarm step');

    const workDir = mkdtempSync(resolve(tmpdir(), 'wm-disarm-'));
    try {
      const callLog = resolve(workDir, 'calls');
      const ghPath = resolve(workDir, 'gh');
      // Answers both `gh pr view` shapes the step queries, and records every
      // invocation so the test can assert whether --disable-auto ran.
      writeFileSync(
        ghPath,
        `#!/bin/bash
echo "$*" >> "${callLog}"
if [[ "$*" == *"--json autoMergeRequest"* ]]; then
  [ "$FAKE_PROBE_FAIL" = yes ] && exit 1
  [ "$FAKE_ARMED" = yes ] && echo '{"state":"ENABLED"}'
elif [[ "$*" == *"--json headRefOid"* ]]; then
  [ "$FAKE_HEAD_FAIL" = yes ] && exit 1
  echo "$FAKE_CURRENT_HEAD"
elif [[ "$*" == *"--disable-auto"* ]]; then
  [ "$FAKE_DISABLE_FAIL" = yes ] && exit 1
fi
exit 0
`,
        { mode: 0o755 },
      );

      const runDisarm = ({
        eventHead,
        liveHead,
        armed = true,
        probeFail = false,
        headFail = false,
        disableFail = false,
      }: {
        eventHead: string;
        liveHead: string;
        armed?: boolean;
        probeFail?: boolean;
        headFail?: boolean;
        disableFail?: boolean;
      }) => {
        writeFileSync(callLog, '');
        const env = stepEnvironment(disarm, {
          github: { event: { pull_request: { html_url: 'https://github.com/koala73/worldmonitor/pull/1', head: { sha: eventHead } } }, sha: 'merge-commit-sha' },
          secrets: { GITHUB_TOKEN: 'token' },
        });
        execFileSync('bash', ['-c', disarm.run as string], {
          env: {
            ...env,
            PATH: `${workDir}:${process.env.PATH}`,
            FAKE_CURRENT_HEAD: liveHead,
            FAKE_ARMED: armed ? 'yes' : 'no',
            FAKE_PROBE_FAIL: probeFail ? 'yes' : 'no',
            FAKE_HEAD_FAIL: headFail ? 'yes' : 'no',
            FAKE_DISABLE_FAIL: disableFail ? 'yes' : 'no',
            // The step retries a failing call with a growing sleep; the test
            // must not wait it out.
            RETRY_BASE_DELAY: '0',
            GITHUB_ACTOR: 'a-maintainer',
          },
          stdio: 'pipe',
        });
        return readFileSync(callLog, 'utf8');
      };

      // This run's own head is still the PR's live head: disarm for real.
      assert.match(runDisarm({ eventHead: 'abc123', liveHead: 'abc123' }), /--disable-auto/, 'a genuinely stale run must still disarm');
      // A newer run already moved the head before this stale run reached the
      // API: it must not disarm what the newer run may have just armed.
      assert.doesNotMatch(
        runDisarm({ eventHead: 'abc123', liveHead: 'def456' }),
        /--disable-auto/,
        'a run racing behind a newer head must leave the decision to the run evaluating that head',
      );
      // Nothing armed, nothing to revoke.
      assert.doesNotMatch(
        runDisarm({ eventHead: 'abc123', liveHead: 'abc123', armed: false }),
        /--disable-auto/,
        'an unarmed PR must not be touched',
      );
      // Failing to LOOK must not mean failing to ACT (CodeRabbit, #9676): when
      // the state or head probe errors out, the step still tries to disarm,
      // because aborting would leave a possible arming in place.
      assert.match(
        runDisarm({ eventHead: 'abc123', liveHead: 'abc123', probeFail: true }),
        /--disable-auto/,
        'an unreadable auto-merge state must still attempt the disable',
      );
      assert.match(
        runDisarm({ eventHead: 'abc123', liveHead: 'def456', headFail: true }),
        /--disable-auto/,
        'an unreadable head must disarm rather than guess that a newer run owns the decision',
      );
      // And a disable that cannot be done stays loud: the step goes red.
      assert.throws(
        () => runDisarm({ eventHead: 'abc123', liveHead: 'abc123', disableFail: true }),
        /Command failed/,
        'a failed disable must fail the step',
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('classifies bumped actions against the trusted publishers', () => {
    const publisher = (autoMerge.jobs['auto-merge'].steps as { id?: string; run?: string }[]).find(
      (step) => step.id === 'publisher',
    );
    assert.ok(publisher?.run, 'dependabot-auto-merge.yml must keep the publisher step');
    // Execute the real script: the Enable test above only feeds it a literal.
    const outputDir = mkdtempSync(resolve(tmpdir(), 'wm-publisher-'));
    try {
      const trustedFor = (dependencyNames: string) => {
        const outputFile = resolve(outputDir, 'output');
        writeFileSync(outputFile, '');
        execFileSync('bash', ['-c', publisher.run as string], {
          env: { PATH: process.env.PATH, DEPENDENCY_NAMES: dependencyNames, GITHUB_OUTPUT: outputFile },
          stdio: 'pipe',
        });
        return readFileSync(outputFile, 'utf8').trim();
      };
      assert.equal(trustedFor('actions/checkout, github/codeql-action,docker/build-push-action'), 'trusted=true');
      assert.equal(trustedFor('actions/checkout, tauri-apps/tauri-action'), 'trusted=false', 'one untrusted action withholds the group');
      assert.equal(trustedFor('actions-rs/toolchain'), 'trusted=false', 'a look-alike org is not a trusted org');
      assert.equal(trustedFor(''), 'trusted=false', 'no names reported must not read as all trusted');
      // The list is comma-separated; a name must not be able to hide behind a
      // trusted neighbour when the separator is missing a space, or a prefix
      // that merely starts like a trusted org.
      assert.equal(trustedFor('actions/checkout,tauri-apps/tauri-action'), 'trusted=false', 'no space after the comma');
      assert.equal(trustedFor(' actions/checkout , docker/build-push-action '), 'trusted=true', 'stray spaces around names');
      for (const lookAlike of ['githubnext-fork/x', 'github-evil/x', 'docker-practice/x', 'dockerhub/x']) {
        assert.equal(trustedFor(lookAlike), 'trusted=false', `${lookAlike} is not a trusted org`);
      }
    } finally {
      rmSync(outputDir, { recursive: true, force: true });
    }
  });

  it('keeps the auto-merge group predicate in step with the group dependabot.yml defines', () => {
    const enable = (autoMerge.jobs['auto-merge'].steps as { name?: string; if?: string }[]).find(
      (step) => step.name === 'Enable auto-merge',
    );
    const expected = String(enable?.if).match(/dependency-group'\] == '([^']+)'/)
      ?? String(enable?.if).match(/dependency-group == '([^']+)'/);
    assert.ok(expected, 'the Enable auto-merge condition must name the group it trusts');

    const actions = (dependabotConfig.updates as { 'package-ecosystem': string; groups?: Record<string, unknown> }[])
      .find((entry) => entry['package-ecosystem'] === 'github-actions');
    assert.ok(actions?.groups, 'the github-actions ecosystem must define a group');
    // Renaming the group in dependabot.yml without editing the workflow does not
    // fail anything at runtime -- auto-merge just silently stops arming, which
    // looks exactly like a quiet week.
    // CodeQL's init and analyze must move together (tests/codeql-workflow.test.mjs),
    // so that group exists beside the trusted one. It must stay a different group:
    // the workflow arms only the group it names, which is what keeps a CodeQL bump
    // with a human.
    assert.notEqual(expected[1], 'codeql', 'the CodeQL group must not be the auto-merged one');
    assert.deepEqual(Object.keys(actions.groups).sort(), ['codeql', expected[1]].sort());
    // The same silence follows from a group that no longer carries the bumps:
    // version updates only (a security-updates group never reaches the
    // dependency-group output the workflow reads) and every action in it.
    const group = (actions.groups as Record<string, { 'applies-to'?: string; patterns?: string[]; 'exclude-patterns'?: string[] }>)[expected[1]];
    assert.equal(group['applies-to'], 'version-updates');
    assert.deepEqual(group.patterns, ['*']);
    // ...except CodeQL's, which would otherwise match both groups and leave the
    // choice to Dependabot's group order.
    assert.deepEqual(group['exclude-patterns'], ['github/codeql-action/*']);
  });

  it('keeps update-types off the github-actions group so major bumps still get proposed', () => {
    const actions = (dependabotConfig.updates as { 'package-ecosystem': string; groups?: Record<string, Record<string, unknown>> }[])
      .find((entry) => entry['package-ecosystem'] === 'github-actions');
    // By name, not by position: the ecosystem also carries the `codeql` group,
    // and the first entry is whichever group the file happens to list first.
    const group = actions?.groups?.['github-actions'];
    assert.ok(group, 'the github-actions ecosystem must define a `github-actions` group');
    // dependabot-core's DependencyGroup#contains? never reads update-types, so a
    // group filtered on minor/patch still marks every matching action handled
    // once it has an open PR -- and the majors it excluded then get no PR from
    // either path (dependabot/dependabot-core#14202). The minor/patch guarantee
    // belongs to dependabot-auto-merge.yml, which the tests above pin.
    assert.equal(
      group['update-types'],
      undefined,
      'filtering this group on update-types suppresses action majors entirely; gate them in dependabot-auto-merge.yml instead',
    );
  });

  it('keeps every Dockerfile directory, and the major holds, in the one docker entry', () => {
    const docker = (dependabotConfig.updates as {
      'package-ecosystem': string;
      directories?: string[];
      ignore?: { 'dependency-name': string; 'update-types'?: string[] }[];
      groups?: Record<string, Record<string, unknown>>;
    }[]).filter((entry) => entry['package-ecosystem'] === 'docker');
    // Three entries were folded into one; a directory dropped in that fold
    // silently stops getting base bumps.
    assert.equal(docker.length, 1);
    // Derived from the Dockerfiles that exist, so a new one in a new directory
    // is flagged here instead of silently never getting a base bump.
    const dockerfileDirectories = [...new Set(collectDockerfiles().map((file) => (dirname(file) === '.' ? '/' : `/${dirname(file)}`)))].sort();
    assert.deepEqual([...(docker[0].directories ?? [])].sort(), dockerfileDirectories);
    // A Node or Postgres major is a deliberate migration, never a grouped
    // base-image refresh.
    for (const name of ['node', 'postgres']) {
      const rule = docker[0].ignore?.find((entry) => entry['dependency-name'] === name);
      assert.deepEqual(rule?.['update-types'], ['version-update:semver-major'], `${name} majors must stay ignored`);
    }
    // Digest-only bumps (the common case) carry no semver update type, so a
    // filter would leave them ungrouped.
    const dockerGroups = Object.values(docker[0].groups ?? {});
    assert.ok(dockerGroups.length > 0, 'the docker entry must keep its group');
    for (const group of dockerGroups) {
      assert.equal(group['update-types'], undefined);
    }
  });
});

describe('scheduled workflows run only in the upstream repository', () => {
  // A public repo's forks inherit every cron. Forks that enable Actions then
  // probe production on our schedule: one day of MCP smoke traffic came from
  // ~1,600 runner IPs against ~17 upstream runs. Push, PR and manual runs in
  // forks stay allowed; only the fork's own schedule is skipped.
  const FORK_GUARD = "github.event_name != 'schedule' || github.repository == 'koala73/worldmonitor'";

  it('every job in a scheduled workflow carries the fork guard', () => {
    const missing: string[] = [];
    for (const name of readdirSync(workflowsDir).filter((n) => n.endsWith('.yml') || n.endsWith('.yaml'))) {
      const workflow = YAML.parse(read(resolve(workflowsDir, name)));
      const on = workflow.on ?? workflow[true as unknown as string];
      if (!on || typeof on !== 'object' || !('schedule' in on)) continue;
      for (const [jobId, job] of Object.entries(workflow.jobs as Record<string, { if?: unknown }>)) {
        if (!String(job.if ?? '').includes(FORK_GUARD)) missing.push(`${name}#${jobId}`);
      }
    }
    assert.deepEqual(missing, [], `add \`(${FORK_GUARD})\` to the job-level if of: ${missing.join(', ')}`);
  });

  it('skips only a fork\'s own scheduled run', () => {
    const cases: Array<[string, string, boolean]> = [
      ['schedule', 'koala73/worldmonitor', true],
      ['schedule', 'someone/worldmonitor', false],
      ['push', 'someone/worldmonitor', true],
      ['pull_request', 'someone/worldmonitor', true],
      ['workflow_dispatch', 'someone/worldmonitor', true],
    ];
    for (const [event_name, repository, expected] of cases) {
      assert.equal(runInNewContext(FORK_GUARD, { github: { event_name, repository } }), expected, `${event_name} in ${repository}`);
    }
  });
});

// The strict WebMCP smoke (61-81s) ran after the /pro gates in one job, so the
// job took ~200s, as long as the slowest unit shard. More workers did not help:
// the smoke is CPU-bound on the Vite dev server and Chrome, and 4 workers
// failed a test (bench run 40097331565). Running the two halves on separate
// runners removes the gates from the WebMCP path. Both halves build /pro: the
// legacy-API WebMCP tests load /pro/welcome.html.
describe('variant-smoke-pro-webmcp runs the /pro gates and the WebMCP smoke on separate runners', () => {
  const job = YAML.parse(testWorkflow).jobs['variant-smoke-pro-webmcp'];
  const steps: Array<{ name?: string; id?: string; run?: string; if?: string; parallel?: unknown[] }> = job.steps;
  const flat = steps.flatMap((step) => (step.parallel as typeof steps | undefined) ?? [step]);

  it('splits the job into webmcp, pro-gates and the two MCP Apps view parts', () => {
    // webmcp first: it is the longer part, so it should take a runner first.
    assert.deepEqual(job.strategy.matrix.part, ['webmcp', 'pro-gates', 'plugin-news', 'plugin-views']);
    assert.equal(job.strategy['fail-fast'], false, 'a red half must not cancel the other half\'s evidence');
  });

  it('builds /pro in the webmcp and pro-gates parts and runs each suite in exactly one', () => {
    const installPro = flat.find((step) => (step as { uses?: string }).uses === './.github/actions/install-pro-deps');
    assert.ok(installPro, 'the job must restore/install /pro dependencies via the shared action');
    assert.equal(installPro.if, "${{ !startsWith(matrix.part, 'plugin-') }}");
    const build = flat.find((step) => step.run === 'npm --prefix pro-test run build');
    assert.ok(build, 'the job must build /pro');
    assert.ok(flat.indexOf(installPro) < flat.indexOf(build), 'install-pro-deps must run before the /pro build');
    // The legacy WebMCP tests load /pro/welcome.html; the MCP Apps view parts never read /pro.
    assert.equal(build.if, "${{ !startsWith(matrix.part, 'plugin-') }}");
    const partOf = (script: string) => {
      const step = flat.find((s) => s.run === `npm run ${script}`);
      assert.ok(step, `the job must run npm run ${script}`);
      return step.if;
    };
    assert.equal(partOf('test:e2e:webmcp'), "matrix.part == 'webmcp'");
    assert.equal(partOf('test:e2e:prehydration'), "matrix.part == 'pro-gates'");
    assert.equal(partOf('test:e2e:pro-gates'), "matrix.part == 'pro-gates'");
    const plugin = flat.find((step) => step.id === 'plugin');
    assert.equal(plugin?.run, 'npm run test:e2e:${{ matrix.part }}');
    assert.equal(plugin?.if, "startsWith(matrix.part, 'plugin-')");
  });

  it('runs every MCP Apps view spec in exactly one plugin part, on freshly built views', () => {
    // No job ran these specs before, so #10494 broke 31 of them and still merged green.
    const specs = readdirSync(resolve(root, 'e2e')).filter((name) => /^plugin-.*\.spec\.ts$/.test(name)).map((name) => `e2e/${name}`);
    assert.ok(specs.length > 0);
    const parts = (job.strategy.matrix.part as string[]).filter((part) => part.startsWith('plugin-'));
    const pluginViews = shellArgvTokens(packageScripts['test:e2e:plugin-views']);
    assert.ok(pluginViews.includes('e2e/mcp-market-built.spec.ts'));
    assert.ok(pluginViews.includes('WM_E2E_PLUGIN_BUILT=1'));
    const covered = parts.flatMap((part) => {
      const script = packageScripts[`test:e2e:${part}`];
      assert.ok(script, `package.json must define test:e2e:${part}`);
      assert.match(script, /^npm run build:plugin && /, `test:e2e:${part} must build dist/plugin before the specs read it`);
      return script.match(/e2e\/plugin-[\w-]+\.spec\.ts/g) ?? [];
    });
    assert.deepEqual([...covered].sort(), [...specs].sort(), 'each e2e/plugin-*.spec.ts must run in exactly one plugin part');
  });

  it('restores pro-test/node_modules via install-pro-deps instead of setup-node npm download cache', () => {
    const setup = flat.find((step) => (step as { uses?: string }).uses?.startsWith('actions/setup-node@')) as
      { with: Record<string, string> } | undefined;
    assert.equal(setup?.with.cache, undefined);
    const proAction = YAML.parse(read(resolve(root, '.github/actions/install-pro-deps/action.yml')));
    const proSteps = proAction.runs.steps;
    const restore = proSteps.find((s: { id?: string }) => s.id === 'pro-deps');
    const install = proSteps.find((s: { run?: string }) => s.run === 'npm --prefix pro-test ci --prefer-offline');
    const save = proSteps.find((s: { uses?: string }) => s.uses?.startsWith('actions/cache/save@'));
    assert.ok(restore && install && save, 'install-pro-deps must restore, install on miss, and save pro-test/node_modules');
    assert.equal(restore.with.path, 'pro-test/node_modules');
    assert.equal(install.env?.npm_config_allow_scripts, '');
    assert.equal(install.if, "steps.pro-deps.outputs.cache-hit != 'true'");
    assert.equal(save.if, "steps.pro-deps.outputs.cache-hit != 'true'");
    assert.equal(save.with.path, 'pro-test/node_modules');
    assert.equal(save.with.key, '${{ steps.pro-deps.outputs.cache-primary-key }}');
    for (const input of ['pro-test/package.json', 'pro-test/package-lock.json', 'pro-test/.npmrc', '.npmrc', 'vendor/**']) {
      assert.ok(restore.with.key.includes(`'${input}'`), `install-pro-deps key must hash ${input}`);
    }
  });

  it('runs the /pro browser gates in one Playwright run', () => {
    // Each Playwright run starts the Vite dev server and Chrome (~3.5s), and
    // the gates used to run one after another.
    const specs = [
      'e2e/pro-critical-css-cls.spec.ts',
      'e2e/pro-enterprise-hero.spec.ts',
      'e2e/pro-mobile-overflow.spec.ts',
      'e2e/pro-hero-lcp.spec.ts',
      'e2e/pro-pricing-anchor.spec.ts',
      'e2e/pro-pricing-cta-reach.spec.ts',
      'e2e/pro-pricing-price-fit.spec.ts',
      'e2e/panel-gate-analytics.spec.ts',
      'e2e/welcome-nav-fit.spec.ts',
    ];
    const script = packageScripts['test:e2e:pro-gates'] ?? '';
    assert.match(script, /^cross-env VITE_VARIANT=full playwright test /);
    assert.match(script, / --project=chromium$/);
    assert.deepEqual(script.match(/e2e\/[\w-]+\.spec\.ts/g), specs);
    for (const spec of specs) assert.ok(existsSync(resolve(root, spec)), `${spec} must exist`);
    for (const single of ['pro-cls', 'pro-overflow', 'pro-lcp', 'pro-anchor']) {
      assert.ok(!flat.some((step) => step.run?.includes(`test:e2e:${single}`)), `test:e2e:${single} must run via test:e2e:pro-gates`);
    }
  });
});

describe('Rust toolchain pin', () => {
  it('every dtolnay/rust-toolchain step installs the same exact release', () => {
    const workflowDir = resolve(root, '.github/workflows');
    const pins: { file: string; toolchain: unknown }[] = [];
    for (const file of readdirSync(workflowDir).filter((f) => /\.ya?ml$/.test(f))) {
      const workflow = YAML.parse(read(resolve(workflowDir, file))) as { jobs?: Record<string, { steps?: { uses?: string; with?: Record<string, unknown> }[] }> };
      for (const job of Object.values(workflow.jobs ?? {})) {
        for (const step of job.steps ?? []) {
          if (step.uses?.startsWith('dtolnay/rust-toolchain@')) pins.push({ file, toolchain: step.with?.toolchain });
        }
      }
    }
    for (const file of ['build-desktop.yml', 'test.yml', 'test-linux-app.yml']) {
      assert.ok(pins.some((pin) => pin.file === file), `${file} must install Rust with dtolnay/rust-toolchain`);
    }
    for (const { file, toolchain } of pins) {
      assert.match(String(toolchain), /^\d+\.\d+\.\d+$/, `${file} must pin an exact Rust release, not a channel like stable`);
    }
    assert.equal(new Set(pins.map((pin) => String(pin.toolchain))).size, 1, 'release and test builds must compile with one Rust release');
  });
});

describe('evidence uploads never decide a test verdict', () => {
  // Run 43094414605: every Playwright test in three smoke shards passed, then
  // each job went red because the artifact service answered CreateArtifact
  // with an HTML page. An upload carries evidence for a human, so its outage
  // must not turn a passing job red. When the tests fail, their own step
  // already fails the job. The screenshot gallery is the chrome-gallery job's
  // product rather than evidence for another step, so losing it stays red.
  const deliverables = new Set(['chrome-gallery: Upload screenshot gallery']);
  type UploadStep = { name?: string; uses?: string; 'continue-on-error'?: unknown; parallel?: UploadStep[] };
  const uploadsIn = (file: string) => {
    const workflow = YAML.parse(read(resolve(workflowsDir, file))) as {
      jobs: Record<string, { steps?: UploadStep[] }>;
    };
    // `parallel:` groups nest steps; an upload inside one must not escape.
    const expand = (steps: UploadStep[]): UploadStep[] => steps.flatMap((step) => [step, ...expand(step.parallel ?? [])]);
    return Object.entries(workflow.jobs).flatMap(([job, { steps = [] }]) =>
      expand(steps)
        .filter((step) => step.uses?.startsWith('actions/upload-artifact@'))
        .map((step) => ({ id: `${job}: ${step.name ?? step.uses}`, step })),
    );
  };

  for (const file of ['test.yml', 'e2e-visual.yml']) {
    it(`${file}: every evidence upload continues on error`, () => {
      const uploads = uploadsIn(file);
      assert.ok(uploads.length > 0, `${file} must still upload test evidence`);
      const strict = uploads
        .filter(({ id, step }) => !deliverables.has(id) && step['continue-on-error'] !== true)
        .map(({ id }) => id);
      assert.deepEqual(strict, [], 'an upload outage would fail a job whose tests passed');
    });
  }

  it('the screenshot gallery upload stays strict', () => {
    const gallery = uploadsIn('e2e-visual.yml').filter(({ id }) => deliverables.has(id));
    assert.equal(gallery.length, deliverables.size, 'the chrome-gallery job must still upload its gallery');
    for (const { id, step } of gallery) {
      assert.equal(step['continue-on-error'], undefined, `${id} is the job's product; losing it must fail the job`);
    }
  });
});

describe('desktop release build heap', () => {
  // Run 47837818509 (v2.11.11): `vite build` inside `npm run build:desktop`
  // died at Node's default ~1.7 GB heap on the macOS-ARM64 runner, twice,
  // while the other four legs built. Every Tauri build step must raise it.
  it('raises the Node heap on every Tauri build step', () => {
    const workflow = YAML.parse(desktopBuildWorkflow);
    const steps = Object.values(workflow.jobs as Record<string, { steps?: Array<Record<string, any>> }>)
      .flatMap((job) => job.steps ?? [])
      .filter((step) => String(step.uses ?? '').startsWith('tauri-apps/tauri-action'));
    assert.ok(steps.length >= 2, 'expected the signed and unsigned Tauri build steps');
    for (const step of steps) {
      const heap = /--max-old-space-size=(\d+)/.exec(String(step.env?.NODE_OPTIONS ?? ''));
      assert.ok(heap, `${step.name} must set NODE_OPTIONS=--max-old-space-size`);
      assert.ok(Number(heap[1]) >= 4096, `${step.name} heap must be at least 4096 MB`);
    }
  });
});

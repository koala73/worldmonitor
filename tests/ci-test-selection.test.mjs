import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { parse } from 'yaml';

const root = resolve(import.meta.dirname, '..');
const workflow = parse(readFileSync(join(root, '.github/workflows/test.yml'), 'utf8'));

test('docs-only PRs and pushes retain the internal-link gate when unit shards skip', () => {
  for (const event of ['pull_request', 'push']) {
    const result = classify(['docs/data-sources.mdx', 'docs/zh/data-sources.mdx'], { event });
    assert.equal(result.code, 'false');
  }
  const job = workflow.jobs['docs-stats'];
  assert.equal(job.if, undefined);
  assert.equal(job.needs, undefined);
  const steps = job.steps.flatMap((step) => step.parallel ?? [step]);
  assert.ok(steps.some((step) => step.uses === './.github/actions/fetch-full-history'),
    'docs page dates need the full history');
  const installIndex = job.steps.findIndex((step) => (step.parallel ?? [step]).some((s) => s.uses === './.github/actions/install-root-deps'));
  const linkIndex = job.steps.findIndex((step) => step.run === 'node --import tsx --test tests/internal-link-redirects.test.mjs');
  assert.ok(installIndex >= 0 && linkIndex > installIndex, 'the always-on docs job must run the link suite after installing dependencies');
  assert.equal(job.steps[linkIndex].if, undefined);
  assert.equal(job.steps[linkIndex]['continue-on-error'], undefined);
  assert.equal(job['continue-on-error'], undefined);
});

const DECIDED_MAIN_RUNS = [{ id: 98, head_sha: 'before', conclusion: 'success' }];

function classify(files, {
  event = 'pull_request', count = files.length, fail = false, moved = false,
  mainRuns = DECIDED_MAIN_RUNS, compareStatus = 'ahead', calls = [],
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-test-selection-'));
  try {
    const entries = files.map((file) => typeof file === 'string' ? { filename: file } : file);
    writeFileSync(join(dir, 'pr.json'), JSON.stringify({ head: { sha: moved ? 'changed' : 'head' }, base: { sha: 'base' }, changed_files: count }));
    writeFileSync(join(dir, 'files.json'), JSON.stringify([entries]));
    writeFileSync(join(dir, 'compare.json'), JSON.stringify({ status: compareStatus, files: entries }));
    writeFileSync(join(dir, 'runs.json'), JSON.stringify({ workflow_runs: mainRuns }));
    writeFileSync(join(dir, 'calls'), '');
    writeFileSync(join(dir, 'output'), '');
    writeFileSync(join(dir, 'gh'), fail ? '#!/bin/sh\nexit 1\n' : `#!/bin/sh
echo "$2" >> "$FIXTURE/calls"
case "$2" in
  */actions/workflows/test.yml/runs*) cat "$FIXTURE/runs.json" ;;
  */compare/*) cat "$FIXTURE/compare.json" ;;
  */files) cat "$FIXTURE/files.json" ;;
  *) cat "$FIXTURE/pr.json" ;;
esac
`, { mode: 0o755 });
    const values = {
      'github.event_name': event, 'github.event.before': 'before', 'github.repository': 'owner/repo',
      'github.sha': 'sha', 'github.event.number': '1', 'github.run_id': '99',
      'github.event.pull_request.head.sha': 'head', 'github.event.pull_request.base.sha': 'base',
    };
    const script = workflow.jobs.changes.steps.find((step) => step.id === 'diff').run.replace(/\$\{\{ ([^}]+) \}\}/g, (_, name) => {
      assert.ok(Object.hasOwn(values, name), `unknown workflow expression ${name}`);
      return values[name];
    });
    const result = spawnSync('bash', ['-euo', 'pipefail', '-c', script], {
      cwd: root, encoding: 'utf8', timeout: 10_000,
      env: { ...process.env, FIXTURE: dir, PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: join(dir, 'output') },
    });
    assert.equal(result.status, 0, result.stderr);
    calls.push(...readFileSync(join(dir, 'calls'), 'utf8').split('\n').filter(Boolean));
    return Object.fromEntries(readFileSync(join(dir, 'output'), 'utf8').trim().split('\n').map((line) => line.split('=')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('Railway-only changes retain unit proof and intentionally skip the browser', () => {
  const files = [
    '.github/workflows/railway-registry-sync.yml', 'scripts/audit-railway-watch-paths.mjs',
    'scripts/run-railway-registry-sync.mjs', 'scripts/railway-services.json',
    'tests/railway-registry-sync-cli.test.mjs', 'tests/railway-registry-sync-runner.test.mjs',
    'tests/railway-registry-sync-workflow.test.mjs', 'docs/solutions/example.md',
  ];
  for (const event of ['pull_request', 'push']) {
    const result = classify(files, { event });
    assert.equal(result.code, 'true');
    assert.equal(result.browser, 'false');
  }
  assert.equal(workflow.jobs['variant-smoke-shards'].if, "needs.changes.outputs.browser == 'true'");
  assert.equal(workflow.jobs['variant-smoke-pro-webmcp'].if, "needs.changes.outputs.browser == 'true'");
  assert.deepEqual(
    workflow.jobs['variant-smoke-full'].needs,
    ['changes', 'variant-smoke-shards', 'variant-smoke-pro-webmcp'],
  );
  assert.equal(workflow.jobs['variant-smoke-full'].if, 'always()');
});

test('runtime, browser harness, assets, build inputs and unknown paths run the browser', () => {
  for (const file of [
    'src/app/App.ts', 'api/bootstrap.js', 'server/gateway.ts', 'shared/runtime.ts',
    'public/ai-search.md', 'pro-test/src/App.tsx', 'e2e/bootstrap-request-budget.spec.ts',
    'tests/map-harness.html', 'tests/fixtures/example.json', 'scripts/generate-product-config.mjs',
    'scripts/new-helper.mjs', 'package.json', 'package-lock.json', 'playwright.config.ts',
    '.github/workflows/test.yml', 'unknown/new-runtime.ts', '-n',
  ]) assert.equal(classify([file]).browser, 'true', file);
});

test('renames use both names and deletions still select their gates', () => {
  for (const event of ['pull_request', 'push']) {
    for (const file of [
      { filename: 'docs/archived.md', previous_filename: 'src/app/App.ts', status: 'renamed' },
      { filename: 'api/bootstrap.js', status: 'removed' },
    ]) {
      const result = classify([file], { event });
      assert.equal(result.code, 'true');
      assert.equal(result.browser, 'true');
    }
  }
});

test('unusable, incomplete and moved diff metadata runs every Test job', () => {
  for (const [files, options] of [
    [[], {}], [['docs/readme.md'], { fail: true }], [['docs/readme.md'], { moved: true }],
    [['docs/readme.md'], { count: 2 }], [['docs/readme.md'], { count: 3001 }],
    [['docs/line\nbreak.md'], {}], [[{}], {}],
    [Array.from({ length: 300 }, (_, i) => `docs/${i}.md`), { event: 'push' }],
  ]) {
    // push_base names the diffed-from commit, not a path selection.
    const { push_base: _base, ...result } = classify(files, options);
    assert.ok(Object.values(result).every((value) => value === 'true'), JSON.stringify({ files: files.slice(0, 2), options, result }));
    // durations_key is the unit shards' cache lookup, not a path selection.
    assert.equal(Object.keys(result).length, Object.keys(workflow.jobs.changes.outputs).filter((key) => !['durations_key', 'push_base'].includes(key)).length);
  }
});

// A newer main push cancels the main run in progress, so `before` may have no
// verdict. A code commit cancelled by a docs-only one must still be tested.
test('a main push diffs from the newest successful main Test run, past cancelled and red ones', () => {
  const calls = [];
  const mainRuns = [
    { id: 99, head_sha: 'sha', conclusion: null },
    { id: 97, head_sha: 'before', conclusion: 'cancelled' },
    { id: 96, head_sha: 'red', conclusion: 'failure' },
    { id: 95, head_sha: 'decided', conclusion: 'success' },
  ];
  // The fixture's file list stands for decided...sha, which includes the
  // cancelled and red commits' code changes.
  const result = classify(['docs/readme.md', 'src/app/App.ts'], { event: 'push', mainRuns, calls });
  assert.ok(calls.includes('repos/owner/repo/compare/decided...sha'), calls.join('\n'));
  // Verdict reuse compares this base with the push parent.
  assert.equal(result.push_base, 'decided');
  assert.equal(result.code, 'true');
  assert.equal(result.browser, 'true');
});

test('verdict reuse gets the decided base; the cutover gate keeps the push parent', () => {
  // The cutover check validates one transition (cutover.fromKey must equal
  // the base's key), so an older base would reject a valid cutover that
  // follows a red commit which already repointed the probe.
  const step = workflow.jobs['unit-built-output'].steps.find((item) => item.name === 'Enforce health-probe cutovers');
  assert.equal(step.env.PUSH_BEFORE, '${{ github.event.before }}');
  const reuse = workflow.jobs.changes.steps.find((item) => item.id === 'reuse');
  assert.equal(reuse.env.PUSH_BASE, '${{ steps.diff.outputs.push_base }}');
});

test('a main push with no successful Test run, or one it does not descend from, runs every Test job', () => {
  for (const options of [
    { mainRuns: [] },
    { mainRuns: [{ id: 97, head_sha: 'before', conclusion: 'cancelled' }] },
    { mainRuns: [{ id: 96, head_sha: 'before', conclusion: 'failure' }] },
    { mainRuns: [{ id: 99, head_sha: 'sha', conclusion: 'success' }] },
    { compareStatus: 'diverged' },
  ]) {
    const result = classify(['docs/readme.md'], { event: 'push', ...options });
    assert.ok(Object.values(result).every((value) => value === 'true'), JSON.stringify({ options, result }));
    // Without a successful base, verdict reuse is refused (see its suite).
    assert.equal(result.push_base, undefined);
  }
});

test('src-tauri node suites are code, so unit and sidecar run on their own PRs', () => {
  // tests/package-test-command-paths.test.mjs polices src-tauri/ suites from
  // inside unit, and sidecar runs them; both are gated on `code`, which the
  // src-tauri exclusion below would otherwise leave false (#7772).
  // Every extension the guard discovers must classify as code, or a suite in
  // that extension is exactly the unowned file the guard cannot see.
  for (const extension of ['mjs', 'mts', 'cjs', 'js', 'ts', 'tsx']) {
    assert.equal(classify([`src-tauri/open-url-safety.test.${extension}`]).code, 'true', extension);
  }
  for (const event of ['pull_request', 'push']) {
    assert.equal(classify(['src-tauri/open-url-safety.test.mjs'], { event }).code, 'true', event);
    assert.equal(classify([
      { filename: 'src-tauri/open-url-policy.test.mjs', previous_filename: 'src-tauri/open-url-safety.test.mjs', status: 'renamed' },
    ], { event }).code, 'true', `${event}: rename`);
    assert.equal(classify(['src-tauri/src/main.rs'], { event }).code, 'false', `${event}: desktop-rust owns Rust sources`);
  }
});

test('resilience-validation-smoke runs only for validation changes that skip unit', () => {
  const job = workflow.jobs['resilience-validation-smoke'];
  const runs = (outputs) => runInNewContext(job.if, { needs: { changes: { outputs } } }, { timeout: 1000 });
  const validationDoc = 'docs/methodology/country-resilience-index/validation/benchmark.md';
  for (const event of ['pull_request', 'push']) {
    const docsOnly = classify([validationDoc], { event });
    assert.equal(docsOnly.validation, 'true');
    assert.equal(docsOnly.code, 'false');
    assert.equal(runs(docsOnly), true, `${event}: unit is skipped, so this job is the only run of the validation suite`);
    const withCode = classify([validationDoc, 'scripts/_bundle-runner.mjs'], { event });
    assert.equal(withCode.validation, 'true');
    assert.equal(withCode.code, 'true');
    assert.equal(runs(withCode), false, `${event}: unit already runs the same files inside test:data`);
  }
});

test('required unit aggregate rejects failed, cancelled and unexpected skips', () => {
  const aggregate = workflow.jobs.unit;
  assert.deepEqual(aggregate.needs, ['changes', 'unit-shards', 'unit-built-output']);
  assert.equal(aggregate.if, 'always()');
  const shards = workflow.jobs['unit-shards'];
  assert.deepEqual(shards.strategy.matrix.shard, [1, 2, 3, 4, 5]);
  assert.equal(shards.strategy['fail-fast'], false);
  // Both halves of the data inventory run under the same change selection;
  // a built-output job gated differently would skip its suites on a code PR.
  assert.equal(workflow.jobs['unit-built-output'].if, shards.if);
  // The denominator must equal the matrix length: a matrix of three passing
  // --shard=n/2 would run shard 3 as 3/2, which the runner rejects, while a
  // matrix of two passing n/3 would silently never run the third of the
  // inventory.
  const shardCount = shards.strategy.matrix.shard.length;
  const shardTests = shards.steps.find((step) => step.run?.includes('npm run test:data'));
  assert.match(
    shardTests.run,
    new RegExp(`--built-output=exclude --shard=\\$\\{\\{ matrix.shard \\}\\}/${shardCount} --concurrency=4`),
  );
  // Shards have no build, so the marker is what turns a misplaced guarded
  // suite into a failure rather than a skip.
  assert.equal(shardTests.env?.WM_EXPECT_BUILT_OUTPUT, '1');
  // Expand `parallel:` groups so a build nested in one is still caught.
  const shardSteps = shards.steps.flatMap((step) => step.parallel ?? [step]);
  assert.equal(shardSteps.some((step) => /build:pro|vite build/.test(step.run ?? '')), false);
  const builtTests = workflow.jobs['unit-built-output'].steps.find((step) => step.run?.includes('npm run test:data'));
  assert.match(builtTests.run, /^WM_EXPECT_BUILT_OUTPUT=1 npm run test:data -- --built-output=only --concurrency=4 /);
  for (const changes of ['success', 'failure', 'cancelled', 'skipped']) {
    for (const code of ['true', 'false', '']) {
      for (const result of ['success', 'failure', 'cancelled', 'skipped']) {
        for (const built of ['success', 'failure', 'cancelled', 'skipped']) {
          const expected = changes === 'success' && (
            (code === 'true' && result === 'success' && built === 'success')
            || (code === 'false' && result === 'skipped' && built === 'skipped'));
          const run = spawnSync('bash', ['-euo', 'pipefail', '-c', aggregate.steps[0].run], {
            encoding: 'utf8',
            env: { ...process.env, CHANGES_RESULT: changes, CODE_CHANGED: code, SHARDS_RESULT: result, BUILT_OUTPUT_RESULT: built },
          });
          assert.equal(run.status === 0, expected, `${changes}/${code}/${result}/${built}`);
        }
      }
    }
  }
  assert.equal(aggregate.steps[0].env.BUILT_OUTPUT_RESULT, '${{ needs.unit-built-output.result }}');
});

test('required variant-smoke aggregate rejects failed, cancelled and unexpected skips', () => {
  const aggregate = workflow.jobs['variant-smoke-full'];
  const shards = workflow.jobs['variant-smoke-shards'];
  assert.deepEqual(aggregate.needs, ['changes', 'variant-smoke-shards', 'variant-smoke-pro-webmcp']);
  assert.equal(aggregate.if, 'always()');
  assert.deepEqual(aggregate.steps[0].env, {
    CHANGES_RESULT: '${{ needs.changes.result }}',
    BROWSER_CHANGED: '${{ needs.changes.outputs.browser }}',
    SHARDS_RESULT: '${{ needs.variant-smoke-shards.result }}',
    PRO_WEBMCP_RESULT: '${{ needs.variant-smoke-pro-webmcp.result }}',
  });
  assert.deepEqual(shards.strategy.matrix.shard, [1, 2]);
  assert.equal(shards.strategy['fail-fast'], false);
  assert.match(
    shards.steps.find((step) => step.run?.includes('npm run test:e2e:ci-smoke:')).run,
    /npm run test:e2e:ci-smoke:\$\{\{ matrix.shard \}\}/,
  );
  const truthTable = spawnSync('bash', ['-euo', 'pipefail', '-c', [
    'aggregate_check() {',
    aggregate.steps[0].run,
    '}',
    'for changes in success failure cancelled skipped; do',
    '  for browser in true false empty; do',
    '    for shards in success failure cancelled skipped; do',
    '      for tail in success failure cancelled skipped; do',
    '        if (',
    '          export CHANGES_RESULT="$changes"',
    '          export BROWSER_CHANGED="${browser#empty}"',
    '          export SHARDS_RESULT="$shards"',
    '          export PRO_WEBMCP_RESULT="$tail"',
    '          aggregate_check',
    '        ) >/dev/null 2>&1; then passed=true; else passed=false; fi',
    '        printf "%s/%s/%s/%s=%s\\n" "$changes" "${browser#empty}" "$shards" "$tail" "$passed"',
    '      done',
    '    done',
    '  done',
    'done',
  ].join('\n')], { encoding: 'utf8' });
  assert.equal(truthTable.status, 0, truthTable.stderr);
  const actual = new Map(
    truthTable.stdout.trim().split('\n').map((line) => {
      const separator = line.lastIndexOf('=');
      return [line.slice(0, separator), line.slice(separator + 1) === 'true'];
    }),
  );
  for (const changes of ['success', 'failure', 'cancelled', 'skipped']) {
    for (const browser of ['true', 'false', '']) {
      for (const shardsResult of ['success', 'failure', 'cancelled', 'skipped']) {
        for (const tailResult of ['success', 'failure', 'cancelled', 'skipped']) {
          const expected = changes === 'success' && (
            (browser === 'true' && shardsResult === 'success' && tailResult === 'success')
            || (browser === 'false' && shardsResult === 'skipped' && tailResult === 'skipped')
          );
          assert.equal(
            actual.get(`${changes}/${browser}/${shardsResult}/${tailResult}`),
            expected,
            `${changes}/${browser}/${shardsResult}/${tailResult}`,
          );
        }
      }
    }
  }
});

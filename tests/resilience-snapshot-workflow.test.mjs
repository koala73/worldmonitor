import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { it } from 'node:test';
import { parse } from 'yaml';

const workflow = parse(readFileSync(new URL('../.github/workflows/resilience-snapshot-refresh.yml', import.meta.url), 'utf8'));
const step = (name) => workflow.jobs.refresh.steps.find((entry) => entry.name === name);

function execute(name, { policy = '', existingPr = '', existingBranch = false, armable = 'true' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wm-snapshot-workflow-'));
  try {
    const gh = join(root, 'gh');
    const git = join(root, 'git');
    writeFileSync(gh, `#!/bin/bash
printf '%s\\n' "$*" >> "$CALLS"
if [[ "$*" == 'pr list '* ]]; then printf '%s' "$EXISTING_PR"; exit 0; fi
if [[ "$*" == 'pr create '* ]]; then
  if [[ -n "$POLICY_ERROR" ]]; then printf '%s\\n' "$POLICY_ERROR" >&2; exit 1; fi
  printf '%s\\n' 'https://github.com/fixture/repo/pull/1'; exit 0
fi
if [[ "$*" == 'pr view '* ]]; then printf '%s' "$EXISTING_PR_ARMABLE"; exit 0; fi
if [[ "$*" == 'pr merge '* ]]; then exit 0; fi
exit 2
`);
    writeFileSync(git, `#!/bin/bash
printf '%s\\n' "$*" >> "$CALLS"
case "$1" in
  ls-remote) [[ "$EXISTING_BRANCH" == true ]]; exit $? ;;
  fetch) exit 0 ;;
  diff) printf '%s\\n' 'diff --git a/snapshot.json b/snapshot.json'; exit 0 ;;
  *) exit 2 ;;
esac
`);
    chmodSync(gh, 0o755);
    chmodSync(git, 0o755);
    for (const name of ['output', 'summary', 'calls']) writeFileSync(join(root, name), '');
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', step(name).run], {
      cwd: root, encoding: 'utf8', timeout: 10_000,
      env: {
        PATH: `${root}:${process.env.PATH}`, RUNNER_TEMP: root,
        GITHUB_OUTPUT: join(root, 'output'), GITHUB_STEP_SUMMARY: join(root, 'summary'),
        GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'fixture/repo',
        BRANCH_NAME: 'automation/resilience-snapshot-2026-09', CALLS: join(root, 'calls'),
        POLICY_ERROR: policy, EXISTING_PR: existingPr, EXISTING_BRANCH: String(existingBranch),
        EXISTING_PR_ARMABLE: armable,
      },
    });
    return {
      ...result,
      output: readFileSync(join(root, 'output'), 'utf8'),
      summary: readFileSync(join(root, 'summary'), 'utf8'),
      calls: readFileSync(join(root, 'calls'), 'utf8'),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

it('hands off a reviewable patch when repository policy blocks bot PR creation', () => {
  const result = execute('Open the monthly snapshot PR', { policy: 'GraphQL: GitHub Actions is not permitted to create or approve pull requests (createPullRequest)' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.output, /manual=true/);
  assert.match(result.summary, /Maintainer action required/);
  assert.match(result.summary, /compare\/main\.\.\.automation\/resilience-snapshot-2026-09/);
  assert.match(result.calls, /diff --binary/);
  assert.doesNotMatch(result.calls, /pr merge/);
  const upload = step('Retain the monthly snapshot handoff');
  assert.match(upload.if, /steps\.delivery\.outputs\.manual == 'true'/);
  assert.match(upload.with.path, /resilience-snapshot\.patch/);
  assert.equal(upload.with['if-no-files-found'], 'error');
});

it('records normal PR delivery and keeps unexpected failures fatal', () => {
  const success = execute('Open the monthly snapshot PR');
  assert.equal(success.status, 0, success.stderr);
  assert.match(success.summary, /https:\/\/github.com\/fixture\/repo\/pull\/1/);
  assert.doesNotMatch(success.output, /manual=true/);
  assert.match(success.calls, /pr merge --auto --squash https:\/\/github\.com\/fixture\/repo\/pull\/1/);
  const failed = execute('Open the monthly snapshot PR', { policy: 'Bad credentials' });
  assert.notEqual(failed.status, 0);
  assert.doesNotMatch(failed.output, /manual=true/);
});

it('reuses a branch without recapturing, and skips a month already represented by a PR', () => {
  const branch = execute('Reconcile the monthly review branch', { existingBranch: true });
  assert.equal(branch.status, 0, branch.stderr);
  assert.match(branch.output, /skip=true/);
  assert.doesNotMatch(branch.calls, /pr create/);
  assert.doesNotMatch(branch.output, /existing_pr=true/);
  const pr = execute('Reconcile the monthly review branch', { existingPr: '42' });
  assert.equal(pr.status, 0, pr.stderr);
  assert.match(pr.output, /existing_pr=true/);
  assert.match(pr.calls, /pr merge --auto --squash 42/, 'a rerun re-arms auto-merge on an open PR');
  const merged = execute('Reconcile the monthly review branch', { existingPr: '42', armable: 'false' });
  assert.equal(merged.status, 0, merged.stderr);
  assert.doesNotMatch(merged.calls, /pr merge/, 'a merged, closed or draft PR is left alone');
  assert.match(step('Open the monthly snapshot PR').if, /steps\.reconcile\.outputs\.existing_pr != 'true'/);
});

// The refresh crons used to stage a hand-kept `git add` list. Each generator
// output added later had to be remembered in that list too, and when one was
// not, the bot committed a tree that differed from the one its tests had just
// passed: #11629 rebuilt pro-test/src/generated/copy-stats.json and left it
// unstaged, so docs-stats and the welcome prerender test went red on the PR.
// These run each commit step in a real repository and require that every
// tracked file the rebuild rewrote lands in the pushed branch.
const PULSE_WORKFLOW = parse(readFileSync(new URL('../.github/workflows/crawlable-pulse-refresh.yml', import.meta.url), 'utf8'));
const pulseStep = (name) => PULSE_WORKFLOW.jobs.refresh.steps.find((entry) => entry.name === name);

function runCommitStep(run, { tracked, rebuilt, created, branch, env = {} }) {
  const root = mkdtempSync(join(tmpdir(), 'wm-refresh-commit-'));
  const work = join(root, 'work');
  const bin = join(root, 'bin');
  const gitEnv = {
    ...process.env,
    HOME: root,
    GIT_CONFIG_GLOBAL: join(root, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.com',
    GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.com',
  };
  const git = (args, cwd = work) => {
    const result = spawnSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' });
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout;
  };
  const write = (path, text) => {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), text);
  };
  try {
    writeFileSync(join(root, 'gitconfig'), '[init]\n\tdefaultBranch = main\n');
    git(['init', '--bare', '--quiet', join(root, 'origin.git')], root);
    git(['clone', '--quiet', join(root, 'origin.git'), work], root);
    for (const path of tracked) write(path, 'last month\n');
    git(['add', '--all']);
    git(['commit', '--quiet', '-m', 'seed']);
    git(['push', '--quiet', 'origin', 'HEAD:main']);
    // The rebuild: rewrite some tracked outputs and create the new capture.
    for (const path of rebuilt) write(path, 'this month\n');
    for (const path of created) write(path, '{}\n');
    // Repository tooling the commit steps call is stubbed; git is real.
    mkdirSync(bin);
    for (const [name, body] of Object.entries({
      gh: `printf '%s\\n' 'https://github.com/fixture/repo/pull/1'`,
      npm: 'exit 0',
      node: 'exit 0',
    })) {
      writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    }
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', run], {
      cwd: work, encoding: 'utf8', timeout: 20_000,
      env: { ...gitEnv, PATH: `${bin}:${process.env.PATH}`, BRANCH_NAME: branch, ...env },
    });
    const pushed = spawnSync('git', ['ls-remote', '--heads', join(root, 'origin.git'), branch], { env: gitEnv, encoding: 'utf8' }).stdout.trim() !== '';
    const published = pushed
      ? git(['diff', '--name-only', 'origin/main', `origin/${branch}`]).split('\n').filter(Boolean).sort()
      : [];
    return { ...result, pushed, published, dirty: git(['status', '--porcelain']).trim() };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const today = () => new Date().toISOString().slice(0, 10);

it('monthly refresh commits every tracked file its rebuild rewrote, not a hand-kept list (#11629)', () => {
  const snapshot = `docs/snapshots/resilience-ranking-${today()}.json`;
  // What the 2026-12 rebuild rewrote (#11629 plus the two files its list
  // missed), and the slug map it rebuilds without a diff most months.
  const rebuilt = [
    'api/_product-catalog.generated.js',
    'blog-site/src/content/blog/country-instability-index-methodology-explained.md',
    'docs/about.mdx',
    'docs/methodology/country-resilience-index.mdx',
    'docs/platform-evaluation.mdx',
    'docs/zh/methodology/country-resilience-index.mdx',
    'index.html',
    'pro-test/src/generated/copy-stats.json',
    'pro-test/src/generated/depth-stats.json',
    'public/ai-search.md',
    'public/llms-full.txt',
    'public/llms.txt',
    'public/sitemap-main.xml',
    'public/sitemap.xml',
    'scripts/shared/product-catalog.generated.json',
    'scripts/shared/product-facts.generated.json',
    'shared/product-catalog.generated.json',
    'shared/product-facts.generated.json',
    'src/config/docs-page-dates.generated.ts',
    'src/config/variant-meta.ts',
  ];
  const result = runCommitStep(step('Commit the monthly snapshot').run, {
    tracked: [...rebuilt, 'api/_country-corpus-slugs.generated.js'],
    rebuilt,
    created: [snapshot],
    branch: 'automation/resilience-snapshot-2026-12',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.published, [...rebuilt, snapshot].sort());
  assert.equal(result.dirty, '', 'the rebuild left work the commit did not carry');
});

it('weekly pulse commits every tracked file its rebuild rewrote, not a hand-kept list', () => {
  const snapshot = `docs/snapshots/crawlable-live-pulse-${today()}.json`;
  // The pulse rebuild's outputs, plus public/ai-search.md standing in for an
  // output a future generator adds without anyone extending a list.
  const rebuilt = [
    'pro-test/index.html',
    'pro-test/src/generated/teasers.json',
    'pro-test/welcome.html',
    'public/ai-search.md',
    'public/home.md',
    'public/llms.txt',
    'public/sitemap-main.xml',
    'public/sitemap.xml',
  ];
  const result = runCommitStep(pulseStep('Open the weekly pulse PR').run, {
    tracked: [...rebuilt, 'public/llms-full.txt', 'api/_country-corpus-slugs.generated.js'],
    rebuilt,
    created: [snapshot],
    branch: 'automation/crawlable-live-pulse-2026-12-01',
    env: { VERIFY_OUTCOME: 'success', RUN_URL: 'https://github.com/fixture/repo/actions/runs/1' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.published, [...rebuilt, snapshot].sort());
  assert.equal(result.dirty, '', 'the rebuild left work the commit did not carry');
});

it('refuses to push when the rebuild created a file the commit would leave behind', () => {
  // `git add --update` stages tracked files only. A generator that starts
  // writing a new committed file must be staged by name, or the branch would
  // again differ from the tree the tests passed on.
  for (const [run, snapshot, branch, env] of [
    [step('Commit the monthly snapshot').run, `docs/snapshots/resilience-ranking-${today()}.json`, 'automation/resilience-snapshot-2026-12', {}],
    [pulseStep('Open the weekly pulse PR').run, `docs/snapshots/crawlable-live-pulse-${today()}.json`, 'automation/crawlable-live-pulse-2026-12-01', { VERIFY_OUTCOME: 'success' }],
  ]) {
    const result = runCommitStep(run, {
      tracked: ['public/sitemap.xml'],
      rebuilt: ['public/sitemap.xml'],
      created: [snapshot, 'public/new-derived-output.json'],
      branch,
      env,
    });
    assert.notEqual(result.status, 0, `${branch}: pushed with an unstaged new output`);
    assert.equal(result.pushed, false, `${branch}: the branch reached origin`);
    assert.match(result.stdout + result.stderr, /public\/new-derived-output\.json/);
  }
});

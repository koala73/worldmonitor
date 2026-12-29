import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workflowPath = resolve(root, '.github/workflows/proto-check.yml');
const workflowSource = readFileSync(workflowPath, 'utf8');
const deployGateScript = readFileSync(resolve(root, '.github/scripts/deploy-gate.sh'), 'utf8');
const contributing = readFileSync(resolve(root, 'CONTRIBUTING.md'), 'utf8');
const agentInstructions = readFileSync(resolve(root, 'AGENTS.md'), 'utf8');
const scorecardMirrorSource = readFileSync(
  resolve(root, 'scripts/generate-scorecard-edge-mirrors.mjs'),
  'utf8',
);
const scorecardMirrorPaths = [
  ...scorecardMirrorSource.matchAll(/['"](server\/worldmonitor\/scorecard\/v1\/_[-a-z]+\.ts)['"]/g),
].map((match) => match[1]);

type Step = {
  if?: string;
  name?: string;
  run?: string;
  uses?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
};

type Job = {
  if?: string;
  needs?: string[] | string;
  outputs?: Record<string, string>;
  permissions?: Record<string, string>;
  steps?: Step[];
  'timeout-minutes'?: number;
};

type Workflow = {
  concurrency?: Record<string, unknown>;
  env?: Record<string, string>;
  jobs?: Record<string, Job>;
  on?: {
    pull_request?: null | Record<string, unknown>;
    push?: null | { branches?: string[] };
  };
  permissions?: Record<string, string>;
};

const workflow = parseYaml(workflowSource) as Workflow;
const jobs = workflow.jobs ?? {};

function job(name: string): Job {
  const value = jobs[name];
  assert.ok(value, `proto-check.yml must define ${name}`);
  return value;
}

function stepByName(jobName: string, name: string): Step {
  const value = job(jobName).steps?.find((step) => step.name === name);
  assert.ok(value, `${jobName} must define step: ${name}`);
  return value;
}

type PullFile = {
  filename: string;
  previous_filename?: string;
  status?: string;
};

type ChangeClassifierOptions = {
  action?: string;
  actor?: string;
  baseSha?: string;
  changedFiles?: number;
  failAttempts?: number;
  failFilesAttempts?: number;
  headRepository?: string;
  headSha?: string;
  pullRequestAuthor?: string;
  repositoryOwner?: string;
};

function runChangeClassifier(
  files?: Array<string | PullFile> | Array<Array<string | PullFile>>,
  options: ChangeClassifierOptions = {},
) {
  const temp = mkdtempSync(join(tmpdir(), 'wm-proto-classifier-'));
  const fakeBin = join(temp, 'bin');
    const output = join(temp, 'output');
    const commands = join(temp, 'commands');
    const filesJson = join(temp, 'files.json');
    const metadataJson = join(temp, 'metadata.json');
  const classifier = stepByName('changes', 'Classify proto codegen paths');
  const eventHeadSha = '1111111111111111111111111111111111111111';
  const eventBaseSha = '2222222222222222222222222222222222222222';

  try {
    mkdirSync(fakeBin);
    writeFileSync(output, '');
    writeFileSync(commands, '');
    const pages = files
      ? (Array.isArray(files[0]) ? files : [files]).map((page) =>
          (page as Array<string | PullFile>).map((file) =>
            typeof file === 'string' ? { filename: file } : file,
          ),
        )
      : undefined;
    const returnedFileCount = pages?.reduce((count, page) => count + page.length, 0) ?? 0;
    const metadata = {
      changed_files: options.changedFiles ?? returnedFileCount,
      head: { sha: options.headSha ?? eventHeadSha },
      base: { sha: options.baseSha ?? eventBaseSha },
    };
    writeFileSync(filesJson, JSON.stringify(pages ?? []));
    writeFileSync(metadataJson, JSON.stringify(metadata));
    const failCountFile = join(temp, 'fail-count');
    const failFilesCountFile = join(temp, 'fail-files-count');
    writeFileSync(failCountFile, String(options.failAttempts ?? 0));
    writeFileSync(failFilesCountFile, String(options.failFilesAttempts ?? 0));
    writeFileSync(
      join(fakeBin, 'gh'),
      pages
        ? `#!/bin/sh
printf '%s\\n' "$*" >> '${commands}'
case "$*" in
  */files*)
    left=$(/bin/cat '${failFilesCountFile}')
    if [ "$left" -gt 0 ]; then
      printf '%s' "$(( left - 1 ))" > '${failFilesCountFile}'
      printf '[{"filename":"partial.proto"}'
      echo "gh: No server is currently available to service your request. (HTTP 503)" >&2
      exit 1
    fi
    /bin/cat '${filesJson}'
    ;;
  *)
    left=$(/bin/cat '${failCountFile}')
    if [ "$left" -gt 0 ]; then
      printf '%s' "$(( left - 1 ))" > '${failCountFile}'
      echo "gh: No server is currently available to service your request. (HTTP 503)" >&2
      exit 1
    fi
    /bin/cat '${metadataJson}'
    ;;
esac
`
        : '#!/bin/sh\nexit 73\n',
      { mode: 0o755 },
    );

    const { GH_API_RETRY_MAX_ATTEMPTS: _ignoredMaxAttempts, ...baseEnv } = process.env;
    const result = spawnSync('bash', ['-euo', 'pipefail', '-c', classifier.run ?? ''], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...baseEnv,
        ...workflow.env,
        EVENT_ACTION: options.action ?? 'opened',
        EVENT_ACTOR: options.actor ?? 'contributor',
        EVENT_BASE_SHA: eventBaseSha,
        EVENT_HEAD_REPOSITORY: options.headRepository ?? 'contributor/worldmonitor',
        EVENT_HEAD_SHA: eventHeadSha,
        GH_API_RETRY_DELAY_SECONDS: '0',
        GITHUB_OUTPUT: output,
        PATH: `${fakeBin}:${process.env.PATH}`,
        PR_AUTHOR: options.pullRequestAuthor ?? 'contributor',
        PR_NUMBER: '7397',
        REPOSITORY: 'koala73/worldmonitor',
        REPOSITORY_OWNER: options.repositoryOwner ?? 'koala73',
      },
    });

    return {
      output: readFileSync(output, 'utf8'),
      commands: readFileSync(commands, 'utf8'),
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function runAggregate(env: Record<string, string>) {
  const aggregate = stepByName('proto-freshness', 'Publish aggregate proto freshness result');
  return spawnSync('bash', ['-euo', 'pipefail', '-c', aggregate.run ?? ''], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

const gitLocalEnvVars = spawnSync('git', ['rev-parse', '--local-env-vars'], {
  encoding: 'utf8',
}).stdout.trim().split('\n').filter(Boolean);

function isolatedGitEnv() {
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  };
  for (const name of gitLocalEnvVars) delete env[name];
  return env;
}

function git(cwd: string, args: string[]) {
  return spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: isolatedGitEnv(),
  });
}

const poisonPathFixture = resolve(root, 'tests/fixtures/proto-codegen/write-fake-tool-path.sh');
const exactHeadStepName = 'Install plugins, generate, and judge exact-head freshness';
const mergeFreshnessStepName = 'Install plugins, generate, and verify merge-result freshness';

type GenerationMode =
  | 'clean'
  | 'generated-drift'
  | 'unexpected-staged'
  | 'unexpected-tracked'
  | 'unexpected-untracked';

function writeNoopMake(fakeBin: string, poisonDir?: string) {
  mkdirSync(fakeBin, { recursive: true });
  const poison = poisonDir
    ? `if [ "\${1:-}" = generate ]; then\n  '${poisonPathFixture}' '${poisonDir}'\nfi\n`
    : '';
  writeFileSync(join(fakeBin, 'make'), `#!/bin/sh\nset -eu\n${poison}exit 0\n`, { mode: 0o755 });
}

function assertCapturedToolBoundary(script: string) {
  const makeCapture = script.indexOf('MAKE_BIN=$(command -v make || true)');
  const gitCapture = script.indexOf('GIT_BIN=$(command -v git || true)');
  const firstMake = script.indexOf('"$MAKE_BIN" install-buf install-plugins');
  assert.ok(makeCapture >= 0, 'must capture make');
  assert.ok(gitCapture >= 0, 'must capture git');
  assert.ok(firstMake > makeCapture, 'must capture make before invoking it');
  assert.ok(firstMake > gitCapture, 'must capture git before invoking make');
  assert.match(script, /trusted make must resolve to an absolute path/);
  assert.match(script, /trusted git must resolve to an absolute path/);
  assert.match(script, /"\$MAKE_BIN" generate/);
  assert.doesNotMatch(script, /^[ \t]*(?:if ! )?make /m);
  assert.doesNotMatch(script, /^[ \t]*(?:if ! )?git /m);
}

function assertNoLaterValidatorSteps(steps: Step[] | undefined, combinedName: string) {
  const index = steps?.findIndex((step) => step.name === combinedName) ?? -1;
  assert.ok(index >= 0, `missing combined step ${combinedName}`);
  for (const step of steps?.slice(index + 1) ?? []) {
    assert.equal(
      step.run,
      undefined,
      `${step.name ?? step.uses} must not run after the captured verdict`,
    );
  }
}

function seedGeneratedRepo(repo: string, generatedPaths: string[]) {
  mkdirSync(repo);
  assert.equal(git(repo, ['init', '--quiet', '--initial-branch=generation']).status, 0);
  assert.equal(git(repo, ['config', 'user.email', 'fixture@example.invalid']).status, 0);
  assert.equal(git(repo, ['config', 'user.name', 'Fixture']).status, 0);

  for (const generatedPath of generatedPaths) {
    const fixturePath = generatedPath.endsWith('/')
      ? join(generatedPath, generatedPath.startsWith('docs/') ? 'fixture.yaml' : 'fixture.ts')
      : generatedPath;
    mkdirSync(dirname(join(repo, fixturePath)), { recursive: true });
    writeFileSync(join(repo, fixturePath), 'generated fixture\n');
  }
  mkdirSync(join(repo, 'src/components'), { recursive: true });
  writeFileSync(join(repo, 'src/components/Panel.ts'), 'export const panel = 1;\n');
  assert.equal(git(repo, ['add', '-A']).status, 0);
  assert.equal(git(repo, ['commit', '--quiet', '-m', 'base']).status, 0);
}

function runGenerationVerdict(
  mode: GenerationMode,
  ownerTrustedHead: boolean,
  options: { poison?: boolean } = {},
) {
  const temp = mkdtempSync(join(tmpdir(), 'wm-proto-generation-'));
  const repo = join(temp, 'repo');
  const fakeBin = join(temp, 'bin');
  const poisonDir = join(temp, 'poison');
  const output = join(temp, 'output');
  const githubPath = join(temp, 'github-path');
  const patch = join(temp, 'generated.patch');
  const generatedPaths = (workflow.env?.GENERATED_PATHS ?? '').split(/\s+/).filter(Boolean);
  const verdict = stepByName('internal-generate', exactHeadStepName);

  writeFileSync(output, '');
  writeFileSync(githubPath, '');
  writeNoopMake(fakeBin, options.poison ? poisonDir : undefined);
  seedGeneratedRepo(repo, generatedPaths);

  if (mode === 'generated-drift') {
    writeFileSync(join(repo, 'src/generated/fixture.ts'), 'generated fixture changed\n');
  } else if (mode === 'unexpected-tracked' || mode === 'unexpected-staged') {
    writeFileSync(join(repo, 'src/components/Panel.ts'), 'export const panel = 2;\n');
    if (mode === 'unexpected-staged') assert.equal(git(repo, ['add', 'src/components/Panel.ts']).status, 0);
  } else if (mode === 'unexpected-untracked') {
    writeFileSync(join(repo, 'src/components/Unexpected.ts'), 'export const unexpected = true;\n');
  }

  const result = spawnSync('bash', ['-euo', 'pipefail', '-c', verdict.run ?? ''], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...isolatedGitEnv(),
      ...workflow.env,
      GITHUB_OUTPUT: output,
      GITHUB_PATH: githubPath,
      PATH: `${fakeBin}:${process.env.PATH}`,
      RUNNER_TEMP: temp,
      OWNER_TRUSTED_HEAD: String(ownerTrustedHead),
    },
  });

  const fakeGit = options.poison
    ? spawnSync(join(poisonDir, 'git'), ['diff', '--quiet'], { encoding: 'utf8' })
    : undefined;
  const returned = {
    fakeGitStatus: fakeGit?.status,
    githubPath: readFileSync(githubPath, 'utf8'),
    output: readFileSync(output, 'utf8'),
    patchExists: existsSync(patch),
    result,
  };
  rmSync(temp, { recursive: true, force: true });
  return returned;
}

type MergeVerdictMode =
  | 'clean'
  | 'generated-drift'
  | 'generated-staged'
  | 'unexpected-tracked'
  | 'unexpected-staged'
  | 'unexpected-untracked';

function runMergeVerdict(mode: MergeVerdictMode, options: { poison?: boolean } = {}) {
  const temp = mkdtempSync(join(tmpdir(), 'wm-proto-merge-verdict-'));
  const repo = join(temp, 'repo');
  const fakeBin = join(temp, 'bin');
  const poisonDir = join(temp, 'poison');
  const githubPath = join(temp, 'github-path');
  const generatedPaths = (workflow.env?.GENERATED_PATHS ?? '').split(/\s+/).filter(Boolean);
  const verdict = stepByName('internal-merge-freshness', mergeFreshnessStepName);

  writeFileSync(githubPath, '');
  writeNoopMake(fakeBin, options.poison ? poisonDir : undefined);
  seedGeneratedRepo(repo, generatedPaths);

  if (mode === 'generated-drift' || mode === 'generated-staged') {
    writeFileSync(join(repo, 'src/generated/fixture.ts'), 'generated fixture changed\n');
    if (mode === 'generated-staged') {
      assert.equal(git(repo, ['add', 'src/generated/fixture.ts']).status, 0);
    }
  } else if (mode === 'unexpected-tracked' || mode === 'unexpected-staged') {
    writeFileSync(join(repo, 'src/components/Panel.ts'), 'export const panel = 2;\n');
    if (mode === 'unexpected-staged') {
      assert.equal(git(repo, ['add', 'src/components/Panel.ts']).status, 0);
    }
  } else if (mode === 'unexpected-untracked') {
    writeFileSync(join(repo, 'src/components/Unexpected.ts'), 'export const unexpected = true;\n');
  }

  const result = spawnSync('bash', ['-euo', 'pipefail', '-c', verdict.run ?? ''], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...isolatedGitEnv(),
      ...workflow.env,
      GITHUB_PATH: githubPath,
      PATH: `${fakeBin}:${process.env.PATH}`,
    },
  });

  const fakeGit = options.poison
    ? spawnSync(join(poisonDir, 'git'), ['diff', '--quiet'], { encoding: 'utf8' })
    : undefined;
  const returned = {
    fakeGitStatus: fakeGit?.status,
    githubPath: readFileSync(githubPath, 'utf8'),
    result,
  };
  rmSync(temp, { recursive: true, force: true });
  return returned;
}

function runWriter(mode: 'valid' | 'valid-mirror' | 'unexpected' | 'lease-failure' | 'current') {
  const temp = mkdtempSync(join(tmpdir(), 'wm-proto-writer-'));
  const repo = join(temp, 'repo');
  const origin = join(temp, 'origin.git');
  const fakeBin = join(temp, 'bin');
  const output = join(temp, 'output');
  const ghLog = join(temp, 'gh.log');
  const writer = stepByName('internal-auto-generate', 'Commit generated artifacts to the internal PR branch');

  mkdirSync(repo);
  mkdirSync(fakeBin);
  writeFileSync(output, '');
  writeFileSync(ghLog, '');
  writeFileSync(join(fakeBin, 'gh'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${ghLog}'\n`, { mode: 0o755 });
  writeFileSync(join(fakeBin, 'base64'), '#!/bin/sh\ncat >/dev/null\nprintf encoded-token', { mode: 0o755 });

  assert.equal(git(repo, ['init', '--quiet', '--initial-branch=writer']).status, 0);
  assert.equal(git(repo, ['config', 'user.email', 'fixture@example.invalid']).status, 0);
  assert.equal(git(repo, ['config', 'user.name', 'Fixture']).status, 0);
  mkdirSync(join(repo, 'src/generated'), { recursive: true });
  mkdirSync(join(repo, 'src/components'), { recursive: true });
  mkdirSync(join(repo, 'server/worldmonitor/scorecard/v1'), { recursive: true });
  writeFileSync(join(repo, 'src/generated/client.ts'), 'export const value = 1;\n');
  writeFileSync(join(repo, 'src/components/Panel.ts'), 'export const panel = 1;\n');
  writeFileSync(
    join(repo, 'server/worldmonitor/scorecard/v1/_types.ts'),
    'export type Score = number;\n',
  );
  assert.equal(git(repo, ['add', '-A']).status, 0);
  assert.equal(git(repo, ['commit', '--quiet', '-m', 'base']).status, 0);
  const expectedSha = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
  assert.equal(git(temp, ['init', '--quiet', '--bare', origin]).status, 0);
  assert.equal(git(repo, ['remote', 'add', 'origin', origin]).status, 0);
  assert.equal(git(repo, ['push', '--quiet', '-u', 'origin', 'writer']).status, 0);

  if (mode !== 'current') {
    const target = mode === 'unexpected'
      ? 'src/components/Panel.ts'
      : mode === 'valid-mirror'
        ? 'server/worldmonitor/scorecard/v1/_types.ts'
        : 'src/generated/client.ts';
    writeFileSync(join(repo, target), `export const value = ${mode === 'unexpected' ? 2 : 3};\n`);
    const patch = git(repo, ['diff', '--binary', '--full-index', '--', target]).stdout;
    writeFileSync(join(temp, 'generated.patch'), patch);
    assert.equal(git(repo, ['restore', '--', target]).status, 0);
  }

  if (mode === 'lease-failure') {
    const tree = git(repo, ['rev-parse', 'HEAD^{tree}']).stdout.trim();
    const advancedResult = spawnSync('git', ['commit-tree', tree, '-p', expectedSha, '-m', 'advanced'], {
      cwd: repo,
      encoding: 'utf8',
      env: isolatedGitEnv(),
    });
    assert.equal(advancedResult.status, 0, advancedResult.stderr);
    const advanced = advancedResult.stdout.trim();
    const update = git(repo, [
      'push',
      '--quiet',
      '--force',
      'origin',
      `${advanced}:refs/heads/writer`,
    ]);
    assert.equal(update.status, 0, update.stderr);
  }

  const result = spawnSync('bash', ['-euo', 'pipefail', '-c', writer.run ?? ''], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...isolatedGitEnv(),
      ...workflow.env,
      EXPECTED_HEAD_SHA: expectedSha,
      GENERATED_CHANGED: mode === 'current' ? 'false' : 'true',
      GH_TOKEN: 'fixture-token',
      GITHUB_OUTPUT: output,
      PATH: `${fakeBin}:${process.env.PATH}`,
      PR_HEAD_REF: 'writer',
      REPOSITORY: 'koala73/worldmonitor',
      RUNNER_TEMP: temp,
    },
  });

  const returned = {
    expectedSha,
    ghLog: readFileSync(ghLog, 'utf8'),
    output: readFileSync(output, 'utf8'),
    remoteSha: git(temp, [`--git-dir=${origin}`, 'rev-parse', 'refs/heads/writer']).stdout.trim(),
    result,
  };
  rmSync(temp, { recursive: true, force: true });
  return returned;
}

describe('proto codegen workflow trust boundaries (#3340)', () => {
  it('defaults to no token permissions and never uses pull_request_target', () => {
    assert.deepEqual(workflow.permissions, {});
    assert.doesNotMatch(workflowSource, /pull_request_target/);
    assert.equal(
      workflow.concurrency?.group,
      'proto-freshness-${{ github.event.pull_request.number || github.sha }}',
      'proto-check must fall back to github.sha so two mainline pushes do not share one group (#8445)',
    );
    assert.equal(workflow.concurrency?.['cancel-in-progress'], true);
    assert.ok(
      workflow.on?.pull_request == null || Object.keys(workflow.on.pull_request).length === 0,
      'proto-check must always publish its aggregate check; the changes job owns path filtering',
    );
    assert.deepEqual(
      workflow.on?.push?.branches,
      ['main'],
      'proto-check must publish skipped job names on main so Deploy Gate can evaluate push SHAs',
    );
  });

  it('bounds every proto job with an explicit timeout', () => {
    for (const [name, value] of Object.entries(jobs)) {
      const timeout = value['timeout-minutes'];
      assert.ok(timeout && timeout <= 25, `${name} must finish or fail within 25 minutes`);
    }
  });

  it('classifies the complete codegen path domain with decoded GitHub paths', () => {
    const inputs = (workflow.env?.CODEGEN_INPUT_PATHS ?? '').split(/\s+/).filter(Boolean);
    const isInput = (path: string) => inputs.some((input) => input.endsWith('/') ? path.startsWith(input) : path === input);
    const generatedPaths = (workflow.env?.GENERATED_PATHS ?? '').split(/\s+/).filter(Boolean);
    const isGenerated = (path: string) => generatedPaths.some((generated) =>
      generated.endsWith('/') ? path.startsWith(generated) : path === generated,
    );
    assert.ok(inputs.length > 0, 'workflow must define the codegen input class');
    assert.ok(generatedPaths.length > 0, 'workflow must define one generated-output registry');
    assert.equal(workflow.env?.GENERATED_OUTPUT_REGEX, undefined);

    for (const path of [
      'proto/worldmonitor/example/v1/service.proto',
      'proto/café.proto',
      'scripts/openapi-inject-security.mjs',
      'shared/openapi-filter-param-contracts.json',
      'server/gateway.ts',
      'src/shared/premium-paths.ts',
      'Makefile',
    ]) {
      assert.ok(isInput(path), `${path} must be a codegen input`);
    }
    assert.equal(isGenerated('src/generated/client.ts'), true);
    assert.equal(isGenerated('docs/api/worldmonitor.openapi.yaml'), true);
    assert.equal(scorecardMirrorPaths.length, 7, 'the fixture must discover every scorecard Edge mirror');
    for (const path of scorecardMirrorPaths) assert.equal(isGenerated(path), true);
    const unicode = runChangeClassifier(['proto/café.proto']);
    assert.equal(unicode.status, 0, unicode.stderr);
    assert.match(unicode.output, /^codegen=true$/m);
    assert.match(unicode.output, /^breaking=true$/m);

    const workflowOnly = runChangeClassifier(['.github/workflows/proto-check.yml']);
    assert.equal(workflowOnly.status, 0, workflowOnly.stderr);
    assert.match(workflowOnly.output, /^codegen=true$/m);
    assert.match(workflowOnly.output, /^breaking=false$/m);

    const railwayOnly = runChangeClassifier([
      'scripts/audit-railway-watch-paths.mjs', 'scripts/run-railway-registry-sync.mjs',
      'scripts/railway-services.json', '.github/workflows/railway-registry-sync.yml',
    ]);
    assert.equal(railwayOnly.status, 0, railwayOnly.stderr);
    assert.match(railwayOnly.output, /^codegen=false$/m);
    const removedInput = runChangeClassifier([{ filename: 'scripts/openapi-inject-security.mjs', status: 'removed' }]);
    assert.match(removedInput.output, /^codegen=true$/m);
    const renamedInput = runChangeClassifier([{
      filename: 'archive/injector.mjs', previous_filename: 'scripts/openapi-inject-security.mjs', status: 'renamed',
    }]);
    assert.match(renamedInput.output, /^codegen=true$/m);

    const unrelated = runChangeClassifier(['src/components/Panel.ts']);
    assert.equal(unrelated.status, 0, unrelated.stderr);
    assert.match(unrelated.output, /^codegen=false$/m);
    assert.match(unrelated.output, /^breaking=false$/m);

    const generatedOnly = runChangeClassifier(['docs/api/worldmonitor.openapi.yaml']);
    assert.equal(generatedOnly.status, 0, generatedOnly.stderr);
    assert.match(generatedOnly.output, /^codegen=true$/m);
    assert.match(generatedOnly.output, /^breaking=false$/m);

    const renamedProto = runChangeClassifier([
      { filename: 'archive/service.proto', previous_filename: 'proto/service.proto', status: 'renamed' },
    ]);
    assert.equal(renamedProto.status, 0, renamedProto.stderr);
    assert.match(renamedProto.output, /^codegen=true$/m);
    assert.match(renamedProto.output, /^breaking=true$/m);

    const renamedOutput = runChangeClassifier([
      {
        filename: 'archive/client.ts',
        previous_filename: 'src/generated/client.ts',
        status: 'renamed',
      },
    ]);
    assert.equal(renamedOutput.status, 0, renamedOutput.stderr);
    assert.match(renamedOutput.output, /^codegen=true$/m);
    assert.match(renamedOutput.output, /^breaking=false$/m);
  });

  it('fails closed when GitHub cannot list pull request files', () => {
    const result = runChangeClassifier();
    assert.equal(result.status, 73, result.stderr);
    assert.equal(result.output, '');
  });

  it('retries transient GitHub API 503 responses before classifying (#11567, #12823)', () => {
    const recoveredMeta = runChangeClassifier(['proto/worldmonitor/example/v1/service.proto'], { failAttempts: 4 });
    assert.equal(recoveredMeta.status, 0, recoveredMeta.stderr);
    assert.match(recoveredMeta.output, /^codegen=true$/m);
    assert.match(recoveredMeta.output, /^breaking=true$/m);

    const exhaustedMeta = runChangeClassifier(['proto/worldmonitor/example/v1/service.proto'], { failAttempts: 5 });
    assert.equal(exhaustedMeta.status, 1, exhaustedMeta.stderr);
    assert.equal(exhaustedMeta.output, '');

    const recoveredFiles = runChangeClassifier(['proto/worldmonitor/example/v1/service.proto'], {
      failFilesAttempts: 4,
    });
    assert.equal(recoveredFiles.status, 0, recoveredFiles.stderr);
    assert.match(recoveredFiles.output, /^codegen=true$/m);
    assert.match(recoveredFiles.output, /^breaking=true$/m);

    const exhaustedFiles = runChangeClassifier(['proto/worldmonitor/example/v1/service.proto'], {
      failFilesAttempts: 5,
    });
    assert.equal(exhaustedFiles.status, 1, exhaustedFiles.stderr);
    assert.equal(exhaustedFiles.output, '');
  });

  it('fails closed when PR metadata moves or GitHub truncates the file list', () => {
    const moved = runChangeClassifier(['src/components/Panel.ts'], { headSha: 'moved' });
    assert.notEqual(moved.status, 0);
    assert.equal(moved.output, '');
    assert.match(moved.stdout, /metadata moved/i);

    const truncated = runChangeClassifier(['src/components/Panel.ts'], { changedFiles: 3001 });
    assert.notEqual(truncated.status, 0);
    assert.equal(truncated.output, '');
    assert.match(truncated.stdout, /returned 1 of 3001 changed files/i);
  });

  it('classifies every paginated PR-files page', () => {
    const result = runChangeClassifier([
      [{ filename: 'src/components/Panel.ts' }],
      [{ filename: 'proto/worldmonitor/example/v1/service.proto' }],
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.output, /^codegen=true$/m);
    assert.match(result.output, /^breaking=true$/m);
    assert.match(result.commands, /^api repos\/koala73\/worldmonitor\/pulls\/7397$/m);
    assert.match(
      result.commands,
      /^api repos\/koala73\/worldmonitor\/pulls\/7397\/files --paginate --slurp$/m,
    );
  });

  it('trusts only an owner-started exact-head fork synchronization with codegen changes', () => {
    const trusted = runChangeClassifier(['proto/worldmonitor/example/v1/service.proto'], {
      action: 'synchronize',
      actor: 'koala73',
    });
    assert.equal(trusted.status, 0, trusted.stderr);
    assert.match(trusted.output, /^owner_trusted_head=true$/m);

    const untrustedCases: Array<[
      string,
      Parameters<typeof runChangeClassifier>[0],
      ChangeClassifierOptions,
    ]> = [
      ['contributor push', ['proto/service.proto'], { action: 'synchronize', actor: 'contributor' }],
      ['opened by owner', ['proto/service.proto'], { action: 'opened', actor: 'koala73' }],
      ['reopened by owner', ['proto/service.proto'], { action: 'reopened', actor: 'koala73' }],
      [
        'same-repository head',
        ['proto/service.proto'],
        { action: 'synchronize', actor: 'koala73', headRepository: 'koala73/worldmonitor' },
      ],
      [
        'Dependabot author',
        ['proto/service.proto'],
        { action: 'synchronize', actor: 'koala73', pullRequestAuthor: 'dependabot[bot]' },
      ],
      ['non-codegen change', ['src/components/Panel.ts'], { action: 'synchronize', actor: 'koala73' }],
      ['missing actor', ['proto/service.proto'], { action: 'synchronize', actor: '' }],
      [
        'missing repository owner',
        ['proto/service.proto'],
        { action: 'synchronize', actor: 'koala73', repositoryOwner: '' },
      ],
      [
        'missing head repository',
        ['proto/service.proto'],
        { action: 'synchronize', actor: 'koala73', headRepository: '' },
      ],
      [
        'missing pull request author',
        ['proto/service.proto'],
        { action: 'synchronize', actor: 'koala73', pullRequestAuthor: '' },
      ],
    ];

    for (const [name, files, options] of untrustedCases) {
      const result = runChangeClassifier(files, options);
      assert.equal(result.status, 0, `${name}: ${result.stderr}`);
      assert.match(result.output, /^owner_trusted_head=false$/m, name);
    }
  });

  it('allows an owner-reviewed Dependabot head only after an owner synchronization', () => {
    const options = {
      action: 'synchronize',
      actor: 'koala73',
      headRepository: 'koala73/worldmonitor',
      pullRequestAuthor: 'dependabot[bot]',
    };
    const files = ['package.json', 'package-lock.json', 'scripts/package.json', 'scripts/package-lock.json'];
    const trusted = runChangeClassifier(files, options);
    assert.equal(trusted.status, 0, trusted.stderr);
    assert.match(trusted.output, /^owner_trusted_head=true$/m);

    for (const override of [
      { actor: 'dependabot[bot]' },
      { actor: 'contributor' },
      { action: 'opened' },
      { action: 'reopened' },
      { actor: '' },
      { repositoryOwner: '' },
      { headRepository: 'contributor/worldmonitor' },
    ]) {
      const result = runChangeClassifier(files, { ...options, ...override });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.output, /^owner_trusted_head=false$/m, JSON.stringify(override));
    }

    const moved = runChangeClassifier(files, { ...options, headSha: '3333333333333333333333333333333333333333' });
    assert.notEqual(moved.status, 0);
    assert.equal(moved.output, '');
  });

  it('wires original event identity into the executable trusted-fork classifier', () => {
    const classifier = stepByName('changes', 'Classify proto codegen paths');
    assert.equal(classifier.env?.EVENT_ACTION, '${{ github.event.action }}');
    assert.equal(classifier.env?.EVENT_ACTOR, '${{ github.actor }}');
    assert.equal(classifier.env?.REPOSITORY_OWNER, '${{ github.repository_owner }}');
    assert.equal(
      classifier.env?.EVENT_HEAD_REPOSITORY,
      '${{ github.event.pull_request.head.repo.full_name }}',
    );
    assert.equal(classifier.env?.PR_AUTHOR, '${{ github.event.pull_request.user.login }}');
    assert.equal(
      job('changes').outputs?.owner_trusted_head,
      '${{ steps.paths.outputs.owner_trusted_head || steps.non-pr.outputs.owner_trusted_head }}',
    );
    assert.match(stepByName('changes', 'Publish non-PR path classification').run ?? '', /owner_trusted_head=false/);
    assert.doesNotMatch(workflowSource, /github\.triggering_actor/);
    assert.doesNotMatch(workflowSource, /commit(?:ter)?\.(?:name|email|login)/i);
  });

  it('never executes fork-controlled code and requires trusted codegen validation', () => {
    const fork = job('fork-artifact-check');
    assert.deepEqual(fork.permissions, {});
    assert.match(fork.if ?? '', /head\.repo\.full_name != github\.repository/);
    assert.match(fork.if ?? '', /dependabot\[bot\]/);
    assert.match(fork.if ?? '', /needs\.changes\.outputs\.codegen == 'true'/);
    assert.match(fork.if ?? '', /needs\.changes\.outputs\.owner_trusted_head != 'true'/);

    const executedCommands = (fork.steps ?? [])
      .flatMap((step) => (step.run ?? '').split('\n'))
      .map((line) => line.trim())
      .filter(Boolean)
      .join('\n');
    assert.doesNotMatch(executedCommands, /^(?:make|npm|node|npx|tsx|buf)\s/m);
    assert.doesNotMatch(executedCommands, /git\s+diff|grep\s+-E/);
    assert.match(executedCommands, /trusted internal branch/i);
    assert.match(executedCommands, /exit 1/);
  });

  it('uses the trusted main Makefile for the fork-visible breaking check', () => {
    const breaking = job('proto-breaking');
    assert.deepEqual(breaking.permissions, { contents: 'read' });
    assert.doesNotMatch(breaking.if ?? '', /head\.repo/);
    assert.match(breaking.if ?? '', /needs\.changes\.outputs\.breaking == 'true'/);
    assert.equal(breaking.steps?.[0]?.with?.['fetch-depth'], 0);
    assert.equal(breaking.steps?.[0]?.with?.['persist-credentials'], false);

    const restore = stepByName('proto-breaking', 'Restore the trusted main Makefile').run ?? '';
    assert.equal(restore, 'git show origin/main:Makefile > Makefile');
    assert.equal(stepByName('proto-breaking', 'Check for breaking proto changes').run, 'make breaking');
  });

  it('runs trusted-fork generation read-only while keeping the writer internal-only', () => {
    const generation = job('internal-generate');
    assert.deepEqual(generation.permissions, { contents: 'read' });
    assert.match(generation.if ?? '', /head\.repo\.full_name == github\.repository/);
    assert.match(generation.if ?? '', /needs\.changes\.outputs\.owner_trusted_head == 'true'/);
    assert.match(generation.if ?? '', /user\.login != 'dependabot\[bot\]'/);
    assert.doesNotMatch(JSON.stringify(generation), /github\.token|GH_TOKEN/);

    const generationCheckout = generation.steps?.find((step) => step.uses?.startsWith('actions/checkout@'));
    assert.equal(generationCheckout?.with?.['persist-credentials'], false);
    assert.match(String(generationCheckout?.with?.ref), /pull_request\.head\.sha/);

    const verdict = stepByName('internal-generate', exactHeadStepName);
    assert.match(verdict.env?.OWNER_TRUSTED_HEAD ?? '', /needs\.changes\.outputs\.owner_trusted_head/);
    assert.match(verdict.run ?? '', /OWNER_TRUSTED_HEAD/);
    assert.match(verdict.run ?? '', /Generated artifacts are stale on the owner-trusted head/);
    assertCapturedToolBoundary(verdict.run ?? '');

    const upload = generation.steps?.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
    assert.match(upload?.if ?? '', /needs\.changes\.outputs\.owner_trusted_head != 'true'/);

    const internal = job('internal-auto-generate');
    assert.deepEqual(internal.permissions, { contents: 'write', statuses: 'write' });
    assert.deepEqual(internal.needs, ['changes', 'internal-generate']);
    assert.match(internal.if ?? '', /head\.repo\.full_name == github\.repository/);
    assert.match(internal.if ?? '', /user\.login != 'dependabot\[bot\]'/);

    const checkout = internal.steps?.find((step) => step.uses?.startsWith('actions/checkout@'));
    assert.equal(checkout?.with?.['persist-credentials'], false);
    assert.match(String(checkout?.with?.ref), /pull_request\.head\.sha/);

    assert.equal(internal.steps?.some((step) => step.run === 'make generate'), false);
    assert.equal(
      generation.steps?.some((step) => step.name === exactHeadStepName),
      true,
      'the read-only job must own generation and the exact-head verdict',
    );
    assert.equal(
      generation.steps?.filter((step) => (step.run ?? '').includes('"$MAKE_BIN" generate')).length,
      1,
    );
    assertNoLaterValidatorSteps(generation.steps, exactHeadStepName);
    assert.equal(
      generation.steps?.find((step) => step.uses?.startsWith('actions/upload-artifact@'))?.uses,
      'actions/upload-artifact@b7c566a772e6b6bfb58ed0dc250532a479d7789f',
    );
    assert.equal(
      internal.steps?.find((step) => step.uses?.startsWith('actions/download-artifact@'))?.uses,
      'actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333',
    );

    const commit = stepByName('internal-auto-generate', 'Commit generated artifacts to the internal PR branch');
    assert.match(commit.env?.GH_TOKEN ?? '', /github\.token/);
    assert.match(commit.run ?? '', /git apply --index --binary/);
    assert.match(commit.run ?? '', /core\.hooksPath=\/dev\/null/);
    assert.match(
      commit.run ?? '',
      /--force-with-lease="refs\/heads\/\$PR_HEAD_REF:\$EXPECTED_HEAD_SHA"/,
    );
  });

  it('executes clean, drift, and unexpected-write generation verdicts', () => {
    for (const ownerTrustedHead of [false, true]) {
      const clean = runGenerationVerdict('clean', ownerTrustedHead);
      assert.equal(clean.result.status, 0, clean.result.stderr);
      assert.match(clean.output, /^changed=false$/m);
      assert.equal(clean.patchExists, false);
    }

    const internalDrift = runGenerationVerdict('generated-drift', false);
    assert.equal(internalDrift.result.status, 0, internalDrift.result.stderr);
    assert.match(internalDrift.output, /^changed=true$/m);
    assert.equal(internalDrift.patchExists, true);

    const trustedDrift = runGenerationVerdict('generated-drift', true);
    assert.notEqual(trustedDrift.result.status, 0);
    assert.equal(trustedDrift.output, '');
    assert.equal(trustedDrift.patchExists, false);

    for (const mode of [
      'unexpected-tracked',
      'unexpected-staged',
      'unexpected-untracked',
    ] satisfies GenerationMode[]) {
      const result = runGenerationVerdict(mode, true);
      assert.notEqual(result.result.status, 0, mode);
      assert.equal(result.output, '');
      assert.equal(result.patchExists, false);
    }
  });

  it('fails generator writes outside the complete generated-output allowlist', () => {
    const guard = stepByName('internal-generate', exactHeadStepName).run ?? '';

    assert.match(guard, /GENERATED_PATHS/);
    assert.match(guard, /"\$GIT_BIN" diff --cached --quiet/);
    assert.match(guard, /UNEXPECTED_UNTRACKED/);

    const generatedPaths = new Set((workflow.env?.GENERATED_PATHS ?? '').split(/\s+/).filter(Boolean));
    assert.ok(generatedPaths.has('src/generated/'));
    assert.ok(generatedPaths.has('docs/api/'));
    for (const path of scorecardMirrorPaths) {
      assert.ok(generatedPaths.has(path), `${path} must cross the generator/writer boundary`);
    }

    const writer = stepByName(
      'internal-auto-generate',
      'Commit generated artifacts to the internal PR branch',
    ).run ?? '';
    const mergeCheck = stepByName('internal-merge-freshness', mergeFreshnessStepName).run ?? '';
    assert.match(writer, /GENERATED_PATHS/);
    assert.match(writer, /PATHNAME.*GENERATED_PATH/);
    assert.match(mergeCheck, /GENERATED_PATHS/);
    assert.match(mergeCheck, /"\$GIT_BIN" diff --cached --quiet -- \. "\$\{EXCLUSIONS\[@\]\}"/);
    assert.match(mergeCheck, /"\$GIT_BIN" diff --cached --quiet -- "\$\{GENERATED_PATH_ARRAY\[@\]\}"/);
    assert.match(mergeCheck, /UNEXPECTED_UNTRACKED/);
    assertCapturedToolBoundary(mergeCheck);
    assertNoLaterValidatorSteps(job('internal-merge-freshness').steps, mergeFreshnessStepName);
  });

  it('executes merge-verdict fixtures for staged generated drift and outside-path writes', () => {
    const clean = runMergeVerdict('clean');
    assert.equal(clean.result.status, 0, clean.result.stderr);

    const unstagedGenerated = runMergeVerdict('generated-drift');
    assert.notEqual(unstagedGenerated.result.status, 0);
    assert.match(unstagedGenerated.result.stdout, /stale against the PR merge result/i);

    const stagedGenerated = runMergeVerdict('generated-staged');
    assert.notEqual(stagedGenerated.result.status, 0, 'staged generated drift must fail the merge verdict');
    assert.match(stagedGenerated.result.stdout, /stale against the PR merge result/i);

    const unexpectedTracked = runMergeVerdict('unexpected-tracked');
    assert.notEqual(unexpectedTracked.result.status, 0);
    assert.match(unexpectedTracked.result.stdout, /outside the generated artifact paths/i);

    const unexpectedStaged = runMergeVerdict('unexpected-staged');
    assert.notEqual(unexpectedStaged.result.status, 0);
    assert.match(unexpectedStaged.result.stdout, /outside the generated artifact paths/i);

    const unexpectedUntracked = runMergeVerdict('unexpected-untracked');
    assert.notEqual(unexpectedUntracked.result.status, 0);
    assert.match(unexpectedUntracked.result.stdout, /outside the generated artifact paths/i);
  });

  it('rejects generated drift after fork code writes a fake tool path', () => {
    assert.equal(existsSync(poisonPathFixture), true);

    const exactHead = runGenerationVerdict('generated-drift', true, { poison: true });
    assert.match(exactHead.githubPath, /\/poison$/m);
    assert.equal(exactHead.fakeGitStatus, 0, 'the fake git must hide drift from an unqualified later step');
    assert.notEqual(exactHead.result.status, 0);
    assert.match(exactHead.result.stdout, /stale on the owner-trusted head/i);
    assert.equal(exactHead.patchExists, false);

    const merge = runMergeVerdict('generated-drift', { poison: true });
    assert.match(merge.githubPath, /\/poison$/m);
    assert.equal(merge.fakeGitStatus, 0, 'the fake git must hide drift from an unqualified later merge step');
    assert.notEqual(merge.result.status, 0);
    assert.match(merge.result.stdout, /stale against the PR merge result/i);
  });

  it('retries transient buf.build remote module errors in generate jobs and fails fast on non-transient errors (#12525, #12526)', () => {
    for (const [jobName, stepName] of [
      ['internal-generate', exactHeadStepName],
      ['internal-merge-freshness', mergeFreshnessStepName],
    ] as const) {
      const verdict = stepByName(jobName, stepName);
      const generatedPaths = (workflow.env?.GENERATED_PATHS ?? '').split(/\s+/).filter(Boolean);

      const runWithFakeMake = (failCount: number, errorMessage: string) => {
        const temp = mkdtempSync(join(tmpdir(), 'wm-proto-retry-'));
        const repo = join(temp, 'repo');
        const fakeBin = join(temp, 'bin');
        const countFile = join(temp, 'attempts');
        const output = join(temp, 'output');
        const githubPath = join(temp, 'github-path');
        try {
          mkdirSync(fakeBin, { recursive: true });
          writeFileSync(countFile, '0');
          writeFileSync(output, '');
          writeFileSync(githubPath, '');
          writeFileSync(
            join(fakeBin, 'make'),
            `#!/bin/sh
set -eu
if [ "\${1:-}" = generate ]; then
  n=$(($(cat '${countFile}') + 1))
  printf '%s' "$n" > '${countFile}'
  if [ "$n" -le ${failCount} ]; then
    echo '${errorMessage}' >&2
    # Pad past the 64 KiB pipe buffer so pipefail + grep -q SIGPIPE regressions fail this test.
    awk 'BEGIN { for (i = 0; i < 1500; i++) printf "padding-line-%04d-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\\n", i }' >&2
    exit 2
  fi
fi
exit 0
`,
            { mode: 0o755 },
          );
          seedGeneratedRepo(repo, generatedPaths);
          const result = spawnSync('bash', ['-euo', 'pipefail', '-c', verdict.run ?? ''], {
            cwd: repo,
            encoding: 'utf8',
            env: {
              ...isolatedGitEnv(),
              ...workflow.env,
              BUF_RETRY_DELAY_SECONDS: '0',
              GITHUB_OUTPUT: output,
              GITHUB_PATH: githubPath,
              OWNER_TRUSTED_HEAD: 'false',
              PATH: `${fakeBin}:${process.env.PATH}`,
              RUNNER_TEMP: temp,
            },
          });
          return { status: result.status, attempts: Number(readFileSync(countFile, 'utf8')), stderr: result.stderr };
        } finally {
          rmSync(temp, { recursive: true, force: true });
        }
      };

      const recovered = runWithFakeMake(
        2,
        'Failure: could not get module data for remote module "buf.build/bufbuild/protovalidate": internal: internal error',
      );
      assert.equal(recovered.status, 0, `${jobName} must recover from transient buf.build error: ${recovered.stderr}`);
      assert.equal(recovered.attempts, 3);

      const deterministicFailure = runWithFakeMake(1, 'syntax error in proto/worldmonitor/foo.proto');
      assert.notEqual(deterministicFailure.status, 0, `${jobName} must fail on non-transient generate errors`);
      assert.equal(deterministicFailure.attempts, 1, `${jobName} must not waste retries on non-transient errors`);
    }
  });

  it('runs merge freshness beside generation behind the same trust gate', () => {
    const merge = job('internal-merge-freshness');
    const generation = job('internal-generate');
    // Parallel: nothing merge freshness reads comes from the generate or
    // writer jobs, so waiting on them only lengthened the critical path.
    assert.equal(merge.needs, 'changes');
    assert.doesNotMatch(merge.if ?? '', /always\(\)/);
    const normalize = (expr: string | undefined) => (expr ?? '').replace(/\s+/g, ' ').trim();
    assert.equal(normalize(merge.if), normalize(generation.if));
  });

  it('uses a closed-world aggregate while preserving every published proto check', () => {
    const commit = stepByName('internal-auto-generate', 'Commit generated artifacts to the internal PR branch').run ?? '';
    assert.match(commit, /context=proto-generated-followup/);
    assert.match(commit, /state=pending/);
    assert.match(commit, /state=success/);

    const aggregate = job('proto-freshness');
    assert.deepEqual(aggregate.permissions, {});
    assert.match(aggregate.if ?? '', /always\(\)/);
    assert.deepEqual(aggregate.needs, [
      'changes',
      'proto-breaking',
      'fork-artifact-check',
      'internal-generate',
      'internal-auto-generate',
      'internal-merge-freshness',
    ]);
    for (const checkName of [
      'proto-changes',
      'proto-breaking',
      'fork-artifact-check',
      'internal-generate',
      'internal-auto-generate',
      'internal-merge-freshness',
      'proto-freshness',
    ]) {
      assert.match(deployGateScript, new RegExp(`"${checkName}"`), `${checkName} must remain required`);
    }
    const aggregateStep = stepByName('proto-freshness', 'Publish aggregate proto freshness result');
    assert.equal(aggregateStep.env?.OWNER_TRUSTED_HEAD, '${{ needs.changes.outputs.owner_trusted_head }}');
    const base = {
      CHANGE_RESULT: 'success',
      CODEGEN_CHANGED: 'true',
      BREAKING_CHANGED: 'false',
      OWNER_TRUSTED_HEAD: 'false',
      WRITABLE_INTERNAL_PR: 'true',
      BREAKING_RESULT: 'skipped',
      FORK_RESULT: 'skipped',
      GENERATE_RESULT: 'success',
      PUBLISH_RESULT: 'success',
      MERGE_RESULT: 'success',
      GENERATED_PUSHED: 'false',
    };
    const cases: Array<[string, Record<string, string>, number]> = [
      ['non-codegen push', { ...base, CODEGEN_CHANGED: 'false' }, 0],
      ['failed classification', { ...base, CHANGE_RESULT: 'failure' }, 1],
      [
        'untrusted fork stays red after blocker failure',
        { ...base, WRITABLE_INTERNAL_PR: 'false', FORK_RESULT: 'failure' },
        1,
      ],
      [
        'untrusted fork stays red if blocker unexpectedly succeeds',
        { ...base, WRITABLE_INTERNAL_PR: 'false', FORK_RESULT: 'success' },
        1,
      ],
      ['failed generation', { ...base, GENERATE_RESULT: 'failure' }, 1],
      ['failed publication', { ...base, PUBLISH_RESULT: 'failure' }, 1],
      ['generated push', { ...base, GENERATED_PUSHED: 'true', MERGE_RESULT: 'skipped' }, 0],
      // Merge freshness runs in parallel, so after a push its verdict is for
      // the superseded head and must not decide the aggregate either way.
      ['generated push, stale superseded merge', { ...base, GENERATED_PUSHED: 'true', MERGE_RESULT: 'failure' }, 0],
      ['generated push, fresh superseded merge', { ...base, GENERATED_PUSHED: 'true', MERGE_RESULT: 'success' }, 0],
      [
        'generated push still requires publication',
        { ...base, GENERATED_PUSHED: 'true', PUBLISH_RESULT: 'failure', MERGE_RESULT: 'failure' },
        1,
      ],
      ['failed merge freshness', { ...base, MERGE_RESULT: 'failure' }, 1],
      ['clean no-push success', base, 0],
      [
        'clean trusted fork',
        {
          ...base,
          OWNER_TRUSTED_HEAD: 'true',
          WRITABLE_INTERNAL_PR: 'false',
          PUBLISH_RESULT: 'skipped',
        },
        0,
      ],
      [
        'trusted fork generation failure',
        {
          ...base,
          OWNER_TRUSTED_HEAD: 'true',
          WRITABLE_INTERNAL_PR: 'false',
          GENERATE_RESULT: 'failure',
          PUBLISH_RESULT: 'skipped',
          MERGE_RESULT: 'skipped',
        },
        1,
      ],
      [
        'trusted fork merge failure',
        {
          ...base,
          OWNER_TRUSTED_HEAD: 'true',
          WRITABLE_INTERNAL_PR: 'false',
          PUBLISH_RESULT: 'skipped',
          MERGE_RESULT: 'failure',
        },
        1,
      ],
      [
        'trusted fork requires skipped blocker',
        {
          ...base,
          OWNER_TRUSTED_HEAD: 'true',
          WRITABLE_INTERNAL_PR: 'false',
          FORK_RESULT: 'failure',
          PUBLISH_RESULT: 'skipped',
        },
        1,
      ],
      [
        'trusted fork requires skipped writer',
        {
          ...base,
          OWNER_TRUSTED_HEAD: 'true',
          WRITABLE_INTERNAL_PR: 'false',
          PUBLISH_RESULT: 'success',
        },
        1,
      ],
    ];
    for (const [name, env, expected] of cases) {
      const result = runAggregate(env);
      assert.equal(result.status, expected, `${name}: ${result.stdout}${result.stderr}`);
    }
  });

  it('executes writer boundary, status, and lease failure paths', () => {
    const current = runWriter('current');
    assert.equal(
      current.result.status,
      0,
      `${current.result.stderr || ''}\nsignal=${String(current.result.signal)}`,
    );
    assert.match(current.output, /^pushed=false$/m);
    assert.match(current.ghLog, new RegExp(`statuses/${current.expectedSha}.*state=success`));

    const valid = runWriter('valid');
    assert.equal(valid.result.status, 0, valid.result.stderr);
    assert.match(valid.output, /^pushed=true$/m);
    assert.notEqual(valid.remoteSha, valid.expectedSha);
    assert.match(valid.ghLog, new RegExp(`statuses/${valid.remoteSha}.*state=pending`));

    const validMirror = runWriter('valid-mirror');
    assert.equal(validMirror.result.status, 0, validMirror.result.stderr);
    assert.match(validMirror.output, /^pushed=true$/m);

    const unexpected = runWriter('unexpected');
    assert.notEqual(unexpected.result.status, 0);
    assert.equal(unexpected.output, '');
    assert.equal(unexpected.remoteSha, unexpected.expectedSha);
    assert.equal(unexpected.ghLog, '');

    const leaseFailure = runWriter('lease-failure');
    assert.notEqual(leaseFailure.result.status, 0);
    assert.equal(leaseFailure.output, '');
    assert.notEqual(leaseFailure.remoteSha, leaseFailure.expectedSha);
    assert.equal(leaseFailure.ghLog, '');
  });

  it('documents the internal and owner-reviewed fork contributor contracts', () => {
    assert.match(contributing, /### Generated Artifacts in Pull Requests/);
    assert.match(contributing, /approval-required state/);
    assert.match(contributing, /`proto-generated-followup` remains pending/);
    assert.match(contributing, /original fork branch/);
    assert.match(contributing, /maintainer edits are enabled/);
    assert.match(contributing, /repository owner reviews the exact current head/);
    assert.match(contributing, /clean isolated worktree/);
    assert.match(contributing, /no linked environment files or credentials/);
    assert.match(contributing, /only the reviewed source changes and required generated artifacts/);
    assert.match(contributing, /CI validates the exact head and merge result but does not write to the fork/);
    assert.match(contributing, /later contributor push revokes that trust/);
    assert.match(contributing, /owner-pushed empty commit/);
    assert.match(contributing, /maintainer edits are disabled.*trusted internal branch/s);
    assert.match(contributing, /For Dependabot pull requests from this repository/);
    assert.match(contributing, /CI does not publish generated patches or write to the Dependabot branch/);
    assert.match(contributing, /later Dependabot push revokes trust/);

    assert.match(agentInstructions, /Never run repository scripts from an unreviewed third-party PR checkout/);
    assert.match(agentInstructions, /reviewed the exact fork head/);
    assert.match(agentInstructions, /clean isolated worktree with no linked environment files or credentials/);
    assert.match(agentInstructions, /owner push is the CI trust event for that exact head/);
    assert.match(agentInstructions, /later contributor push revokes that trust/);
  });
});

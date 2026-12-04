#!/usr/bin/env node
// Checks the autofix agent's patch instead of trusting its report: the tests it added must fail on the base
// commit and pass with the fix, and the data tests the change can reach must pass.
//
//   AUTOFIX_TEST_USER=<user> node scripts/sentry-autofix/verify.mjs \
//     --patch <file> --repo <trusted checkout> --dir <empty dir> --base <sha> --out <dir>
//
// The verify trees are fresh extracts of the base commit with their own `npm ci`, so nothing the agent touched in
// its own checkout (node_modules included) reaches the result. Every test runs as AUTOFIX_TEST_USER (see
// run-tests.mjs), and no git command runs in a tree after test code has. Results go to <out>/verify.json and the logs to
// <out>/verify-*.log, which the report quotes; nothing here prints patch content, because the run log is public.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { isMainModule } from '../lib/main-module.mjs';
import { asTestUser, isSupportedTest, run, testCommands } from './run-tests.mjs';

// Paths a Sentry fix has no business changing. Filters are the cheapest way to make an error disappear, and
// install, CI, runner and agent files would change what the checks themselves mean.
export const FORBIDDEN = Object.freeze([
  /^package(?:-lock)?\.json$/u,
  /^\.github\//u,
  /^\.agents\//u,
  /^\.claude\//u,
  /^\.husky\//u,
  /^scripts\/sentry-autofix\//u,
  /^scripts\/(?:run-data-tests|select-related-tests)\.mjs$/u,
  /^scripts\/shared\/data-test-durations\.json$/u,
  /^scripts\/lib\/main-module\.mjs$/u,
  /^vitest[^/]*\.config\.[cm]?[jt]s$/u,
  /^tsconfig[^/]*\.json$/u,
  /(?:^|\/)[^/]*sentry[^/]*$/iu,
  /(?:^|\/)\.env/u,
]);

const TEST_LIKE = /(?:^|\/)(?:__tests__|tests?|e2e)\/|\.test\.[cm]?[jt]sx?$|\.spec\.[cm]?[jt]sx?$/u;

/** The files a `git diff` patch touches, with what happened to each. */
export function parsePatch(text) {
  const files = [];
  let current = null;
  let inHunk = false;
  for (const line of String(text).split('\n')) {
    const header = /^diff --git a\/(.+) b\/(.+)$/u.exec(line);
    if (header) {
      current = { path: header[2], oldPath: header[1], status: 'modified', removedLines: 0, addedLines: 0, unsafe: null };
      files.push(current);
      inHunk = false;
      continue;
    }
    if (!current) continue;
    if (!inHunk) {
      if (line.startsWith('new file mode')) {
        current.status = 'added';
        if (!/ 100(?:644|755)$/u.test(line)) current.unsafe = 'a symlink or unusual file mode';
      } else if (line.startsWith('deleted file mode')) current.status = 'deleted';
      else if (line.startsWith('rename from') || line.startsWith('copy from')) current.status = 'renamed';
      else if (line.startsWith('old mode') || line.startsWith('new mode')) current.unsafe = 'a file mode change';
      else if (line.startsWith('GIT binary patch') || line.startsWith('Binary files')) current.unsafe = 'a binary change';
    }
    if (line.startsWith('@@')) { inHunk = true; continue; }
    if (inHunk && line.startsWith('-')) current.removedLines += 1;
    if (inHunk && line.startsWith('+')) current.addedLines += 1;
  }
  return files;
}

/**
 * Whether the patch is a shape this pipeline can verify: at least one supported test file and one source file,
 * nothing forbidden, deleted, renamed or binary, and existing test files only appended to, so the agent cannot
 * make the suite pass by weakening a test.
 */
export function gatePatch(files) {
  const reject = (reason) => ({ ok: false, reason, testFiles: [], sourceFiles: [] });
  if (files.length === 0) return reject('the patch is empty');
  for (const file of files) {
    if (file.unsafe) return reject(`${file.path} has ${file.unsafe}`);
    if (file.status === 'deleted' || file.status === 'renamed') return reject(`${file.path} is ${file.status}`);
    if (file.path.includes('..') || file.path.startsWith('/')) return reject(`${file.path} is not a plain repo path`);
    if (FORBIDDEN.some((pattern) => pattern.test(file.path))) return reject(`${file.path} is not a file a fix may change`);
  }
  const testFiles = files.filter((file) => isSupportedTest(file.path));
  const otherTests = files.filter((file) => !isSupportedTest(file.path) && TEST_LIKE.test(file.path));
  const sourceFiles = files.filter((file) => !TEST_LIKE.test(file.path));
  if (otherTests.length > 0) return reject(`${otherTests[0].path} is in a suite this pipeline cannot run`);
  if (testFiles.length === 0) return reject('the patch adds no test under tests/');
  if (sourceFiles.length === 0) return reject('the patch changes only tests');
  const edited = testFiles.find((file) => file.status === 'modified' && file.removedLines > 0);
  if (edited) return reject(`${edited.path} removes or changes existing test lines`);
  return { ok: true, reason: '', testFiles: testFiles.map((f) => f.path), sourceFiles: sourceFiles.map((f) => f.path) };
}

/** The verdict from the three runs: red on base, green with the fix, related tests green. */
export function judge({ red, green, related }) {
  if (red.code === 0) return { verified: false, reason: 'the new tests already pass on the base commit' };
  if (green.code !== 0) return { verified: false, reason: 'the new tests still fail with the fix applied' };
  if (related.code !== 0) return { verified: false, reason: 'related data tests fail with the fix applied' };
  return { verified: true, reason: 'the new tests fail on base and pass with the fix; related data tests pass' };
}

// git runs with hooks and fsmonitor off and no global or system config, so only the trusted checkout's own
// config applies. Every git call on a tree happens before any test code runs in it.
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
function git(cwd, args, extraEnv = {}) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...GIT_ENV, ...extraEnv }, maxBuffer: 256 * 1024 * 1024,
  });
}

function extract(repo, base, dir) {
  mkdirSync(dir, { recursive: true });
  const archive = spawnSync('git', ['-C', repo, 'archive', '--format=tar', base], { maxBuffer: 1024 * 1024 * 1024, env: GIT_ENV });
  if (archive.status !== 0) throw new Error(`git archive ${base} failed`);
  const untar = spawnSync('tar', ['-x', '-C', dir], { input: archive.stdout });
  if (untar.status !== 0) throw new Error('extracting the base commit failed');
}

export function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: { patch: { type: 'string' }, repo: { type: 'string' }, dir: { type: 'string' }, base: { type: 'string' }, out: { type: 'string' } },
  });
  for (const key of ['patch', 'repo', 'dir', 'base', 'out']) if (!values[key]) throw new Error(`--${key} is required`);
  if (!/^[0-9a-f]{40}$/u.test(values.base)) throw new Error('--base must be a full commit SHA');
  mkdirSync(values.out, { recursive: true });
  const write = (result) => {
    writeFileSync(join(values.out, 'verify.json'), JSON.stringify(result, null, 2));
    console.log(`Verify: ${result.status}`);
    return 0;
  };

  const patch = existsSync(values.patch) ? readFileSync(values.patch, 'utf8') : '';
  const gate = gatePatch(parsePatch(patch));
  if (!gate.ok) return write({ status: 'rejected', stage: 'gate', reason: gate.reason });

  // Two trees from the base commit, both prepared before any test runs: `red` gets only the new tests, `green`
  // gets the whole patch and a git repo of its own, which select-related-tests diffs against.
  const user = process.env.AUTOFIX_TEST_USER || '';
  const red = join(values.dir, 'red');
  const green = join(values.dir, 'green');
  extract(values.repo, values.base, red);
  extract(values.repo, values.base, green);
  const id = ['-c', 'user.name=autofix', '-c', 'user.email=autofix@invalid'];
  git(green, ['init', '-q']);
  git(green, ['add', '-A']);
  git(green, [...id, 'commit', '-q', '--no-verify', '-m', 'base']);
  const apply = (cwd, args) => git(cwd, ['apply', '--whitespace=nowarn', ...args, values.patch], { GIT_CEILING_DIRECTORIES: values.dir });
  try {
    apply(red, gate.testFiles.map((path) => `--include=${path}`));
    apply(green, []);
  } catch {
    return write({ status: 'rejected', stage: 'apply', reason: 'the patch does not apply to the base commit' });
  }
  const install = spawnSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: red, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  writeFileSync(join(values.out, 'verify-install.log'), `${install.stdout ?? ''}${install.stderr ?? ''}`);
  if (install.status !== 0) return write({ status: 'error', stage: 'install', reason: 'npm ci failed on the base commit' });
  execFileSync('cp', ['-a', join(red, 'node_modules'), join(green, 'node_modules')]);
  // The sandbox user runs the tests and may write caches inside the trees.
  if (user) execFileSync('chmod', ['-R', 'a+rwX', red, green]);

  const commands = testCommands(gate.testFiles);
  const redRun = run(commands, { cwd: red, user });
  writeFileSync(join(values.out, 'verify-red.log'), redRun.output);
  const greenRun = run(commands, { cwd: green, user });
  writeFileSync(join(values.out, 'verify-green.log'), greenRun.output);
  // Against HEAD (the base commit), the uncommitted patch is the change set test:related selects from.
  const related = greenRun.code === 0
    ? run([['node', 'scripts/select-related-tests.mjs', '--base', 'HEAD']], { cwd: green, user })
    : { code: 1, output: 'skipped: the new tests did not pass\n' };
  writeFileSync(join(values.out, 'verify-related.log'), related.output);
  const verdict = judge({ red: redRun, green: greenRun, related });
  return write({
    status: verdict.verified ? 'verified' : 'rejected',
    stage: 'tests',
    reason: verdict.reason,
    testFiles: gate.testFiles,
    sourceFiles: gate.sourceFiles,
    exits: { red: redRun.code, green: greenRun.code, related: related.code },
  });
}

// Exported for the tests: the argv the verify step runs tests with.
export { asTestUser };

if (isMainModule(import.meta.url, process.argv[1])) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

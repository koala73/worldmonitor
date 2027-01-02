#!/usr/bin/env node
// Checks the autofix agent's patch instead of trusting its report: the tests it added must fail on the base
// commit and pass with the fix, and the data tests the change can reach must pass.
//
//   AUTOFIX_TEST_USER=<account prefix> node scripts/sentry-autofix/verify.mjs \
//     --patch <file> --repo <trusted checkout> --dir <empty dir> --base <sha> --out <dir>
//
// The verify trees are fresh extracts of the base commit with their own `npm ci`, so nothing the agent touched in
// its own checkout (node_modules included) reaches the result. Each run is its own account
// (AUTOFIX_TEST_USER-red, -green, -related) owning only its own tree, and no git command runs in a tree after
// test code has. Results go to <out>/verify.json and the logs to
// <out>/verify-*.log, which the report quotes; nothing here prints patch content, because the run log is public.
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isMainModule } from '../lib/main-module.mjs';
import { asTestUser, isSupportedTest, run, testCommands } from './run-tests.mjs';

// Paths a Sentry fix has no business changing. Filters are the cheapest way to make an error disappear, and
// install, CI, runner and agent files would change what the checks themselves mean.
export const FORBIDDEN = Object.freeze([
  /(?:^|\/)package(?:-lock)?\.json$/u,
  // The runner resolves binaries from node_modules, and root dotfiles (.npmrc, .gitignore, .nvmrc) configure npm,
  // git and node, so a patch may supply neither.
  /(?:^|\/)node_modules(?:\/|$)/u,
  /^\.[^/]+$/u,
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
  /^src\/generated\//u,
  /(?:^|\/)[^/]*\.generated\.[^/]+$/u,
]);

// Source changes must be product code. Everything the test legs execute (the runners, select-related-tests and
// what it spawns, the vitest config, node_modules) lives outside these directories, so a patch cannot replace the
// machinery that judges it, and a docs or data edit cannot pass as a fix.
export const PRODUCT_CODE = /^(?:src|server|api|shared)\/(?:[^/]+\/)*[^/]+\.(?:[cm]?[jt]sx?)$/u;

const INSTALL_TIMEOUT_MS = 8 * 60_000;
const TEST_LIKE = /(?:^|\/)(?:__tests__|tests?|e2e)\/|\.test\.[cm]?[jt]sx?$|\.spec\.[cm]?[jt]sx?$/u;

/** The files a `git diff` patch touches, with what happened to each. */
export function parsePatch(text) {
  const files = [];
  let current = null;
  let inHunk = false;
  for (const line of String(text).split('\n')) {
    const header = /^diff --git a\/(.+) b\/(.+)$/u.exec(line);
    if (header) {
      current = { path: header[2], oldPath: header[1], status: 'modified', removedLines: 0, addedLines: 0, unsafe: null, hunks: [] };
      files.push(current);
      inHunk = false;
      continue;
    }
    // A header the regex cannot split (quoted or unusual paths) must not fold its lines into the previous file.
    if (line.startsWith('diff --git ')) {
      current = { path: line, oldPath: line, status: 'modified', removedLines: 0, addedLines: 0, unsafe: 'a diff header the gate cannot read', hunks: [] };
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
      // git apply writes the ---/+++ names, so they must name the file the header (and so the gate) names.
      else if (line.startsWith('--- ') || line.startsWith('+++ ')) {
        const name = line.slice(4);
        const expected = line.startsWith('--- ') ? `a/${current.oldPath}` : `b/${current.path}`;
        if (name !== '/dev/null' && name !== expected) current.unsafe ??= 'a ---/+++ name that differs from its diff header';
      }
    }
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/u.exec(line);
    if (hunk) {
      inHunk = true;
      current.hunks.push({ oldStart: Number(hunk[1]), oldLines: hunk[2] === undefined ? 1 : Number(hunk[2]), contextAfterAdd: false, sawAdd: false });
      continue;
    }
    if (!inHunk) continue;
    const last = current.hunks.at(-1);
    if (line.startsWith('-')) current.removedLines += 1;
    else if (line.startsWith('+')) { current.addedLines += 1; if (last) last.sawAdd = true; }
    else if (line.startsWith(' ') && last?.sawAdd) last.contextAfterAdd = true;
  }
  return files;
}

/**
 * Whether an existing file's hunks only add lines after its last line. Lines added anywhere else can comment
 * out or wrap an existing test without removing a line.
 */
export function appendsAtEnd(file, baseLines) {
  if (!Number.isInteger(baseLines) || file.removedLines > 0) return false;
  return file.hunks.every((h) => !h.contextAfterAdd && (h.oldLines === 0 ? h.oldStart === baseLines : h.oldStart + h.oldLines - 1 === baseLines));
}

/**
 * Whether the patch is a shape this pipeline can verify: at least one supported test file and one source file,
 * nothing forbidden, deleted, renamed or binary, and existing test files only appended to at the end, so the
 * agent cannot make the suite pass by weakening a test. `baseLineCount(path)` gives a file's line count on base.
 */
export function gatePatch(files, baseLineCount = () => null) {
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
  const outside = sourceFiles.find((file) => !PRODUCT_CODE.test(file.path));
  if (outside) return reject(`${outside.path} is not product code under src/, server/, api/ or shared/`);
  const edited = testFiles.find((file) => file.status === 'modified' && !appendsAtEnd(file, baseLineCount(file.path)));
  if (edited) return reject(`${edited.path} changes existing test lines; tests may only be appended at the end of a file`);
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

/** Files under `dir` (outside node_modules) that the base commit does not track: what the install generated. */
export function untrackedFiles(dir, tracked) {
  const found = [];
  const walk = (relative) => {
    for (const entry of readdirSync(join(dir, relative), { withFileTypes: true })) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') walk(path); }
      else if (entry.isFile() && !tracked.has(path)) found.push(path);
    }
  };
  walk('');
  return found;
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

  if (!existsSync(values.patch)) return write({ status: 'rejected', stage: 'gate', reason: 'there is no patch' });
  // The gate reads git's own diff of what the patch does, not the agent's text: the agent's patch goes onto a
  // scratch index of the base commit and git writes the canonical diff, so headerless sections, names that
  // disagree with their header or other text tricks cannot make the gate and git apply see different changes.
  mkdirSync(values.dir, { recursive: true });
  const index = { GIT_INDEX_FILE: join(values.dir, 'canonical.index') };
  const canonicalPath = join(values.dir, 'canonical.diff');
  try {
    git(values.repo, ['read-tree', values.base], index);
    git(values.repo, ['apply', '--cached', '--whitespace=nowarn', resolve(values.patch)], index);
    writeFileSync(canonicalPath, git(values.repo, ['diff', '--cached', '--no-renames', '--no-ext-diff', '--no-textconv', '--binary', values.base], index));
  } catch {
    return write({ status: 'rejected', stage: 'gate', reason: 'the patch does not apply to the base commit' });
  }
  const patch = readFileSync(canonicalPath, 'utf8');
  const baseLineCount = (path) => {
    try {
      const content = git(values.repo, ['show', `${values.base}:${path}`]);
      return content.length === 0 ? 0 : content.split('\n').length - (content.endsWith('\n') ? 1 : 0);
    } catch {
      return null;
    }
  };
  const files = parsePatch(patch);
  const gate = gatePatch(files, baseLineCount);
  if (!gate.ok) return write({ status: 'rejected', stage: 'gate', reason: gate.reason });
  // Three trees from the base commit, all prepared before any test runs: `red` gets only the new tests, `green`
  // the whole patch, and `related` only the source part plus a git repo of its own that select-related-tests
  // diffs against, so no test the agent wrote runs there. Each run is a separate account that owns only its own
  // tree, so code in one run cannot change what a later run executes.
  const prefix = process.env.AUTOFIX_TEST_USER || '';
  const trees = Object.fromEntries(['red', 'green', 'related'].map((name) => [name, {
    dir: join(values.dir, name),
    user: prefix ? `${prefix}-${name}` : '',
  }]));
  for (const { dir } of Object.values(trees)) extract(values.repo, values.base, dir);
  const id = ['-c', 'user.name=autofix', '-c', 'user.email=autofix@invalid'];
  const related = trees.related.dir;
  git(related, ['init', '-q']);
  git(related, ['add', '-A']);
  git(related, [...id, 'commit', '-q', '--no-verify', '-m', 'base']);
  const apply = (cwd, args) => git(cwd, ['apply', '--whitespace=nowarn', ...args, canonicalPath], { GIT_CEILING_DIRECTORIES: values.dir });
  try {
    apply(trees.green.dir, []);
    apply(related, gate.sourceFiles.map((path) => `--include=${path}`));
  } catch {
    return write({ status: 'rejected', stage: 'apply', reason: 'the patch does not apply to the base commit' });
  }
  // The install runs in `red` before its tests are applied, so its postinstall output (gitignored generated files
  // such as api/_inventory-facts.generated.js) comes from the base commit alone. Green and related get the same
  // node_modules and generated files.
  const install = spawnSync('npm', ['ci', '--no-audit', '--no-fund'], {
    cwd: trees.red.dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: INSTALL_TIMEOUT_MS,
  });
  writeFileSync(join(values.out, 'verify-install.log'), `${install.stdout ?? ''}${install.stderr ?? ''}`);
  if (install.status !== 0) return write({ status: 'error', stage: 'install', reason: 'npm ci failed on the base commit' });
  const tracked = new Set(git(values.repo, ['ls-tree', '-r', '-z', '--name-only', values.base]).split('\0').filter(Boolean));
  const generated = untrackedFiles(trees.red.dir, tracked);
  for (const name of ['green', 'related']) {
    // cp -a nests the install under a node_modules that already exists, which would leave that one's .bin first.
    const target = join(trees[name].dir, 'node_modules');
    if (existsSync(target)) return write({ status: 'rejected', stage: 'gate', reason: `the ${name} tree already has node_modules` });
    execFileSync('cp', ['-a', join(trees.red.dir, 'node_modules'), target]);
    for (const path of generated) {
      if (existsSync(join(trees[name].dir, path))) return write({ status: 'rejected', stage: 'gate', reason: `the patch writes ${path}, which the install generates` });
      mkdirSync(dirname(join(trees[name].dir, path)), { recursive: true });
      copyFileSync(join(trees.red.dir, path), join(trees[name].dir, path));
    }
  }
  try {
    apply(trees.red.dir, gate.testFiles.map((path) => `--include=${path}`));
  } catch {
    return write({ status: 'rejected', stage: 'apply', reason: 'the patch does not apply to the base commit' });
  }
  for (const { dir, user } of Object.values(trees)) {
    if (user) execFileSync('sudo', ['-n', 'chown', '-R', `${user}:`, dir]);
  }

  const runAs = (name, commands) => {
    const { dir, user } = trees[name];
    const result = run(commands, { cwd: dir, user });
    if (user) spawnSync('sudo', ['-n', 'pkill', '-KILL', '-u', user]);
    writeFileSync(join(values.out, `verify-${name}.log`), result.output);
    return result;
  };
  const commands = testCommands(gate.testFiles);
  const redRun = runAs('red', commands);
  const greenRun = runAs('green', commands);
  // Against HEAD (the base commit), the uncommitted patch is the change set test:related selects from.
  const relatedRun = greenRun.code === 0
    ? runAs('related', [['node', 'scripts/select-related-tests.mjs', '--base', 'HEAD', '--all']])
    : { code: 1, output: 'skipped: the new tests did not pass\n' };
  if (greenRun.code !== 0) writeFileSync(join(values.out, 'verify-related.log'), relatedRun.output);
  const verdict = judge({ red: redRun, green: greenRun, related: relatedRun });
  return write({
    status: verdict.verified ? 'verified' : 'rejected',
    stage: 'tests',
    reason: verdict.reason,
    testFiles: gate.testFiles,
    sourceFiles: gate.sourceFiles,
    exits: { red: redRun.code, green: greenRun.code, related: relatedRun.code },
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

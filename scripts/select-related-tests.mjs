#!/usr/bin/env node
// Selects the data tests a change can affect, for the local edit loop. CI still
// runs every file (`npm run test:data`, unit-shards), so this only decides what
// is worth running before a push.
//
//   npm run test:related                    # run the selected files
//   npm run test:related -- --list          # print them instead
//   npm run test:related -- --base <ref>    # compare against another base
//   npm run test:related -- --all           # run every reachable test
//
// A test is selected when it changed, when its source names a changed path, or
// when its static, dynamic, template-literal or tsconfig-aliased (`@/…`) imports
// reach a changed file. A file under tests/helpers/ that names a changed path
// is treated as changed, so the tests that import it are selected.
// Changes to the install, TypeScript config or the runner can affect every file. A
// package.json edit that only touches npm scripts (other than the data-test
// ones) or the version installs nothing, so it selects the tests that name
// package.json or a changed script instead: 71% of main's package.json commits from 2026-10-15 to
// 2026-12-24 were that kind, and each one cost a 54k-test full run locally.
// The 2026-11-09 audit checked this against two sets of reverted fixes: both
// times the selection failed exactly the files the full suite failed, in 22-60 s
// instead of about 350 s.
//
// Shared modules reach hundreds of tests through long import chains: one
// Telegram channel's rating (#13293) reached 493 files, some 14 imports away.
// When the reachable tests do not fit BUDGET_MS, the run takes the nearest ones
// and leaves the rest to CI.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, globSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './lib/main-module.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SELECT_ALL = /^(package(-lock)?\.json|tsconfig[^/]*\.json|scripts\/run-data-tests\.mjs|scripts\/select-related-tests\.mjs|scripts\/shared\/data-test-durations\.json)$/;
const TEST_FILE = /\.test\.m?[jt]s$/;
const SOURCE_FILE = /\.(m?[jt]sx?|cjs)$/;
const IMPORT_SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"`]([^'"`?$\s]+)/gm;
const RESOLVE_SUFFIXES = ['', '.ts', '.mts', '.mjs', '.js', '.cjs', '.tsx', '.json', '/index.ts', '/index.mjs', '/index.js'];
// A bare name shorter than this (index, types, utils) matches too many files.
const MIN_BASENAME = 8;
// Test time summed over files, from CI's measurements: 30 s at the runner's
// default concurrency of 4. A busy laptop took 3 times its estimate (#13293 replay).
const BUDGET_MS = 120_000;
// Always run tests this many imports away. In 111 fix commits up to 2027-01-02,
// all 179 changed tests this script could select were within 2. The audit's
// template-literal case is at 3: past the budget, CI is what catches such a test.
const MIN_HOPS = 2;

// The file patterns `npm run test:data` passes, so both commands draw on one inventory.
export function testDataPatterns(root = ROOT) {
  const script = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts['test:data'];
  return script.split(/\s+/).filter((part) => TEST_FILE.test(part));
}

export function listInventory(root = ROOT) {
  const files = testDataPatterns(root).flatMap((pattern) => globSync(pattern, { cwd: root }));
  return [...new Set(files.map((file) => file.split('\\').join('/')))].sort();
}

// tsconfig.json `paths` with a trailing `/*`, as tsx applies them: `@/*` -> `./src/*`.
// Returns null when the aliases cannot be known for certain: a config that does
// not parse once whole-line comments are dropped, or one that `extends` another
// file (which may hold the paths). Unreached tests then land at Infinity so `--all`
// runs every test and default runs leave them to CI with a warning on stderr.
export function readPathAliases(root = ROOT) {
  let text;
  try {
    text = readFileSync(join(root, 'tsconfig.json'), 'utf8');
  } catch (error) {
    // No config means no aliases; a config that exists but cannot be read is unknown.
    return error.code === 'ENOENT' ? [] : null;
  }
  let config;
  try {
    config = JSON.parse(text.replace(/^\s*\/\/.*$/gm, ''));
  } catch {
    return null;
  }
  if (config.extends) return null;
  return Object.entries(config.compilerOptions?.paths ?? {})
    .filter(([pattern, targets]) => pattern.endsWith('/*') && targets[0]?.endsWith('/*'))
    .map(([pattern, targets]) => [pattern.slice(0, -1), posix.normalize(targets[0].slice(0, -1))]);
}

// Resolves a relative or tsconfig-aliased import the way Node and tsx do. A
// changed path counts even when it no longer exists, so a test that imports a
// deleted file is selected.
function resolveImport(root, fromFile, spec, changedSet, aliases) {
  let base;
  if (spec.startsWith('./') || spec.startsWith('../')) base = posix.join(posix.dirname(fromFile), spec);
  else {
    const alias = aliases.find(([prefix]) => spec.startsWith(prefix));
    if (!alias) return null;
    base = posix.join(alias[1], spec.slice(alias[0].length));
  }
  const candidates = RESOLVE_SUFFIXES.map((suffix) => base + suffix);
  // tsx resolves `./x.js` to `./x.ts`.
  if (base.endsWith('.js')) candidates.push(base.replace(/\.js$/, '.ts'), base.replace(/\.js$/, '.tsx'));
  return candidates.find((file) => {
    const path = join(root, file);
    return existsSync(path) && statSync(path).isFile();
  }) ?? candidates.find((file) => changedSet.has(file)) ?? null;
}

// True when `needle` occurs in `text` and is not the start of a longer name
// (`src/feature` must not match `src/feature-flags`).
function namesPath(text, needle) {
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
    if (!/[\w-]/.test(text[at + needle.length] ?? '')) return true;
  }
  return false;
}

// Top-level package.json keys that change no installed package or module
// resolution, and the scripts the data-test runner itself depends on.
const INSTALL_FREE_KEYS = new Set(['scripts', 'version']);
const RUNNER_SCRIPTS = ['test:data', 'pretest:data'];
// Scripts npm ci runs while installing (npm lib/commands/ci.js): editing one
// can change what is installed.
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepublish', 'prepare', 'preprepare', 'postprepare', 'dependencies'];

// The npm scripts two package.json texts add, remove or change, when they
// differ only in installs-nothing fields. Null when the edit can change an
// install or the data-test runner, or when either text does not parse to an
// object: the caller then selects every file.
export function installFreeManifestScripts(before, after) {
  let old;
  let next;
  try {
    old = JSON.parse(before);
    next = JSON.parse(after);
  } catch {
    return null;
  }
  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!isObject(old) || !isObject(next)) return null;
  for (const key of new Set([...Object.keys(old), ...Object.keys(next)])) {
    if (!INSTALL_FREE_KEYS.has(key) && JSON.stringify(old[key]) !== JSON.stringify(next[key])) return null;
  }
  const names = new Set([...Object.keys(old.scripts ?? {}), ...Object.keys(next.scripts ?? {})]);
  // A changed script also changes every script that runs it through `npm run`,
  // directly or through others, in either version, and the script npm runs a
  // changed `pre<name>` or `post<name>` hook with.
  const affected = new Set([...names].filter((name) => old.scripts?.[name] !== next.scripts?.[name]));
  const invokes = (command, name) => typeof command === 'string' && new RegExp(`\\bnpm run(?:\\s+-\\S+)*\\s+${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w:-])`).test(command);
  for (let grew = true; grew;) {
    grew = false;
    for (const caller of names) {
      if (affected.has(caller)) continue;
      if (affected.has(`pre${caller}`) || affected.has(`post${caller}`) || [...affected].some((name) => invokes(old.scripts?.[caller], name) || invokes(next.scripts?.[caller], name))) {
        affected.add(caller);
        grew = true;
      }
    }
  }
  if ([...RUNNER_SCRIPTS, ...INSTALL_SCRIPTS].some((name) => affected.has(name))) return null;
  return [...affected].sort();
}

// `manifestScripts` is installFreeManifestScripts' answer for package.json: an
// array lets a package.json change select the tests that name the file or
// any changed script (`npm run product:facts`) instead of every test.
export function selectRelatedTests(options) {
  return [...relatedTestHops(options).keys()];
}

// Maps each selected test to its distance from the change: 0 for a changed
// test, 1 for a test that names a changed path, else the shortest import path.
// A change that can affect every test leaves the ones it does not reach at Infinity.
export function relatedTestHops({ root = ROOT, changed, inventory, manifestScripts = null, aliases = readPathAliases(root), readSource = (file) => readFileSync(join(root, file), 'utf8') }) {
  const selectsAll = (file) => SELECT_ALL.test(file) && !(Array.isArray(manifestScripts) && file === 'package.json');
  const changedSet = new Set(changed);
  const needles = new Set(changed.includes('package.json') ? manifestScripts ?? [] : []);
  for (const file of changed) {
    if (TEST_FILE.test(file)) continue;
    const stem = extname(file) ? file.slice(0, -extname(file).length) : file;
    needles.add(stem);
    if (basename(stem).length >= MIN_BASENAME) needles.add(basename(stem));
  }
  const reachesAll = aliases === null || changed.some(selectsAll);
  const read = (file) => {
    try { return readSource(file); } catch { return ''; }
  };
  // Import graph of everything the tests load, then a backward walk from the
  // changed files. Walking backward needs no per-file cache, so an import cycle
  // cannot record a partial answer for one of its members.
  const importers = new Map();
  const seen = new Set();
  const pending = [...inventory];
  while (pending.length) {
    const file = pending.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!SOURCE_FILE.test(file) || changedSet.has(file) && !existsSync(join(root, file))) continue;
    for (const match of read(file).matchAll(IMPORT_SPEC)) {
      const target = resolveImport(root, file, match[1], changedSet, aliases ?? []);
      if (!target) continue;
      if (!importers.has(target)) importers.set(target, new Set());
      importers.get(target).add(file);
      pending.push(target);
    }
  }
  const affected = new Map(changed.map((file) => [file, 0]));
  for (const file of seen) {
    if (!file.startsWith('tests/helpers/')) continue;
    const text = read(file);
    for (const needle of needles) {
      if (namesPath(text, needle)) {
        affected.set(file, 0);
        break;
      }
    }
  }
  // A Map iterates over entries added during the loop, so this is a
  // breadth-first walk and the first distance recorded is the shortest.
  for (const [file, hops] of affected) {
    for (const importer of importers.get(file) ?? []) {
      if (!affected.has(importer)) affected.set(importer, hops + 1);
    }
  }
  const selected = new Map();
  for (const test of inventory) {
    const hops = affected.get(test);
    if (hops <= 1) {
      selected.set(test, hops);
      continue;
    }
    const text = read(test);
    if ([...needles].some((needle) => namesPath(text, needle))) selected.set(test, 1);
    else if (hops !== undefined || reachesAll) selected.set(test, hops ?? Infinity);
  }
  return selected;
}

// Takes whole distances, nearest first, until the next one would not fit.
export function nearestWithinBudget(hops, durations, budgetMs = BUDGET_MS) {
  let limit = MIN_HOPS;
  let spent = 0;
  for (const distance of [...new Set(hops.values())].sort((a, b) => a - b)) {
    for (const [test, at] of hops) if (at === distance) spent += durations[test] ?? 1000;
    if (distance > MIN_HOPS && spent > budgetMs) break;
    limit = Math.max(limit, distance);
  }
  return [...hops.keys()].filter((test) => hops.get(test) <= limit);
}

function git(root, args) {
  // Drop git's hook-time variables so a call from inside a hook still reads this checkout.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', env });
}

function mergeBaseWith(root, base) {
  try {
    return git(root, ['merge-base', base, 'HEAD']).trim();
  } catch {
    throw new Error(`Cannot find a merge base with "${base}". Fetch it or pass --base <ref>.`);
  }
}

// Committed, staged, unstaged and untracked changes since the merge base with `base`.
// --no-renames lists both paths of a rename, so tests that import the old path run.
export function changedFiles(root = ROOT, base = 'origin/main') {
  const mergeBase = mergeBaseWith(root, base);
  const tracked = git(root, ['diff', '--name-only', '--no-renames', '-z', mergeBase]).split('\0');
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0');
  return [...new Set([...tracked, ...untracked].filter(Boolean))].sort();
}

// Compares the working-tree package.json with the merge base's copy, as
// installFreeManifestScripts does. A file missing on either side is an install change.
export function packageJsonInstallFreeScripts(root = ROOT, base = 'origin/main') {
  const mergeBase = mergeBaseWith(root, base);
  let before;
  let after;
  try {
    before = git(root, ['show', `${mergeBase}:package.json`]);
    after = readFileSync(join(root, 'package.json'), 'utf8');
  } catch {
    return null;
  }
  return installFreeManifestScripts(before, after);
}

// --base <ref>, --list and --all belong to this script; every other argument
// (--concurrency, --test-name-pattern, …) goes to scripts/run-data-tests.mjs.
export function parseCli(args) {
  let base = 'origin/main';
  let list = false;
  let all = false;
  const runnerArgs = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--list') list = true;
    else if (arg === '--all') all = true;
    else if (arg === '--base' || arg.startsWith('--base=')) {
      const value = arg === '--base' ? args[++index] : arg.slice('--base='.length);
      if (!value) throw new Error('--base requires a ref');
      base = value;
    } else runnerArgs.push(arg);
  }
  return { all, base, list, runnerArgs };
}

export function main(args, { root = ROOT, budgetMs = BUDGET_MS, log = console.log, warn = console.error } = {}) {
  const { all, base, list, runnerArgs } = parseCli(args);
  const changed = changedFiles(root, base);
  const inventory = listInventory(root);
  const manifestScripts = changed.includes('package.json') ? packageJsonInstallFreeScripts(root, base) : null;
  const aliases = readPathAliases(root);
  const hops = relatedTestHops({ root, changed, inventory, manifestScripts, aliases });
  const durations = all ? null : JSON.parse(readFileSync(join(root, 'scripts/shared/data-test-durations.json'), 'utf8'));
  const selected = all ? [...hops.keys()] : nearestWithinBudget(hops, durations, budgetMs);
  if (aliases === null && !all && selected.length < hops.size) {
    warn('Warning: could not read tsconfig.json path aliases; tests reached only via path aliases are left to CI. Pass --all to run every test.');
  }
  if (list) {
    if (selected.length) log(selected.join('\n'));
    return 0;
  }
  log(`Related tests: ${selected.length}/${inventory.length} files for ${changed.length} changed path(s) since ${base}`);
  if (selected.length < hops.size) log(`Left to CI: ${hops.size - selected.length} tests further away. Run them with: npm run test:related -- --all`);
  if (!selected.length) return 0;
  // The preparation `npm run test:data` gets from pretest:data. --list stays read-only.
  const dates = spawnSync(process.execPath, [join(root, 'scripts/generate-docs-page-dates.mjs')], { cwd: root, stdio: 'inherit' });
  if (dates.status !== 0) return dates.status ?? 1;
  const result = spawnSync(process.execPath, [join(root, 'scripts/run-data-tests.mjs'), ...runnerArgs, ...selected], { cwd: root, stdio: 'inherit' });
  return result.status ?? 1;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

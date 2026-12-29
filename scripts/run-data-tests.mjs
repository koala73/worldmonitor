#!/usr/bin/env node
import { closeSync, existsSync, globSync, openSync, readFileSync, statSync, writeSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { parseArgs } from 'node:util';
import { isMainModule } from './lib/main-module.mjs';

const timingPath = new URL('./shared/data-test-durations.json', import.meta.url);

// CI builds dist/ and public/pro/ once, in the unit-built-output job, instead of
// in every unit shard. A suite goes to that job when its source names the built
// trees or the guards that gate on them, or loads pro-test's own install
// (pro-test/node_modules, pro-test/vite.config), which only `npm run build:pro`
// provides in CI. Over-matching only moves a suite to the
// job that has the build; a suite that reads built output without naming it
// still fails loudly in a shard, because the shards also run with
// WM_EXPECT_BUILT_OUTPUT=1 and no build.
const BUILT_OUTPUT_REFERENCE = /built-output-guard|pro-built-output|WM_EXPECT_BUILT_OUTPUT|['"`/]dist\/|public\/pro\/|pro-test\/(?:node_modules|vite\.config)/;
const BUILT_OUTPUT_MODES = new Set(['all', 'only', 'exclude']);

export function readsBuiltOutput(source) {
  return BUILT_OUTPUT_REFERENCE.test(source);
}

export function selectByBuiltOutput(files, mode, readSource = (file) => readFileSync(file, 'utf8')) {
  if (!BUILT_OUTPUT_MODES.has(mode)) throw new Error('--built-output must be all, only or exclude');
  if (mode === 'all') return files;
  const wantBuilt = mode === 'only';
  return files.filter((file) => readsBuiltOutput(readSource(file)) === wantBuilt);
}

export function partitionTests(files, durations, total) {
  if (!Number.isSafeInteger(total) || total < 1) throw new Error('Shard count must be a positive integer');
  for (const duration of Object.values(durations)) {
    if (!Number.isFinite(duration) || duration <= 0) throw new Error('Test durations must be positive numbers');
  }
  const estimate = (file) => durations[file] ?? 1000;
  const ordered = [...new Set(files)].sort((a, b) => estimate(b) - estimate(a) || (a < b ? -1 : a > b ? 1 : 0));
  const shards = Array.from({ length: total }, () => ({ files: [], duration: 0 }));
  for (const file of ordered) {
    const shard = shards.reduce((least, next) => next.duration < least.duration ? next : least);
    shard.files.push(file);
    shard.duration += estimate(file);
  }
  return shards.map(({ files: selected }) => selected);
}

// One entry of the recap printed after a failing run: where the test is, its
// name, and the error it failed with. A parent that failed only because a
// subtest did is left out; the subtest has its own entry.
function describeFailure({ file, line, name, details }) {
  const error = details?.error;
  if (error?.failureType === 'subtestsFailed') return undefined;
  const path = file ? relative(process.cwd(), file).split(sep).join('/') : '(unknown file)';
  const location = line ? `${path}:${line}` : path;
  const cause = error?.cause;
  const message = cause instanceof Error
    ? `${cause.name}${cause.code ? ` [${cause.code}]` : ''}: ${cause.message}`
    : typeof cause === 'string' && cause ? cause : String(error?.message ?? error);
  const heading = file && name === file ? location : `${location} › ${name}`;
  return `${heading}\n${message.trimEnd().split('\n').map((text) => `    ${text}`.trimEnd()).join('\n')}\n`;
}

export async function main(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      shard: { type: 'string' },
      concurrency: { type: 'string', default: '4' },
      list: { type: 'boolean', default: false },
      exclude: { type: 'string', multiple: true, default: [] },
      'built-output': { type: 'string', default: 'all' },
      timings: { type: 'string' },
      // Estimates to place files by. CI passes the newest ones its previous
      // runs measured (see unit-shards in test.yml); every shard of a run must
      // read the same file or the shards would not partition the inventory.
      durations: { type: 'string' },
      'test-name-pattern': { type: 'string' },
      // Milliseconds one file may run. The slowest measured file takes ~36s, and
      // a single test already fails at 120s, so 300s only catches files that
      // never exit.
      'file-timeout': { type: 'string', default: '300000' },
    },
  });
  if (!/^[1-9]\d*$/.test(values.concurrency) || !Number.isSafeInteger(Number(values.concurrency))) {
    throw new Error('Concurrency must be a positive integer');
  }
  if (!/^[1-9]\d*$/.test(values['file-timeout']) || !Number.isSafeInteger(Number(values['file-timeout']))) {
    throw new Error('--file-timeout must be a positive integer of milliseconds');
  }
  const fileTimeout = Number(values['file-timeout']);
  let index = 1;
  let total = 1;
  if (values.shard) {
    const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(values.shard);
    if (!match) throw new Error('Shard must be INDEX/TOTAL (for example 1/2)');
    [index, total] = match.slice(1).map(Number);
    if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || index > total) {
      throw new Error('Shard index must be between 1 and TOTAL');
    }
  }
  if (!positionals.length) throw new Error('Supply test files or globs');
  const files = selectByBuiltOutput([...new Set(positionals.flatMap((pattern) => {
    const matches = (existsSync(pattern) && statSync(pattern).isFile() ? [pattern] : globSync(pattern))
      .map((file) => file.split(sep).join('/'));
    if (!matches.length) throw new Error(`No test files match ${pattern}`);
    return matches;
  }))].filter((file) => !values.exclude.includes(file)), values['built-output']);
  if (!files.length) throw new Error(`No test files remain for --built-output=${values['built-output']}`);
  const durations = JSON.parse(readFileSync(values.durations ?? timingPath, 'utf8'));
  if (!durations || typeof durations !== 'object' || Array.isArray(durations)) {
    throw new Error('Test durations must be an object of file paths to milliseconds');
  }
  if (total > files.length) throw new Error('Shard count exceeds the test file count');
  const selected = partitionTests(files, durations, total)[index - 1];
  if (!selected.length) throw new Error('The selected shard contains no test files');
  if (values.list) {
    console.log(JSON.stringify(selected));
    return 0;
  }
  console.log(`Data tests: ${selected.length}/${files.length} files, shard ${index}/${total}, concurrency ${values.concurrency}`);
  const env = { ...process.env };
  // This is a new test run, even when a contract test invokes the CLI.
  delete env.NODE_TEST_CONTEXT;
  const timingFd = values.timings ? openSync(values.timings, 'w') : undefined;
  let success = false;
  // node:test's `timeout` is per test. A file whose tests all pass but which
  // leaves a handle open (a timer, a socket) never exits, and the run waits on
  // it silently until the CI job is killed. Abort the run and name the file.
  const abort = new AbortController();
  const running = new Map();
  let overdue = [];
  const failures = [];
  const watchdog = setInterval(() => {
    const now = Date.now();
    overdue = [...running].filter(([, started]) => now - started > fileTimeout).map(([file]) => file);
    if (overdue.length) abort.abort();
  }, Math.min(5000, fileTimeout));
  try {
    const events = run({
      files: selected.map((file) => resolve(file)),
      concurrency: Number(values.concurrency),
      timeout: 120000,
      execArgv: ['--import', 'tsx'],
      testNamePatterns: values['test-name-pattern'],
      env,
      signal: abort.signal,
    });
    // A file-level test is the one whose name is its own path.
    events.on('test:dequeue', (data) => {
      if (data.file && data.name === data.file) running.set(data.file, Date.now());
    });
    events.on('test:complete', (data) => {
      if (data.file && data.name === data.file) running.delete(data.file);
    });
    events.on('test:fail', (data) => {
      const failure = describeFailure(data);
      if (failure) failures.push(failure);
    });
    events.on('test:summary', (data) => {
      if (!data.file) success = data.success;
      if (timingFd !== undefined) writeSync(timingFd, `${JSON.stringify({
        file: data.file ? relative(process.cwd(), data.file).split(sep).join('/') : null,
        duration_ms: data.duration_ms,
        counts: data.counts,
        success: data.success,
      })}\n`);
    });
    await pipeline(events, new spec(), process.stdout, { end: false });
    // The spec reporter ends stdout with its own list of failures, but a shard
    // log once ended without it and only the timing artifact named the file
    // (#12380). Repeat each failed test and its error on stderr after the run.
    if (failures.length) {
      process.stderr.write(`\nData tests failed (${failures.length}):\n${failures.join('')}`);
    }
    if (overdue.length) {
      for (const file of overdue) {
        console.error(`Data test file still running after --file-timeout=${fileTimeout}ms (a test hung or a handle was left open): ${relative(process.cwd(), file).split(sep).join('/')}`);
      }
      return 1;
    }
    return success ? 0 : 1;
  } finally {
    clearInterval(watchdog);
    if (timingFd !== undefined) closeSync(timingFd);
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

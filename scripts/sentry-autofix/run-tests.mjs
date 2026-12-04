#!/usr/bin/env node
// Runs WorldMonitor test files as the sandbox user, for the Sentry autofix agent and its verify step.
//
//   AUTOFIX_TARGET=<repo dir> [AUTOFIX_TEST_USER=<user>] node scripts/sentry-autofix/run-tests.mjs <test files>
//
// A test the agent writes is arbitrary code, so the argument check below is not the boundary. The boundary is
// the user: with AUTOFIX_TEST_USER set (the workflow sets it), every test runs as that other account under
// `env -i`, so it cannot read this process's environment, which holds ANTHROPIC_API_KEY, through /proc. The
// argument check keeps the agent to the two suites the verify step knows how to run.
import { spawnSync } from 'node:child_process';
import { isMainModule } from '../lib/main-module.mjs';

export const DATA_TEST = /^tests\/[A-Za-z0-9][A-Za-z0-9._-]*\.test\.(?:mjs|mts)$/u;
export const DOM_TEST = /^tests\/dom\/[A-Za-z0-9][A-Za-z0-9._-]*\.test\.(?:mts|ts)$/u;
export const isSupportedTest = (path) => DATA_TEST.test(path) || DOM_TEST.test(path);

const TIMEOUT_MS = 10 * 60_000;
const OUTPUT_TAIL_LINES = 200;

/** The commands that run these files, one per suite; throws on any other path. */
export function testCommands(files) {
  if (!Array.isArray(files) || files.length === 0) throw new Error('Supply at least one test file');
  const bad = files.filter((file) => !isSupportedTest(file));
  if (bad.length > 0) {
    throw new Error(`Only tests/*.test.{mjs,mts} and tests/dom/*.test.mts can run here, not: ${bad.join(', ')}`);
  }
  const data = files.filter((file) => DATA_TEST.test(file));
  const dom = files.filter((file) => DOM_TEST.test(file));
  return [
    ...(data.length ? [['node', 'scripts/run-data-tests.mjs', ...data]] : []),
    ...(dom.length ? [['npx', '--no-install', 'vitest', 'run', '--config', 'vitest.dom.config.mts', ...dom]] : []),
  ];
}

/**
 * argv wrapped to run as `user` with an empty environment. git inside the tree (select-related-tests reads it)
 * would refuse a checkout another user owns, so safe.directory comes in through the environment.
 */
export function asTestUser(argv, user, path = process.env.PATH ?? '/usr/bin:/bin') {
  const env = [
    `PATH=${path}`, 'CI=1', 'NODE_OPTIONS=--max-old-space-size=4096',
    'GIT_CONFIG_COUNT=1', 'GIT_CONFIG_KEY_0=safe.directory', 'GIT_CONFIG_VALUE_0=*',
  ];
  if (!user) return ['env', '-i', `HOME=${process.env.HOME ?? '/tmp'}`, ...env, ...argv];
  return ['sudo', '-n', '-u', user, '-H', 'env', '-i', `HOME=/home/${user}`, ...env, ...argv];
}

/** Runs each command in `cwd`; returns the first non-zero exit (or 0) and the combined output. */
export function run(commands, { cwd, user, timeout = TIMEOUT_MS } = {}) {
  let output = '';
  for (const argv of commands) {
    const [cmd, ...args] = asTestUser(argv, user);
    const result = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024 });
    output += `$ ${argv.join(' ')}\n${result.stdout ?? ''}${result.stderr ?? ''}`;
    if (result.error) return { code: 124, output: `${output}\n${result.error.message}\n` };
    if (result.status !== 0) return { code: result.status ?? 1, output };
  }
  return { code: 0, output };
}

export const tail = (text, lines = OUTPUT_TAIL_LINES) => text.split('\n').slice(-lines).join('\n');

if (isMainModule(import.meta.url, process.argv[1])) {
  try {
    const cwd = process.env.AUTOFIX_TARGET;
    if (!cwd) throw new Error('AUTOFIX_TARGET is required');
    const { code, output } = run(testCommands(process.argv.slice(2)), { cwd, user: process.env.AUTOFIX_TEST_USER });
    process.stdout.write(`${tail(output)}\nexit ${code}\n`);
    process.exitCode = code === 0 ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;

export function listWorkingTreeFiles(rootDir, { env } = {}) {
  const opts = {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
    timeout: GIT_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    ...(env ? { env } : {}),
  };
  const deleted = new Set(
    execFileSync('git', ['ls-files', '-z', '--deleted'], opts).split('\0').filter(Boolean),
  );
  const paths = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], opts)
    .split('\0')
    .filter((path) => path && !path.endsWith('/'));
  return [...new Set(paths)].filter((path) => !deleted.has(path));
}

export function copyWorkingTree(sourceRoot, targetRoot, { env } = {}) {
  copyFiles(sourceRoot, targetRoot, listWorkingTreeFiles(sourceRoot, { env }));
}

// Other test files running concurrently write and remove short-lived files in
// the repo (bundle-runner's scripts/fixtures/_bundle-fixture-*.mjs). A path
// listed above can be gone by the time it is copied; it is no longer part of
// the working tree, so skip it instead of failing the caller's test.
export function copyFiles(sourceRoot, targetRoot, paths) {
  for (const path of paths) {
    const source = join(sourceRoot, path);
    mkdirSync(dirname(join(targetRoot, path)), { recursive: true });
    try {
      cpSync(source, join(targetRoot, path), { recursive: true, verbatimSymlinks: true });
    } catch (error) {
      if (error?.code === 'ENOENT' && !existsSync(source)) continue;
      throw error;
    }
  }
}

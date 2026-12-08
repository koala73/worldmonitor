import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const GIT_MAX_BUFFER = 64 * 1024 * 1024;

export function listWorkingTreeFiles(rootDir, { env } = {}) {
  const opts = { cwd: rootDir, encoding: 'utf8', maxBuffer: GIT_MAX_BUFFER, ...(env ? { env } : {}) };
  const deleted = new Set(
    execFileSync('git', ['ls-files', '-z', '--deleted'], opts).split('\0').filter(Boolean),
  );
  const paths = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], opts)
    .split('\0')
    .filter((path) => path && !path.endsWith('/'));
  return [...new Set(paths)].filter((path) => !deleted.has(path));
}

export function copyWorkingTree(sourceRoot, targetRoot, { env } = {}) {
  for (const path of listWorkingTreeFiles(sourceRoot, { env })) {
    mkdirSync(dirname(join(targetRoot, path)), { recursive: true });
    cpSync(join(sourceRoot, path), join(targetRoot, path), { recursive: true, verbatimSymlinks: true });
  }
}

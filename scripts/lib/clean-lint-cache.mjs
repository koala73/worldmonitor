import { execFileSync } from 'node:child_process';
import { hash, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const digest = value => hash('sha256', value);

// Local CLI runs only. Re-read every input, but reuse successful checks for
// identical bytes. Keep one generation per worktree, outside the source tree.
export function cleanLintCache(root, checker) {
  let path;
  let version;
  try {
    const dir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: root, encoding: 'utf8' }).trimEnd();
    path = join(dir, `wm-${basename(fileURLToPath(checker))}.json`);
    version = [process.version, ts.version, digest(readFileSync(checker)), digest(readFileSync(import.meta.filename))].join(':');
    // Node may have loaded older code before a checkout replaced either
    // module. Check after reading both fingerprints. A later edit leaves
    // this process with the old fingerprint, which the next run rejects.
    if (statSync(checker).ctimeMs >= performance.timeOrigin
      || statSync(import.meta.filename).ctimeMs >= performance.timeOrigin) return null;
  } catch {
    return null;
  }

  let prior = new Map();
  try {
    const [checksum, data] = readFileSync(path, 'utf8').split('\n');
    if (checksum === digest(version + data)) prior = new Map(JSON.parse(data));
  } catch { /* Missing or damaged cache. Run the checks normally. */ }

  const next = new Map();
  return {
    key: (file, code) => digest(`${file}\0${code}`),
    get(key) {
      const count = prior.get(key);
      if (!Number.isSafeInteger(count) || count < 0) return undefined;
      next.set(key, count);
      return count;
    },
    remember(key, count = 0) {
      next.set(key, count);
    },
    save() {
      const data = JSON.stringify([...next]);
      const temp = `${path}.${randomUUID()}`;
      try {
        writeFileSync(temp, `${digest(version + data)}\n${data}`, { flag: 'wx', mode: 0o600 });
        renameSync(temp, path);
      } catch {
        // A read-only checkout still gets the same lint result.
        try { unlinkSync(temp); } catch { /* No temporary file to remove. */ }
      }
    },
  };
}

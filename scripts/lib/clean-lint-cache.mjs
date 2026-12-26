import { execFileSync } from 'node:child_process';
import { hash, randomUUID } from 'node:crypto';
import { constants, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const digest = value => hash('sha256', value);
const checkout = dirname(dirname(import.meta.dirname));

function moduleChanged(file) {
  if (realpathSync.native(file) !== file) return true;
  // Renaming a prepared directory can preserve every file timestamp inside
  // it. Check the path up through the checkout, including scripts/lib.
  for (let entry = file; ; entry = dirname(entry)) {
    if (statSync(entry).ctimeMs >= performance.timeOrigin) return true;
    if (entry === checkout || dirname(entry) === entry) return false;
  }
}

// Local CLI runs only. Re-read every input, but reuse successful checks for
// identical bytes. Keep one generation per worktree, outside the source tree.
export function cleanLintCache(root, checker) {
  let path;
  let version;
  try {
    const dir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: root, encoding: 'utf8' }).trimEnd();
    const modules = [fileURLToPath(checker), import.meta.filename];
    path = join(dir, `wm-${basename(modules[0])}.json`);
    // Node resolves module paths at load time. A replacement link can point
    // at an older file, so its target's change time alone cannot detect it.
    const fingerprints = modules.map(file => digest(readFileSync(file, {
      flag: constants.O_RDONLY | constants.O_NOFOLLOW,
    })));
    if (modules.some(moduleChanged)) return null;
    version = [process.version, ts.version, ...fingerprints].join(':');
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

// Safari before 16.4 (iOS 15 and 16.0-16.3) has no regex lookbehind. A
// lookbehind literal fails the whole module at parse time, and a lookbehind
// built with `new RegExp` throws where it runs, so one pattern can take down a
// lazy chunk (WORLDMONITOR-1HP: breaking-news alerts; WORLDMONITOR-1JE: the
// orbital imagery viewer). Browser code must not use lookbehind at all.
//
// Coverage is the browser's real reach: every source file under src/, plus
// every repository file src/ imports, directly or through other files
// (shared/ re-exports from scripts/shared/, for example). Server-only modules
// are left alone. Tree-shaking may drop an unused pattern from today's bundle,
// but the next import of its function would ship it, so reach is the bar.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src');
const SOURCE_EXT = /\.(?:ts|tsx|mts|js|mjs)$/;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const LOOKBEHIND = /\(\?<[=!]/;
// Repository-relative path with forward slashes on every platform.
const repoPath = (file) => relative(ROOT, file).split(sep).join('/');
// Quoted specifiers, and template literals without substitutions, which Vite
// bundles like quoted ones.
const IMPORT_SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(?:'([^']+)'|"([^"]+)"|`([^`$]+)`)/g;

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...walk(path));
    else if (SOURCE_EXT.test(name) && !TEST_FILE.test(name) && !name.endsWith('.d.ts')) out.push(path);
  }
  return out;
}

function resolveImport(fromFile, specifier) {
  let base;
  if (specifier.startsWith('@/')) base = join(SRC, specifier.slice(2));
  else if (specifier.startsWith('.')) base = resolve(dirname(fromFile), specifier);
  else return null;
  const stem = base.replace(/\.(?:js|mjs|ts|mts)$/, '');
  for (const candidate of [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.js`, `${stem}.mjs`, join(base, 'index.ts'), join(base, 'index.js')]) {
    if (existsSync(candidate) && statSync(candidate).isFile() && !candidate.endsWith('.d.ts')) return candidate;
  }
  return null;
}

function browserReachableFiles() {
  const seen = new Set(walk(SRC));
  const queue = [...seen];
  while (queue.length > 0) {
    const file = queue.pop();
    for (const [, single, double, template] of readFileSync(file, 'utf8').matchAll(IMPORT_SPECIFIER)) {
      const target = resolveImport(file, single ?? double ?? template);
      if (!target || seen.has(target)) continue;
      if (!target.startsWith(`${ROOT}${sep}`) || target.includes(`${sep}node_modules${sep}`) || !SOURCE_EXT.test(target)) continue;
      seen.add(target);
      queue.push(target);
    }
  }
  return [...seen].sort();
}

describe('browser regexes', () => {
  const files = browserReachableFiles();

  it('reaches the shared modules the dashboard imports', () => {
    const reached = new Set(files.map(repoPath));
    assert.ok(reached.has('shared/running-tally.js'), 'the import walk no longer follows src/ into shared/');
    assert.ok(reached.has('src/services/orbital/place-search.ts'));
    assert.ok(reached.has('scripts/shared/story-identity.js'), 'the import walk no longer follows shared/ re-exports into scripts/shared/');
  });

  it('use no lookbehind, which Safari before 16.4 rejects', () => {
    const offenders = [];
    for (const file of files) {
      readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
        if (LOOKBEHIND.test(line)) offenders.push(`${repoPath(file)}:${index + 1}`);
      });
    }
    assert.deepEqual(offenders, [], `lookbehind in browser code (rewrite without (?<= or (?<!):\n${offenders.join('\n')}`);
  });
});

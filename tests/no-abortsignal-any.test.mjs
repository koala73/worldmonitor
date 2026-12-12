// A fetch whose signal came from AbortSignal.any kills Vercel's edge worker
// process, and Vercel keeps routing to the dead worker (2026-12-12 outage,
// #12270). Reproduced on previews: 6,000 fetches with a hand-linked signal left
// the worker alive, the same fetches with AbortSignal.any killed it. Code an
// edge function can load links signals with api/_abort-signal.js instead.
//
// "Can load" is the import graph, not a folder: server/ imports modules under
// src/ and shared/, so the guard follows every relative import from server/
// and api/.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = /\.(ts|mts|js|mjs|cjs)$/;
const TEST_FILE = /\.test\.(ts|mts|js|mjs)$/;
const EXTENSIONS = ['.ts', '.mts', '.js', '.mjs', '.cjs'];
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
const ANY_CALL = /AbortSignal\s*\.\s*any\s*\(/;

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '__tests__') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(path);
    else if (SOURCE.test(entry.name) && !TEST_FILE.test(entry.name)) yield path;
  }
}

function isFile(path) {
  return existsSync(path) && statSync(path).isFile();
}

export function resolveRelativeImport(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier);
  const stem = base.replace(/\.(js|mjs|cjs)$/, '');
  const candidates = [
    base,
    ...EXTENSIONS.map((ext) => base + ext),
    ...EXTENSIONS.map((ext) => stem + ext),
    ...EXTENSIONS.map((ext) => join(base, `index${ext}`)),
  ];
  return candidates.find((candidate) => SOURCE.test(candidate) && isFile(candidate)) ?? null;
}

function edgeReachableFiles() {
  const seen = new Set();
  const queue = ['server', 'api'].flatMap((dir) => [...sourceFiles(join(root, dir))]);
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const match of readFileSync(file, 'utf8').matchAll(SPECIFIER)) {
      const target = resolveRelativeImport(file, match[1]);
      if (target && !seen.has(target) && !target.includes('/node_modules/')) queue.push(target);
    }
  }
  return [...seen].sort();
}

describe('AbortSignal.any stays out of edge-reachable code', () => {
  const files = edgeReachableFiles();

  it('follows imports out of server/ and api/', () => {
    const outside = files.filter((file) => !/^(server|api)\//.test(relative(root, file)));
    assert.ok(outside.some((file) => relative(root, file).startsWith('src/')), 'expected src/ modules in the graph');
    assert.ok(outside.some((file) => relative(root, file).startsWith('shared/')), 'expected shared/ modules in the graph');
  });

  it('no file an edge function can load calls AbortSignal.any', () => {
    const offenders = [];
    for (const file of files) {
      readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
        if (ANY_CALL.test(line)) offenders.push(`${relative(root, file)}:${index + 1}`);
      });
    }
    assert.deepEqual(
      offenders,
      [],
      'AbortSignal.any kills the Vercel edge worker. Use linkAbortSignals or anyAbortSignal from api/_abort-signal.js.',
    );
  });
});

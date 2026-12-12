// A fetch whose signal came from AbortSignal.any kills Vercel's edge worker
// process, and Vercel keeps routing to the dead worker (2026-12-12 outage,
// #12270). Reproduced on previews: 6,000 fetches with a hand-linked signal left
// the worker alive, the same fetches with AbortSignal.any killed it. Server and
// API code links signals with shared/abort-signal.js instead.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = /\.(ts|mts|js|mjs|cjs)$/;
const TEST_FILE = /\.test\.(ts|mts|js|mjs)$/;

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '__tests__') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(path);
    else if (SOURCE.test(entry.name) && !TEST_FILE.test(entry.name)) yield path;
  }
}

describe('AbortSignal.any stays out of edge-reachable code', () => {
  it('no file under server/ or api/ calls AbortSignal.any', () => {
    const offenders = [];
    for (const dir of ['server', 'api']) {
      for (const file of sourceFiles(join(root, dir))) {
        const lines = readFileSync(file, 'utf8').split('\n');
        lines.forEach((line, index) => {
          if (/AbortSignal\s*\.\s*any\s*\(/.test(line)) offenders.push(`${relative(root, file)}:${index + 1}`);
        });
      }
    }
    assert.deepEqual(
      offenders,
      [],
      'AbortSignal.any kills the Vercel edge worker. Use linkAbortSignals or anyAbortSignal from shared/abort-signal.js.',
    );
  });
});

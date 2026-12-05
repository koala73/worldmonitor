#!/usr/bin/env node
// Uphill edge metrics: bundled size of every tracked Vercel Edge API function.
//
// Reuses `listEdgeFunctionEntries` from scripts/check-edge-function-bundles.mjs
// with its default full tracked inventory (including top-level TS Edge routes
// like api/ask.ts, not just the legacy CI allowlist). Minified raw and gzip
// sizes surface functions approaching Vercel's Edge bundle ceiling (e.g.
// api/mcp) and cold-start regressions on hot endpoints like api/bootstrap.

import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';
import { listEdgeFunctionEntries } from '../../../scripts/check-edge-function-bundles.mjs';

const out = process.env.UPHILL_METRICS;
if (!out) {
  console.error('edge: UPHILL_METRICS is not set; run this through `npx uphill`.');
  process.exit(2);
}

const root = process.cwd();
const entries = listEdgeFunctionEntries(root);
if (entries.length === 0) {
  console.error('edge: no tracked edge function entrypoints found.');
  process.exit(1);
}

const outStemFor = (file) => {
  const ext = path.posix.extname(file);
  return `${file.slice(0, -ext.length)}-${ext.slice(1)}`;
};
const stemCounts = new Map();
for (const file of entries) {
  const stem = file.slice(0, -path.posix.extname(file).length);
  stemCounts.set(stem, (stemCounts.get(stem) ?? 0) + 1);
}
const outToName = new Map(
  entries.map((file) => {
    const stem = file.slice(0, -path.posix.extname(file).length);
    return [outStemFor(file), (stemCounts.get(stem) ?? 0) > 1 ? file : stem];
  }),
);

const outdir = path.join(root, '.uphill-edge-virtual-out');
const result = await build({
  absWorkingDir: root,
  entryPoints: entries.map((file) => ({
    in: file,
    out: outStemFor(file),
  })),
  outdir,
  write: false,
  bundle: true,
  minify: true,
  format: 'esm',
  platform: 'browser',
  logLevel: 'error',
});

const rows = result.outputFiles
  .map((output) => {
    const rel = path.relative(outdir, output.path).replace(/\\/g, '/').replace(/\.js$/, '');
    const name = outToName.get(rel) ?? rel;
    const raw = output.contents.length;
    const gz = gzipSync(output.contents, { level: 9 }).length;
    return { name, raw, gz };
  })
  .sort((a, b) => b.raw - a.raw || a.name.localeCompare(b.name));

const maxRaw = rows[0].raw;
const maxGz = Math.max(...rows.map((row) => row.gz));
const sortedRawAsc = rows.map((row) => row.raw).sort((a, b) => a - b);
const p90Idx = Math.min(sortedRawAsc.length - 1, Math.ceil(sortedRawAsc.length * 0.9) - 1);
const p90Raw = sortedRawAsc[p90Idx];
const totalRaw = rows.reduce((sum, row) => sum + row.raw, 0);

const lines = [
  `max-edge-js ${maxRaw}B`,
  `max-edge-js-gzip ${maxGz}B`,
  `p90-edge-js ${p90Raw}B`,
  `total-edge-js ${totalRaw}B`,
];

for (const row of rows) {
  lines.push(`edge-entry ${row.name} ${row.raw}B`);
}

appendFileSync(out, `${lines.join('\n')}\n`);

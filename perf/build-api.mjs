#!/usr/bin/env node
/**
 * Builds production-minified bundles of the hot WorldMonitor Edge RPC domain
 * handlers using esbuild (same bundler and target semantics as Vercel Edge).
 */
import { build } from 'esbuild';
import { mkdirSync, rmSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const outDir = resolve(__dirname, '.dist');

export const HOT_DOMAINS = [
  { name: 'conflict', entry: 'api/conflict/v1/[rpc].ts' },
  { name: 'unrest', entry: 'api/unrest/v1/[rpc].ts' },
  { name: 'military', entry: 'api/military/v1/[rpc].ts' },
  { name: 'intelligence', entry: 'api/intelligence/v1/[rpc].ts' },
  { name: 'news', entry: 'api/news/v1/[rpc].ts' },
];

export async function buildHotDomains({ quiet = false } = {}) {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const startedAt = performance.now();
  await Promise.all(
    HOT_DOMAINS.map(({ name, entry }) =>
      build({
        entryPoints: [resolve(repoRoot, entry)],
        outfile: resolve(outDir, `${name}.mjs`),
        bundle: true,
        minify: true,
        format: 'esm',
        platform: 'node',
        target: 'node24',
        define: {
          'process.env.NODE_ENV': '"production"',
        },
        banner: {
          js: 'import { createRequire as __perfCreateRequire } from "node:module"; const require = __perfCreateRequire(import.meta.url);',
        },
        logLevel: 'silent',
      }),
    ),
  );
  const elapsedMs = Math.round(performance.now() - startedAt);
  if (!quiet) {
    console.log(`[perf:build] Built ${HOT_DOMAINS.length} production domain bundles into perf/.dist in ${elapsedMs}ms`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await buildHotDomains();
}

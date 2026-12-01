import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import ts from 'typescript';

import {
  appendSkewProtectionQuery,
  createSkewProtectionRenderBuiltUrl,
  resolveVercelSkewDeploymentId,
  rewriteChunkModuleSpecifiers,
  shiftSourceMapMappings,
} from '../shared/vercel-skew-protection.ts';

function parseWithTs(code: string) {
  return ts.createSourceFile('chunk.js', code, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
}

const VLQ_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function decodeLineGenCols(lineMapping: string): number[] {
  const cols: number[] = [];
  let genCol = 0;
  for (const seg of lineMapping.split(',')) {
    if (!seg) continue;
    let result = 0;
    let shift = 0;
    for (let i = 0; i < seg.length; i += 1) {
      const digit = VLQ_CHARS.indexOf(seg[i]!);
      result += (digit & 31) << shift;
      shift += 5;
      if ((digit & 32) === 0) break;
    }
    const delta = (result & 1) === 1 ? -(result >>> 1) : (result >>> 1);
    genCol += delta;
    cols.push(genCol);
  }
  return cols;
}

describe('Vercel Skew Protection helpers', () => {
  it('enables only when VERCEL_SKEW_PROTECTION_ENABLED=1 and VERCEL_DEPLOYMENT_ID is valid', () => {
    assert.equal(resolveVercelSkewDeploymentId({}), null);
    assert.equal(resolveVercelSkewDeploymentId({ VERCEL_DEPLOYMENT_ID: 'dpl_abc123' }), null);
    assert.equal(
      resolveVercelSkewDeploymentId({ VERCEL_SKEW_PROTECTION_ENABLED: '0', VERCEL_DEPLOYMENT_ID: 'dpl_abc123' }),
      null,
    );
    assert.equal(
      resolveVercelSkewDeploymentId({ VERCEL_SKEW_PROTECTION_ENABLED: '1', VERCEL_DEPLOYMENT_ID: '' }),
      null,
    );
    assert.equal(
      resolveVercelSkewDeploymentId({ VERCEL_SKEW_PROTECTION_ENABLED: '1', VERCEL_DEPLOYMENT_ID: 'dpl_bad?x=1' }),
      null,
    );
    assert.equal(
      resolveVercelSkewDeploymentId({ VERCEL_SKEW_PROTECTION_ENABLED: '1', VERCEL_DEPLOYMENT_ID: ' dpl_muc6HNuA5L2PCWf1YwFTkJkSGu6X ' }),
      'dpl_muc6HNuA5L2PCWf1YwFTkJkSGu6X',
    );
  });

  it('appends ?dpl= cleanly without duplicating it or breaking hashes', () => {
    assert.equal(
      appendSkewProtectionQuery('/assets/WidgetChatModal-Cj01IpjG.js', 'dpl_123'),
      '/assets/WidgetChatModal-Cj01IpjG.js?dpl=dpl_123',
    );
    assert.equal(
      appendSkewProtectionQuery('/assets/font.woff2?v=1#hash', 'dpl_123'),
      '/assets/font.woff2?v=1&dpl=dpl_123#hash',
    );
    assert.equal(
      appendSkewProtectionQuery('/assets/main.js?dpl=dpl_existing', 'dpl_123'),
      '/assets/main.js?dpl=dpl_existing',
    );
  });

  it('renderBuiltUrl tags only built assets/ files with ?dpl=', () => {
    const renderBuiltUrl = createSkewProtectionRenderBuiltUrl('dpl_123');
    assert.equal(
      renderBuiltUrl('assets/main-AbC12345.js', { hostId: 'index.html', hostType: 'html', type: 'asset', ssr: false }),
      '/assets/main-AbC12345.js?dpl=dpl_123',
    );
    assert.equal(
      renderBuiltUrl('assets/dashboard-styles-AbC12345.css', { hostId: 'index.html', hostType: 'html', type: 'asset', ssr: false }),
      '/assets/dashboard-styles-AbC12345.css?dpl=dpl_123',
    );
    assert.equal(
      renderBuiltUrl('assets/MapContainer-AbC12345.css', { hostId: 'assets/main-AbC12345.js', hostType: 'js', type: 'asset', ssr: false }),
      '/assets/MapContainer-AbC12345.css?dpl=dpl_123',
    );
    assert.equal(
      renderBuiltUrl('favico/favicon.ico', { hostId: 'index.html', hostType: 'html', type: 'public', ssr: false }),
      undefined,
    );
    assert.equal(
      renderBuiltUrl('offline.html', { hostId: 'index.html', hostType: 'html', type: 'asset', ssr: false }),
      undefined,
    );
  });

  it('rewrites static imports, re-exports, and dynamic imports inside emitted JS chunks while leaving non-imports untouched', () => {
    const input = [
      'import { a } from "./shared-11111111.js";',
      'import "./side-22222222.js";',
      'export { b } from "../assets/reexp-33333333.js";',
      'export * from "./all-44444444.mjs";',
      'const literal = "import(\'./not-real-55555555.js\')";',
      'const load = () => __vitePreload(() => import("./WidgetChatModal-Cj01IpjG.js"), deps);',
      'const ext = () => import("https://cdn.example.com/lib.js");',
      'const already = () => import("./done-66666666.js?dpl=dpl_old");',
    ].join('\n');

    const result = rewriteChunkModuleSpecifiers(input, 'dpl_123', parseWithTs);
    assert.ok(result, 'expected rewrite result');
    assert.equal(
      result.code,
      [
        'import { a } from "./shared-11111111.js?dpl=dpl_123";',
        'import "./side-22222222.js?dpl=dpl_123";',
        'export { b } from "../assets/reexp-33333333.js?dpl=dpl_123";',
        'export * from "./all-44444444.mjs?dpl=dpl_123";',
        'const literal = "import(\'./not-real-55555555.js\')";',
        'const load = () => __vitePreload(() => import("./WidgetChatModal-Cj01IpjG.js?dpl=dpl_123"), deps);',
        'const ext = () => import("https://cdn.example.com/lib.js");',
        'const already = () => import("./done-66666666.js?dpl=dpl_old");',
      ].join('\n'),
    );
    assert.equal(result.edits.length, 5);
  });

  it('shifts sourcemap generated columns after every inserted ?dpl= suffix', () => {
    const line = 'import"./a.js";const x=import("./b.js");console.log(x);';
    const rewritten = rewriteChunkModuleSpecifiers(line, 'dpl_123', parseWithTs);
    assert.ok(rewritten);
    // Original generated cols: 0 (`import`), 15 (`const`), 40 (`console`).
    // VLQ deltas: 0 -> AAAA, +15 -> eAAA, +25 -> yBAAA.
    const originalMappings = 'AAAA,eAAA,yBAAA';
    assert.deepEqual(decodeLineGenCols(originalMappings), [0, 15, 40]);

    const shifted = shiftSourceMapMappings(originalMappings, line, rewritten.edits);
    const suffixLen = '?dpl=dpl_123'.length;
    // Col 0 is before both edits, col 15 is after the first edit (+12), col 40 is after both (+24).
    assert.deepEqual(decodeLineGenCols(shifted), [0, 15 + suffixLen, 40 + suffixLen * 2]);
  });

  it('returns null when a chunk has no relative JS module specifiers to rewrite', () => {
    const input = 'export const answer = 42;\nconst text = "./not-an-import.js";\n';
    assert.equal(rewriteChunkModuleSpecifiers(input, 'dpl_123', parseWithTs), null);
  });
});

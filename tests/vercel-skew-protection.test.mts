import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  appendSkewProtectionQuery,
  createSkewProtectionRenderBuiltUrl,
  createVercelSkewProtectionPlugin,
  patchVitePreloadHelperCssCheck,
  resolveVercelSkewDeploymentId,
  rewriteChunkModuleSpecifiers,
  shiftSourceMapMappings,
} from '../shared/vercel-skew-protection.ts';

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

  it('patches Vite preload helper CSS detection to tolerate ?dpl= queries and throws if the helper shape changes', () => {
    const viteSnippet = 'function check(dep) { const isCss = dep.endsWith(".css"); return isCss; }';
    const patched = patchVitePreloadHelperCssCheck(viteSnippet);
    assert.match(patched, /dep\.split\(\/\[\?#\]\/, 1\)\[0\]\.endsWith\("\.css"\)/);

    const check = new Function(`${patched}; return check;`)() as (dep: string) => boolean;
    assert.equal(check('/assets/maplibre-abc12345.css?dpl=dpl_123'), true);
    assert.equal(check('/assets/maplibre-abc12345.css#hash'), true);
    assert.equal(check('/assets/maplibre-abc12345.css'), true);
    assert.equal(check('/assets/chunk-abc12345.js?dpl=dpl_123'), false);

    assert.throws(
      () => patchVitePreloadHelperCssCheck('function unrelated() { return false; }'),
      /Expected `dep\.endsWith\("\.css"\)`/,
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

    const result = rewriteChunkModuleSpecifiers(input, 'dpl_123');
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

  it('rewrites static-only chunks without dynamic import() via the top-level statement fast path', () => {
    const input = [
      'import { x } from "./static-a1b2c3d4.js";',
      'export { y } from "./reexp-e5f6a7b8.mjs";',
      'const note = "./not-a-module.js";',
      'export const z = x + note.length;',
    ].join('\n');

    const result = rewriteChunkModuleSpecifiers(input, 'dpl_456');
    assert.ok(result, 'expected rewrite result for static-only chunk');
    assert.equal(
      result.code,
      [
        'import { x } from "./static-a1b2c3d4.js?dpl=dpl_456";',
        'export { y } from "./reexp-e5f6a7b8.mjs?dpl=dpl_456";',
        'const note = "./not-a-module.js";',
        'export const z = x + note.length;',
      ].join('\n'),
    );
    assert.equal(result.edits.length, 2);
  });

  it('shifts sourcemap generated columns across single-line and multi-line edits while preserving untouched lines', () => {
    const code = [
      'const untouched = 1;',
      'import"./a.js";const x=import("./b.js");console.log(x);',
      'export const tail = x;',
    ].join('\n');
    const rewritten = rewriteChunkModuleSpecifiers(code, 'dpl_123');
    assert.ok(rewritten);
    // Line 0: col 0, 6 (`AAAA,MAAA`) — untouched.
    // Line 1: cols 0 (`import`), 15 (`const`), 40 (`console`) -> `AAAA,eAAA,yBAAA`.
    // Line 2: col 0, 7 (`AAAA,OAAA`) — untouched.
    const originalMappings = 'AAAA,MAAA;AAAA,eAAA,yBAAA;AAAA,OAAA';
    const shifted = shiftSourceMapMappings(originalMappings, code, rewritten.edits);
    const [line0, line1, line2] = shifted.split(';');
    const suffixLen = '?dpl=dpl_123'.length;

    assert.equal(line0, 'AAAA,MAAA');
    assert.deepEqual(decodeLineGenCols(line1!), [0, 15 + suffixLen, 40 + suffixLen * 2]);
    assert.equal(line2, 'AAAA,OAAA');
  });

  it('returns null when a chunk has no relative JS module specifiers to rewrite', () => {
    const input = 'export const answer = 42;\nconst text = "./not-an-import.js";\n';
    assert.equal(rewriteChunkModuleSpecifiers(input, 'dpl_123'), null);
  });

  it('plugin patches preload helper, salts chunk hashes with deploymentId, and updates bundle code and .map assets', () => {
    const plugin = createVercelSkewProtectionPlugin('dpl_prod1');

    // 1. transform hook patches \0vite/preload-helper.js and ignores other modules
    const transformFn = plugin.transform as (code: string, id: string) => { code: string; map: null } | null;
    assert.equal(transformFn('const x = 1;', 'src/main.ts'), null);
    const transformed = transformFn('const isCss = dep.endsWith(".css");', '\0vite/preload-helper.js');
    assert.ok(transformed);
    assert.match(transformed.code, /split\(\/\[\?#\]\/, 1\)\[0\]\.endsWith\("\.css"\)/);

    // 2. augmentChunkHash salts chunks that can embed ?dpl= and leaves pure leaf chunks stable
    const augmentHash = plugin.augmentChunkHash as (chunkInfo: Record<string, unknown>) => string | undefined;
    assert.equal(augmentHash({ imports: ['./dep.js'], dynamicImports: [] }), 'dpl:dpl_prod1');
    assert.equal(augmentHash({ imports: [], dynamicImports: ['./lazy.js'] }), 'dpl:dpl_prod1');
    assert.equal(
      augmentHash({ imports: [], dynamicImports: [], viteMetadata: { importedCss: new Set(['assets/a.css']) } }),
      'dpl:dpl_prod1',
    );
    assert.equal(
      augmentHash({ imports: [], dynamicImports: [], viteMetadata: { importedAssets: new Set(['assets/a.woff2']) } }),
      'dpl:dpl_prod1',
    );
    assert.equal(augmentHash({ imports: [], dynamicImports: [] }), undefined);

    // 3. generateBundle rewrites chunks with imports, updates map + .map asset, and skips assets/leaf chunks
    const genHook = plugin.generateBundle as { order: string; handler: (opts: unknown, bundle: Record<string, unknown>) => void };
    assert.equal(genHook.order, 'post');

    const chunkCode = 'import"./a.js";const x=import("./b.js");console.log(x);';
    const chunkObj = {
      type: 'chunk',
      fileName: 'assets/app-12345678.js',
      imports: ['assets/a.js'],
      dynamicImports: ['assets/b.js'],
      code: chunkCode,
      map: { version: 3, mappings: 'AAAA,eAAA,yBAAA', sources: ['app.ts'], names: [] },
    };
    const mapAsset = {
      type: 'asset',
      fileName: 'assets/app-12345678.js.map',
      source: JSON.stringify(chunkObj.map),
    };
    const leafChunk = {
      type: 'chunk',
      fileName: 'assets/leaf-12345678.js',
      imports: [],
      dynamicImports: [],
      code: 'export const leaf = "./not-rewritten.js";',
      map: null,
    };
    const cssAsset = {
      type: 'asset',
      fileName: 'assets/style-12345678.css',
      source: 'body{}',
    };

    genHook.handler({}, {
      [chunkObj.fileName]: chunkObj,
      [mapAsset.fileName]: mapAsset,
      [leafChunk.fileName]: leafChunk,
      [cssAsset.fileName]: cssAsset,
    });

    assert.equal(chunkObj.code, 'import"./a.js?dpl=dpl_prod1";const x=import("./b.js?dpl=dpl_prod1");console.log(x);');
    const suffixLen = '?dpl=dpl_prod1'.length;
    assert.deepEqual(decodeLineGenCols(chunkObj.map.mappings), [0, 15 + suffixLen, 40 + suffixLen * 2]);
    assert.equal(JSON.parse(mapAsset.source).mappings, chunkObj.map.mappings);
    assert.equal(leafChunk.code, 'export const leaf = "./not-rewritten.js";');
    assert.equal(cssAsset.source, 'body{}');
  });
});

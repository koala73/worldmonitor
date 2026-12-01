import ts from 'typescript';
import type { Plugin } from 'vite';

/**
 * Wire Vercel Skew Protection into Vite's static web build.
 *
 * Vercel's Skew Protection (configured on the project via `skewProtectionMaxAge`)
 * keeps prior deployments' static `/assets/*` available for hours after a new
 * deploy, but only when a request carries `?dpl=<VERCEL_DEPLOYMENT_ID>` (or a
 * `__vdpl` cookie / `x-deployment-id` header). Full-stack frameworks like
 * Next.js add `?dpl=` automatically; vanilla Vite does not, so a tab running an
 * older HTML shell (from Cloudflare's `/dashboard` cache or an open tab that
 * stayed on a compatible build) used to get 404s on uncached lazy chunks.
 *
 * Two halves cover the whole asset graph:
 *   1. `experimental.renderBuiltUrl` tags built `assets/*` URLs emitted into
 *      HTML (`<script>`, `<link>`), CSS (`url(...)`), and `__vitePreload` dep
 *      arrays.
 *   2. A post-build `generateBundle` plugin tags Rollup's emitted relative
 *      `.js`/`.mjs` module specifiers (static imports, re-exports, and
 *      `import(...)` calls) AFTER `vite:build-import-analysis` has already
 *      resolved `__vite__mapDeps` against bare bundle keys, and shifts the
 *      chunk's existing v3 sourcemap columns so Sentry stack symbolication
 *      stays column-accurate.
 *
 * Local, desktop, and self-hosted builds have no `VERCEL_SKEW_PROTECTION_ENABLED=1`
 * + `VERCEL_DEPLOYMENT_ID` pair, so this stays a no-op outside Vercel.
 */

const DEPLOYMENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const RELATIVE_JS_SPECIFIER_RE = /^\.\.?\/[^#]*\.m?js(?:\?[^#]*)?(?:#.*)?$/;
const VITE_PRELOAD_HELPER_ID = '\0vite/preload-helper.js';
const VITE_PRELOAD_CSS_CHECK_RE = /(\bdep)\.endsWith\((['"])\.css\2\)/;
const VLQ_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const VLQ_LOOKUP = new Int8Array(128).fill(-1);
for (let i = 0; i < VLQ_CHARS.length; i += 1) {
  VLQ_LOOKUP[VLQ_CHARS.charCodeAt(i)] = i;
}

export interface RenderBuiltUrlContext {
  hostId: string;
  hostType: 'js' | 'css' | 'html';
  type: 'public' | 'asset';
  ssr: boolean;
}

export interface TextEdit {
  start: number;
  end: number;
  replacement: string;
}

export interface SkewProtectionRewriteResult {
  code: string;
  edits: TextEdit[];
}

export function resolveVercelSkewDeploymentId(
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  if (env.VERCEL_SKEW_PROTECTION_ENABLED !== '1') return null;
  const deploymentId = env.VERCEL_DEPLOYMENT_ID?.trim();
  if (!deploymentId || !DEPLOYMENT_ID_RE.test(deploymentId)) return null;
  return deploymentId;
}

export function appendSkewProtectionQuery(url: string, deploymentId: string): string {
  const hashIndex = url.indexOf('#');
  const withoutHash = hashIndex === -1 ? url : url.slice(0, hashIndex);
  const hash = hashIndex === -1 ? '' : url.slice(hashIndex);
  const queryIndex = withoutHash.indexOf('?');
  if (queryIndex !== -1) {
    const query = withoutHash.slice(queryIndex + 1);
    if (/(?:^|&)dpl=/.test(query)) return url;
    return `${withoutHash}&dpl=${deploymentId}${hash}`;
  }
  return `${withoutHash}?dpl=${deploymentId}${hash}`;
}

export function createSkewProtectionRenderBuiltUrl(
  deploymentId: string,
): (filename: string, context: RenderBuiltUrlContext) => string | undefined {
  return (filename, { type }) => {
    if (type !== 'asset' || !filename.startsWith('assets/')) return undefined;
    return `/${appendSkewProtectionQuery(filename, deploymentId)}`;
  };
}

/**
 * Vite's `__vitePreload` helper checks `dep.endsWith(".css")` to decide between
 * `<link rel="stylesheet">` and `<link rel="modulepreload" as="script">`. When
 * `renderBuiltUrl` appends `?dpl=<deploymentId>`, strip query/hash before that
 * check so dynamically imported stylesheets still load as stylesheets.
 */
export function patchVitePreloadHelperCssCheck(code: string): string {
  if (!VITE_PRELOAD_CSS_CHECK_RE.test(code)) {
    throw new Error(
      '[wm-vercel-skew-protection] Expected `dep.endsWith(".css")` in Vite preload helper; update patchVitePreloadHelperCssCheck for this Vite version.',
    );
  }
  return code.replace(VITE_PRELOAD_CSS_CHECK_RE, '$1.split(/[?#]/, 1)[0].endsWith($2.css$2)');
}

function encodeVlq(value: number): string {
  let vlq = value < 0 ? ((-value) << 1) + 1 : value << 1;
  let encoded = '';
  do {
    let digit = vlq & 31;
    vlq >>>= 5;
    if (vlq > 0) digit |= 32;
    encoded += VLQ_CHARS[digit]!;
  } while (vlq > 0);
  return encoded;
}

function decodeFirstVlq(segment: string): { value: number; nextIndex: number } {
  let result = 0;
  let shift = 0;
  let index = 0;
  while (index < segment.length) {
    const code = segment.charCodeAt(index);
    const digit = code < 128 ? VLQ_LOOKUP[code]! : -1;
    if (digit === -1) break;
    index += 1;
    result += (digit & 31) << shift;
    shift += 5;
    if ((digit & 32) === 0) break;
  }
  const value = (result & 1) === 1 ? -(result >>> 1) : (result >>> 1);
  return { value, nextIndex: index };
}

function buildLineStartsUpTo(code: string, maxOffset: number): number[] {
  const starts = [0];
  let pos = code.indexOf('\n');
  while (pos !== -1 && pos < maxOffset) {
    starts.push(pos + 1);
    pos = code.indexOf('\n', pos + 1);
  }
  return starts;
}

function offsetToLineCol(lineStarts: readonly number[], offset: number): { line: number; col: number } {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid]! <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  const line = hi;
  return { line, col: offset - lineStarts[line]! };
}

/**
 * Shift generated column offsets in an existing v3 sourcemap `mappings` string
 * to account for single-line insertions/replacements on `originalCode`.
 *
 * Each segment's remaining VLQ fields (source, original line, original column,
 * name) are preserved verbatim because original positions did not change.
 */
export function shiftSourceMapMappings(
  mappings: string,
  originalCode: string,
  edits: readonly TextEdit[],
): string {
  if (edits.length === 0 || !mappings) return mappings;
  let maxEnd = 0;
  for (const edit of edits) {
    if (edit.end > maxEnd) maxEnd = edit.end;
  }
  const lineStarts = buildLineStartsUpTo(originalCode, maxEnd);
  const editsByLine = new Map<number, Array<{ origEndCol: number; delta: number }>>();
  for (const edit of edits) {
    const { line, col: origEndCol } = offsetToLineCol(lineStarts, edit.end);
    const delta = edit.replacement.length - (edit.end - edit.start);
    if (delta === 0) continue;
    const list = editsByLine.get(line);
    if (list) list.push({ origEndCol, delta });
    else editsByLine.set(line, [{ origEndCol, delta }]);
  }
  if (editsByLine.size === 0) return mappings;

  const lines = mappings.split(';');
  for (const [lineIndex, lineEdits] of editsByLine) {
    const rawLine = lines[lineIndex];
    if (!rawLine) continue;
    lineEdits.sort((a, b) => a.origEndCol - b.origEndCol);

    let out = '';
    let copiedThrough = 0;
    let segStart = 0;
    let origGenCol = 0;
    let prevShiftedGenCol = 0;
    let editCursor = 0;
    let cumulativeShift = 0;

    while (segStart <= rawLine.length) {
      const comma = rawLine.indexOf(',', segStart);
      const segEnd = comma === -1 ? rawLine.length : comma;
      if (segEnd > segStart) {
        const seg = rawLine.slice(segStart, segEnd);
        const { value: origDelta, nextIndex } = decodeFirstVlq(seg);
        origGenCol += origDelta;
        const shiftBefore = cumulativeShift;
        while (editCursor < lineEdits.length && lineEdits[editCursor]!.origEndCol <= origGenCol) {
          cumulativeShift += lineEdits[editCursor]!.delta;
          editCursor += 1;
        }
        const shiftedGenCol = origGenCol + cumulativeShift;
        if (cumulativeShift !== shiftBefore) {
          out += rawLine.slice(copiedThrough, segStart)
            + encodeVlq(shiftedGenCol - prevShiftedGenCol)
            + seg.slice(nextIndex);
          copiedThrough = segEnd;
        }
        prevShiftedGenCol = shiftedGenCol;
        if (editCursor >= lineEdits.length) break;
      }
      if (comma === -1) break;
      segStart = comma + 1;
    }

    if (copiedThrough > 0) {
      lines[lineIndex] = out + rawLine.slice(copiedThrough);
    }
  }
  return lines.join(';');
}

function defaultParseSourceFile(code: string): ts.SourceFile {
  return ts.createSourceFile('chunk.js', code, ts.ScriptTarget.ESNext, false, ts.ScriptKind.JS);
}

const DYNAMIC_IMPORT_RE = /\bimport\s*(?:\/\*[\s\S]*?\*\/\s*)?\(/;

export function rewriteChunkModuleSpecifiers(
  code: string,
  deploymentId: string,
): SkewProtectionRewriteResult | null {
  if ((!code.includes('.js') && !code.includes('.mjs')) || (!code.includes('./') && !code.includes('../'))) {
    return null;
  }

  const sourceFile = defaultParseSourceFile(code);
  const edits: TextEdit[] = [];

  const maybeRewriteLiteral = (node: ts.Expression | undefined): void => {
    if (!node || !ts.isStringLiteral(node)) return;
    const rawStart = node.getStart(sourceFile) + 1;
    const rawEnd = node.getEnd() - 1;
    if (rawEnd <= rawStart) return;
    const raw = code.slice(rawStart, rawEnd);
    if (!RELATIVE_JS_SPECIFIER_RE.test(raw)) return;
    const replacement = appendSkewProtectionQuery(raw, deploymentId);
    if (replacement === raw) return;
    edits.push({ start: rawStart, end: rawEnd, replacement });
  };

  if (DYNAMIC_IMPORT_RE.test(code)) {
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        maybeRewriteLiteral(node.moduleSpecifier);
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        maybeRewriteLiteral(node.arguments[0]);
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  } else {
    for (const stmt of sourceFile.statements) {
      if (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) {
        maybeRewriteLiteral(stmt.moduleSpecifier);
      }
    }
  }
  if (edits.length === 0) return null;

  edits.sort((a, b) => a.start - b.start);
  let out = '';
  let cursor = 0;
  for (const edit of edits) {
    out += code.slice(cursor, edit.start) + edit.replacement;
    cursor = edit.end;
  }
  out += code.slice(cursor);

  return { code: out, edits };
}

export function createVercelSkewProtectionPlugin(deploymentId: string): Plugin {
  return {
    name: 'wm-vercel-skew-protection',
    apply: 'build',
    enforce: 'post',
    transform(code, id) {
      if (id !== VITE_PRELOAD_HELPER_ID) return null;
      return { code: patchVitePreloadHelperCssCheck(code), map: null };
    },
    augmentChunkHash(chunkInfo) {
      const viteMeta = (chunkInfo as { viteMetadata?: { importedCss?: Set<string>; importedAssets?: Set<string> } }).viteMetadata;
      const embedsDeploymentId =
        chunkInfo.imports.length > 0
        || chunkInfo.dynamicImports.length > 0
        || (viteMeta?.importedCss?.size ?? 0) > 0
        || (viteMeta?.importedAssets?.size ?? 0) > 0;
      return embedsDeploymentId ? `dpl:${deploymentId}` : undefined;
    },
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        for (const output of Object.values(bundle)) {
          if (output.type !== 'chunk') continue;
          if (output.imports.length === 0 && output.dynamicImports.length === 0) continue;
          const originalCode = output.code;
          const rewritten = rewriteChunkModuleSpecifiers(originalCode, deploymentId);
          if (!rewritten) continue;
          output.code = rewritten.code;

          if (output.map && typeof output.map.mappings === 'string') {
            output.map.mappings = shiftSourceMapMappings(
              output.map.mappings,
              originalCode,
              rewritten.edits,
            );
            const mapAsset = bundle[`${output.fileName}.map`];
            if (mapAsset && mapAsset.type === 'asset') {
              mapAsset.source = JSON.stringify(output.map);
            }
          }
        }
      },
    },
  };
}

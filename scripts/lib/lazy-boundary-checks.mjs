import { existsSync, readFileSync, readdirSync } from 'fs';
import { basename, join, relative } from 'path';

function walkTsFiles(dir) {
  if (!existsSync(dir)) return [];
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'generated') continue;
      results.push(...walkTsFiles(full));
    } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
      results.push(full);
    }
  }
  return results;
}

function isIgnored(lines, index) {
  return (
    lines[index].includes('boundary-ignore') ||
    (index > 0 && lines[index - 1].includes('boundary-ignore'))
  );
}

/**
 * Strips TypeScript type-only `import('...')` expressions (e.g., `typeof import(...)`
 * or `: import('...').Foo`) so only runtime dynamic imports remain on a line.
 */
function stripTypeImportExpressions(line) {
  if (/^\s*(?:export\s+)?type\s+\w/.test(line)) return '';
  return line
    .replace(/\btypeof\s+import\s*\([^)]*\)/g, '')
    .replace(/:\s*import\s*\([^)]*\)/g, '')
    .replace(/<\s*import\s*\([^)]*\)/g, '')
    .replace(/\bas\s+import\s*\([^)]*\)/g, '');
}

/**
 * Rule 4: Barrel-blocked dynamic imports.
 * Any module under `src/services/` that is dynamically imported at runtime
 * (`import('@/services/<mod>')`) must not be statically re-exported by
 * `src/services/index.ts`, or Rollup merges it back into the eager barrel chunk.
 */
export function checkBarrelBlockedDynamicImports(rootDir) {
  const barrelPath = join(rootDir, 'src', 'services', 'index.ts');
  if (!existsSync(barrelPath)) return [];

  const barrelLines = readFileSync(barrelPath, 'utf8').split('\n');
  const barrelExports = new Map(); // mod -> { line, text }
  for (let i = 0; i < barrelLines.length; i++) {
    const line = barrelLines[i];
    if (isIgnored(barrelLines, i)) continue;
    const match = line.match(/^\s*export\s+(?:\*|\{[^}]*\})\s+from\s+['"]\.\/([A-Za-z0-9._-]+)['"]/);
    if (match) {
      barrelExports.set(match[1], { line: i + 1, text: line.trim() });
    }
  }
  if (barrelExports.size === 0) return [];

  const dynamicImporters = new Map(); // mod -> first relPath:line
  for (const file of walkTsFiles(join(rootDir, 'src'))) {
    const lines = readFileSync(file, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (isIgnored(lines, i)) continue;
      const cleaned = stripTypeImportExpressions(lines[i]);
      for (const m of cleaned.matchAll(/\bimport\s*\(\s*['"]@\/services\/([A-Za-z0-9._-]+)['"]\s*\)/g)) {
        const mod = m[1];
        if (!dynamicImporters.has(mod)) {
          dynamicImporters.set(mod, `${relative(rootDir, file)}:${i + 1}`);
        }
      }
    }
  }

  const violations = [];
  for (const [mod, exp] of barrelExports.entries()) {
    const importer = dynamicImporters.get(mod);
    if (importer) {
      violations.push({
        file: 'src/services/index.ts',
        line: exp.line,
        kind: 'barrel-blocked dynamic import',
        from: 'src/services/index.ts',
        to: `@/services/${mod} (dynamic import at ${importer})`,
        text: exp.text,
        remedy: `Remove the re-export of './${mod}' from src/services/index.ts and point direct callers to '@/services/${mod}' so Rollup can split the lazy chunk.`,
      });
    }
  }
  return violations;
}

function findStaticImportStart(lines, endIdx) {
  if (/^\s*import\b/.test(lines[endIdx])) return endIdx;
  if (!/\bfrom\s+['"]/.test(lines[endIdx])) return -1;
  for (let j = endIdx - 1; j >= 0; j--) {
    const prev = lines[j].trim();
    if (/^import\b/.test(prev)) return j;
    if (prev === '' || prev.endsWith(';')) return -1;
  }
  return -1;
}

function countParenDelta(text) {
  const withoutLineComment = text.replace(/\/\/.*$/, '');
  let delta = 0;
  for (const ch of withoutLineComment) {
    if (ch === '(') delta++;
    else if (ch === ')') delta--;
  }
  return delta;
}

/**
 * Rule 5: Single-entry lazy service wrappers (`src/services/*-lazy.ts`).
 * When `src/services/<name>-lazy.ts` owns a module's lazy lifecycle and teardown,
 * other files in `src/` must not import `@/services/<name>` as a value (static
 * or runtime dynamic), or teardown can miss timers/streams started by the bypass.
 */
export function checkLazyWrapperBypass(rootDir) {
  const servicesDir = join(rootDir, 'src', 'services');
  if (!existsSync(servicesDir)) return [];

  const lazyWrappers = readdirSync(servicesDir)
    .filter((name) => name.endsWith('-lazy.ts'))
    .map((name) => name.slice(0, -'-lazy.ts'.length));

  if (lazyWrappers.length === 0) return [];

  const violations = [];
  for (const file of walkTsFiles(join(rootDir, 'src'))) {
    const rel = relative(rootDir, file);
    const inServicesRoot = relative(servicesDir, file) === basename(file);
    const lines = readFileSync(file, 'utf8').split('\n');

    for (const target of lazyWrappers) {
      if (rel === `src/services/${target}-lazy.ts` || rel === `src/services/${target}.ts`) {
        continue;
      }

      const aliasRe = new RegExp(`['"]@/services/${target}['"]`);
      const relRe = inServicesRoot ? new RegExp(`['"]\\./${target}['"]`) : null;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!aliasRe.test(line) && !(relRe && relRe.test(line))) continue;

        const importStart = findStaticImportStart(lines, i);
        if (isIgnored(lines, i) || (importStart >= 0 && isIgnored(lines, importStart))) continue;

        // Allow pure `import type` statements (single-line or multiline)
        if (importStart >= 0 && /^\s*import\s+type\b/.test(lines[importStart])) continue;

        // Check static value import (single-line or multiline)
        const isStaticImport = importStart >= 0;
        // Check runtime dynamic import (after stripping type expressions)
        const cleaned = stripTypeImportExpressions(line);
        const isRuntimeDynamic = /\bimport\s*\(/.test(cleaned) && (aliasRe.test(cleaned) || (relRe && relRe.test(cleaned)));

        if (isStaticImport || isRuntimeDynamic) {
          violations.push({
            file: rel,
            line: i + 1,
            kind: 'lazy-wrapper bypass',
            from: rel,
            to: `@/services/${target} (bypasses ${target}-lazy.ts)`,
            text: line.trim(),
            remedy: `Route value imports of '@/services/${target}' through '@/services/${target}-lazy' so App.destroy() owns the module lifecycle and cleanup timers.`,
          });
        }
      }
    }
  }
  return violations;
}

/**
 * Rule 6: `DataLoaderManager.loadDataForLayer` must await every `async load*` call.
 * Prevents fire-and-forget promises when a synchronous layer loader becomes async
 * (e.g., to dynamically import its service chunk), which otherwise clears loading
 * state early and leaves chunk-download rejections unhandled.
 */
export function checkUnawaitedAsyncLayerLoaders(rootDir) {
  const loaderPath = join(rootDir, 'src', 'app', 'data-loader.ts');
  if (!existsSync(loaderPath)) return [];

  const content = readFileSync(loaderPath, 'utf8');
  const lines = content.split('\n');

  const asyncLoadMethods = new Set();
  for (const line of lines) {
    const m = line.match(/^\s*(?:private\s+|public\s+|protected\s+)?async\s+(load\w+)\s*\(/);
    if (m) asyncLoadMethods.add(m[1]);
  }
  if (asyncLoadMethods.size === 0) return [];

  const startIdx = lines.findIndex((l) => /^\s*(?:public\s+)?async\s+loadDataForLayer\s*\(/.test(l));
  if (startIdx === -1) return [];

  // Find end of loadDataForLayer by scanning until the next top-level class method
  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i++) {
    if (/^ {2}(?:private\s+|public\s+|protected\s+)?(?:async\s+)?\w+\s*\(/.test(lines[i])) {
      endIdx = i;
      break;
    }
  }

  const combinatorRe = /\b(?:await|return)\s+Promise\.(?:all|allSettled|race|any)\s*\(/;
  const violations = [];
  let awaitedCombinatorDepth = 0;

  for (let i = startIdx + 1; i < endIdx; i++) {
    const line = lines[i];
    const combinatorMatch = line.match(combinatorRe);
    const insideAwaitedCombinator = awaitedCombinatorDepth > 0 || Boolean(combinatorMatch);

    if (!isIgnored(lines, i)) {
      for (const m of line.matchAll(/\bthis\.(load\w+)\s*\(/g)) {
        const fn = m[1];
        if (!asyncLoadMethods.has(fn)) continue;
        // Accept `await this.fn(`, `return this.fn(`, or an enclosing awaited Promise.all/allSettled/race/any(...)
        const isAwaited =
          insideAwaitedCombinator ||
          new RegExp(`\\b(?:await|return)\\s+this\\.${fn}\\s*\\(`).test(line);
        if (!isAwaited) {
          violations.push({
            file: 'src/app/data-loader.ts',
            line: i + 1,
            kind: 'unawaited async layer loader',
            from: 'loadDataForLayer',
            to: `this.${fn}() (unawaited async loader)`,
            text: line.trim(),
            remedy: `Await this.${fn}() inside loadDataForLayer() so loading state and dynamic-import rejections propagate cleanly.`,
          });
        }
      }
    }

    if (awaitedCombinatorDepth > 0) {
      awaitedCombinatorDepth = Math.max(0, awaitedCombinatorDepth + countParenDelta(line));
    } else if (combinatorMatch) {
      const fromCombinator = line.slice(combinatorMatch.index);
      awaitedCombinatorDepth = Math.max(0, countParenDelta(fromCombinator));
    }
  }
  return violations;
}

export function checkLazyBoundaries(rootDir) {
  return [
    ...checkBarrelBlockedDynamicImports(rootDir),
    ...checkLazyWrapperBypass(rootDir),
    ...checkUnawaitedAsyncLayerLoaders(rootDir),
  ];
}

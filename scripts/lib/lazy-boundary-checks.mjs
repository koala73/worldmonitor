import { existsSync, readFileSync, readdirSync } from 'fs';
import { basename, join, relative } from 'path';
import ts from 'typescript';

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

function parseSource(filePath, text) {
  const lines = text.split('\n');
  const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, scriptKind);
  return { sf, lines };
}

function getLineNumber(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function isNodeIgnored(sf, lines, node) {
  const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
  const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
  if (lines[startLine]?.includes('boundary-ignore')) return true;
  if (startLine > 0 && lines[startLine - 1]?.includes('boundary-ignore')) return true;
  if (endLine !== startLine && lines[endLine]?.includes('boundary-ignore')) return true;
  return false;
}

function isTypeOnlyImportDecl(node) {
  const clause = node.importClause;
  if (!clause) return false; // side-effect `import '...'` is a runtime import
  if (clause.isTypeOnly) return true;
  if (
    !clause.name &&
    clause.namedBindings &&
    ts.isNamedImports(clause.namedBindings) &&
    clause.namedBindings.elements.length > 0 &&
    clause.namedBindings.elements.every((el) => el.isTypeOnly)
  ) {
    return true;
  }
  return false;
}

function isTypeOnlyExportDecl(node) {
  if (node.isTypeOnly) return true;
  if (
    node.exportClause &&
    ts.isNamedExports(node.exportClause) &&
    node.exportClause.elements.length > 0 &&
    node.exportClause.elements.every((el) => el.isTypeOnly)
  ) {
    return true;
  }
  return false;
}

function getRuntimeDynamicImportSpecifier(node) {
  if (
    ts.isCallExpression(node) &&
    node.expression.kind === ts.SyntaxKind.ImportKeyword &&
    node.arguments.length >= 1 &&
    ts.isStringLiteralLike(node.arguments[0])
  ) {
    return node.arguments[0].text;
  }
  return null;
}

function visitAst(node, visitor) {
  visitor(node);
  ts.forEachChild(node, (child) => visitAst(child, visitor));
}

/**
 * Rule 4: Barrel-blocked dynamic imports.
 * Any module under `src/services/` that is dynamically imported at runtime
 * (`import('@/services/<mod>')`) must not be statically re-exported as a value
 * by `src/services/index.ts`, or Rollup merges it back into the eager barrel chunk.
 */
export function checkBarrelBlockedDynamicImports(rootDir) {
  const barrelPath = join(rootDir, 'src', 'services', 'index.ts');
  if (!existsSync(barrelPath)) return [];

  const barrelText = readFileSync(barrelPath, 'utf8');
  const { sf: barrelSf, lines: barrelLines } = parseSource(barrelPath, barrelText);
  const barrelExports = new Map(); // mod -> { line, text }

  for (const stmt of barrelSf.statements) {
    if (!ts.isExportDeclaration(stmt) || !stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) {
      continue;
    }
    if (isNodeIgnored(barrelSf, barrelLines, stmt) || isTypeOnlyExportDecl(stmt)) {
      continue;
    }
    const match = stmt.moduleSpecifier.text.match(/^\.\/([A-Za-z0-9._-]+)$/);
    if (match) {
      const line = getLineNumber(barrelSf, stmt);
      barrelExports.set(match[1], { line, text: barrelLines[line - 1].trim() });
    }
  }
  if (barrelExports.size === 0) return [];

  const dynamicImporters = new Map(); // mod -> first relPath:line
  for (const file of walkTsFiles(join(rootDir, 'src'))) {
    const text = readFileSync(file, 'utf8');
    if (!text.includes('@/services/')) continue;

    const { sf, lines } = parseSource(file, text);
    visitAst(sf, (node) => {
      const spec = getRuntimeDynamicImportSpecifier(node);
      if (!spec) return;
      const match = spec.match(/^@\/services\/([A-Za-z0-9._-]+)$/);
      if (!match || isNodeIgnored(sf, lines, node)) return;
      const mod = match[1];
      if (!dynamicImporters.has(mod)) {
        dynamicImporters.set(mod, `${relative(rootDir, file)}:${getLineNumber(sf, node)}`);
      }
    });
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

/**
 * Rule 5: Single-entry lazy service wrappers (`src/services/*-lazy.ts`).
 * When `src/services/<name>-lazy.ts` owns a module's lazy lifecycle and teardown,
 * other files in `src/` must not import or re-export `@/services/<name>` as a value
 * (static or runtime dynamic), or teardown can miss timers/streams started by the bypass.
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
    const text = readFileSync(file, 'utf8');

    const candidateTargets = lazyWrappers.filter(
      (target) =>
        rel !== `src/services/${target}-lazy.ts` &&
        rel !== `src/services/${target}.ts` &&
        text.includes(target),
    );
    if (candidateTargets.length === 0) continue;

    const specToTarget = new Map();
    for (const target of candidateTargets) {
      specToTarget.set(`@/services/${target}`, target);
      if (inServicesRoot) {
        specToTarget.set(`./${target}`, target);
      }
    }

    const { sf, lines } = parseSource(file, text);
    visitAst(sf, (node) => {
      let spec = null;
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        if (!isTypeOnlyImportDecl(node)) {
          spec = node.moduleSpecifier.text;
        }
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        if (!isTypeOnlyExportDecl(node)) {
          spec = node.moduleSpecifier.text;
        }
      } else {
        spec = getRuntimeDynamicImportSpecifier(node);
      }

      if (!spec) return;
      const target = specToTarget.get(spec);
      if (!target || isNodeIgnored(sf, lines, node)) return;

      const line = getLineNumber(sf, node);
      violations.push({
        file: rel,
        line,
        kind: 'lazy-wrapper bypass',
        from: rel,
        to: `@/services/${target} (bypasses ${target}-lazy.ts)`,
        text: lines[line - 1].trim(),
        remedy: `Route value imports of '@/services/${target}' through '@/services/${target}-lazy' so App.destroy() owns the module lifecycle and cleanup timers.`,
      });
    });
  }
  return violations;
}

const PROMISE_COMBINATORS = new Set(['all', 'allSettled', 'race', 'any']);

function isPromiseCombinatorCall(node) {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === 'Promise' &&
    PROMISE_COMBINATORS.has(node.expression.name.text)
  );
}

function isCallAwaitedOrReturned(callNode) {
  let cur = callNode;
  let parent = cur.parent;
  while (parent) {
    if (ts.isAwaitExpression(parent) || ts.isReturnStatement(parent)) {
      return true;
    }
    if (ts.isCallExpression(parent) && isPromiseCombinatorCall(parent)) {
      cur = parent;
      parent = cur.parent;
      continue;
    }
    if (
      ts.isParenthesizedExpression(parent) ||
      ts.isArrayLiteralExpression(parent) ||
      ts.isConditionalExpression(parent) ||
      ts.isBinaryExpression(parent) ||
      (ts.isPropertyAccessExpression(parent) && parent.expression === cur) ||
      (ts.isCallExpression(parent) && parent.expression === cur)
    ) {
      cur = parent;
      parent = cur.parent;
      continue;
    }
    return false;
  }
  return false;
}

function hasAsyncModifier(node) {
  return Boolean(node.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.AsyncKeyword));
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

  const text = readFileSync(loaderPath, 'utf8');
  const { sf, lines } = parseSource(loaderPath, text);

  const asyncLoadMethods = new Set();
  let loadDataForLayerMethod = null;

  visitAst(sf, (node) => {
    if (!ts.isMethodDeclaration(node) || !ts.isIdentifier(node.name)) return;
    const name = node.name.text;
    if (name === 'loadDataForLayer') {
      loadDataForLayerMethod = node;
    }
    if (hasAsyncModifier(node) && /^load\w+$/.test(name)) {
      asyncLoadMethods.add(name);
    }
  });

  if (!loadDataForLayerMethod?.body || asyncLoadMethods.size === 0) return [];

  const violations = [];
  visitAst(loadDataForLayerMethod.body, (node) => {
    if (
      !ts.isCallExpression(node) ||
      !ts.isPropertyAccessExpression(node.expression) ||
      node.expression.expression.kind !== ts.SyntaxKind.ThisKeyword
    ) {
      return;
    }
    const fn = node.expression.name.text;
    if (!asyncLoadMethods.has(fn)) return;
    if (isNodeIgnored(sf, lines, node)) return;

    if (!isCallAwaitedOrReturned(node)) {
      const line = getLineNumber(sf, node);
      violations.push({
        file: 'src/app/data-loader.ts',
        line,
        kind: 'unawaited async layer loader',
        from: 'loadDataForLayer',
        to: `this.${fn}() (unawaited async loader)`,
        text: lines[line - 1].trim(),
        remedy: `Await this.${fn}() inside loadDataForLayer() so loading state and dynamic-import rejections propagate cleanly.`,
      });
    }
  });

  return violations;
}

export function checkLazyBoundaries(rootDir) {
  return [
    ...checkBarrelBlockedDynamicImports(rootDir),
    ...checkLazyWrapperBypass(rootDir),
    ...checkUnawaitedAsyncLayerLoaders(rootDir),
  ];
}

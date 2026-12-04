import { existsSync, readFileSync, readdirSync } from 'fs';
import { join, posix, relative } from 'path';
import ts from 'typescript';

function toPosix(p) {
  return p.replace(/\\/g, '/');
}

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

function hasIgnoreComment(text, ranges) {
  if (!ranges) return false;
  return ranges.some((r) => text.slice(r.pos, r.end).includes('boundary-ignore'));
}

function isNodeIgnored(sf, node) {
  const text = sf.text;
  let cur = node;
  while (cur) {
    if (
      hasIgnoreComment(text, ts.getLeadingCommentRanges(text, cur.pos)) ||
      hasIgnoreComment(text, ts.getTrailingCommentRanges(text, cur.end))
    ) {
      return true;
    }
    if (ts.isStatement(cur)) break;
    cur = cur.parent;
  }
  return false;
}

/**
 * Resolves a module specifier (`@/services/<mod>` or relative `./...`/`../...`)
 * to a top-level service module name under `src/services/<mod>` (stripping `.ts`/`.tsx`/`/index`).
 */
function resolveServiceModule(importerRelPosix, spec) {
  let resolved;
  if (spec.startsWith('@/')) {
    resolved = `src/${spec.slice(2)}`;
  } else if (spec.startsWith('./') || spec.startsWith('../')) {
    resolved = posix.normalize(posix.join(posix.dirname(importerRelPosix), spec));
  } else {
    return null;
  }
  resolved = resolved.replace(/\.(?:[cm]?ts|tsx|[cm]?js)$/, '').replace(/\/index$/, '');
  const match = resolved.match(/^src\/services\/([A-Za-z0-9._-]+)$/);
  return match ? match[1] : null;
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
 * (`import('@/services/<mod>')` or equivalent relative path) must not be statically
 * re-exported as a value by `src/services/index.ts`, or Rollup merges it back into
 * the eager barrel chunk.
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
    if (isNodeIgnored(barrelSf, stmt) || isTypeOnlyExportDecl(stmt)) {
      continue;
    }
    const mod = resolveServiceModule('src/services/index.ts', stmt.moduleSpecifier.text);
    if (mod) {
      const line = getLineNumber(barrelSf, stmt);
      barrelExports.set(mod, { line, text: barrelLines[line - 1].trim() });
    }
  }
  if (barrelExports.size === 0) return [];

  const dynamicImporters = new Map(); // mod -> first relPath:line
  for (const file of walkTsFiles(join(rootDir, 'src'))) {
    const text = readFileSync(file, 'utf8');
    if (!text.includes('import(') && !text.includes('import (')) continue;

    const rel = toPosix(relative(rootDir, file));
    const { sf } = parseSource(file, text);
    visitAst(sf, (node) => {
      const spec = getRuntimeDynamicImportSpecifier(node);
      if (!spec) return;
      const mod = resolveServiceModule(rel, spec);
      if (!mod || !barrelExports.has(mod) || isNodeIgnored(sf, node)) return;
      if (!dynamicImporters.has(mod)) {
        dynamicImporters.set(mod, `${rel}:${getLineNumber(sf, node)}`);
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
 * (static, relative, or runtime dynamic), or teardown can miss timers/streams started
 * by the bypass.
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
    const rel = toPosix(relative(rootDir, file));
    const text = readFileSync(file, 'utf8');

    const candidateTargets = new Set(
      lazyWrappers.filter(
        (target) =>
          rel !== `src/services/${target}-lazy.ts` &&
          rel !== `src/services/${target}.ts` &&
          text.includes(target),
      ),
    );
    if (candidateTargets.size === 0) continue;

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
      const target = resolveServiceModule(rel, spec);
      if (!target || !candidateTargets.has(target) || isNodeIgnored(sf, node)) return;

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
const VALUE_PASSING_BINARY_OPS = new Set([
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.QuestionQuestionToken,
]);

function isPromiseCombinatorCall(node) {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === 'Promise' &&
    PROMISE_COMBINATORS.has(node.expression.name.text)
  );
}

function getEnclosingFunction(node) {
  let cur = node.parent;
  while (cur) {
    if (ts.isFunctionLike(cur)) return cur;
    cur = cur.parent;
  }
  return null;
}

function isCallAwaitedOrReturned(callNode, ownerMethod) {
  let cur = callNode;
  let parent = cur.parent;
  while (parent) {
    if (ts.isAwaitExpression(parent)) {
      return true;
    }
    if (ts.isReturnStatement(parent)) {
      return getEnclosingFunction(parent) === ownerMethod;
    }
    if (ts.isArrayLiteralExpression(parent)) {
      // Only cross an array literal that is directly passed to Promise.all/allSettled/race/any(...)
      if (parent.parent && isPromiseCombinatorCall(parent.parent)) {
        cur = parent.parent;
        parent = cur.parent;
        continue;
      }
      return false;
    }
    if (ts.isParenthesizedExpression(parent)) {
      cur = parent;
      parent = cur.parent;
      continue;
    }
    if (ts.isConditionalExpression(parent) && (cur === parent.whenTrue || cur === parent.whenFalse)) {
      cur = parent;
      parent = cur.parent;
      continue;
    }
    if (ts.isBinaryExpression(parent)) {
      const op = parent.operatorToken.kind;
      if (VALUE_PASSING_BINARY_OPS.has(op) || (op === ts.SyntaxKind.CommaToken && cur === parent.right)) {
        cur = parent;
        parent = cur.parent;
        continue;
      }
      return false;
    }
    if (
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

  let managerClass = null;
  visitAst(sf, (node) => {
    if (!managerClass && ts.isClassDeclaration(node) && node.name?.text === 'DataLoaderManager') {
      managerClass = node;
    }
  });
  if (!managerClass) return [];

  const asyncLoadMethods = new Set();
  let loadDataForLayerMethod = null;
  for (const member of managerClass.members) {
    if (!ts.isMethodDeclaration(member) || !ts.isIdentifier(member.name)) continue;
    const name = member.name.text;
    if (name === 'loadDataForLayer') {
      loadDataForLayerMethod = member;
    }
    if (hasAsyncModifier(member) && /^load\w+$/.test(name)) {
      asyncLoadMethods.add(name);
    }
  }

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
    if (isNodeIgnored(sf, node)) return;

    if (!isCallAwaitedOrReturned(node, loadDataForLayerMethod)) {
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

#!/usr/bin/env node
// ---------------------------------------------------------------------------
// Safe event.target `.closest()` guard (#12893)
// ---------------------------------------------------------------------------
//
// Real pointer input aims at an Element, but scripts (e.g. browser extensions)
// can dispatch events on a Text node inside an element. Text nodes do not have
// `.closest()`, so casting `event.target as HTMLElement` and calling
// `.closest()` throws `TypeError: x.closest is not a function` (#12882).
//
// Using `target?.closest?.()` silences the TypeError at the cost of silently
// dropping clicks on text labels. Instead, resolve the target through
// `getEventElement()` or `closestEventTarget()` from `@/utils/event-element`.
//
// This guard walks the TypeScript AST of every source file under `src/` and
// flags any `.closest()` (or `?.closest?.()`) call whose receiver is an
// unchecked `*.target` expression, an alias/destructure initialized from an
// unchecked `*.target`, or a local helper parameter called with an unchecked
// `*.target` in the same file.

import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { isMainModule } from './lib/main-module.mjs';
import { collectTsFiles } from './lib/source-scan.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const EXEMPT_FILES = new Set(['src/utils/event-element.ts']);

export const VIOLATION_LABELS = {
  direct: 'direct event.target.closest()',
  alias: 'unchecked event.target alias .closest()',
  destructure: 'unchecked destructured target .closest()',
  optionalCall: 'optional-call event.target?.closest?.()',
  forwardedParam: 'unchecked event.target passed to local helper calling .closest()',
};

export const VIOLATION_PROBES = {
  [VIOLATION_LABELS.direct]: [
    'el.addEventListener("click", (e) => { (e.target as HTMLElement).closest(".btn"); });',
    'el.addEventListener("click", (e) => { (e.target as HTMLElement | null)?.closest(".btn"); });',
    'el.addEventListener("click", (e) => { (e.target as Element)!.closest(".btn"); });',
  ],
  [VIOLATION_LABELS.alias]: [
    'el.addEventListener("click", (e) => { const target = e.target as HTMLElement; target.closest(".btn"); });',
    'el.addEventListener("click", (e) => { const t = e.target as HTMLElement | null; if (!t) return; t.closest(".btn"); });',
    'el.addEventListener("click", (e) => { const target = e.target as HTMLElement | null; target?.closest(".btn"); });',
  ],
  [VIOLATION_LABELS.destructure]: [
    'el.addEventListener("click", (e) => { const { target } = e; (target as HTMLElement).closest(".btn"); });',
  ],
  [VIOLATION_LABELS.optionalCall]: [
    'el.addEventListener("click", (e) => { (e.target as HTMLElement | null)?.closest?.(".btn"); });',
    'el.addEventListener("click", (e) => { const target = e.target as HTMLElement | null; target?.closest?.(".btn"); });',
  ],
  [VIOLATION_LABELS.forwardedParam]: [
    'const handle = (target: HTMLElement) => target.closest(".btn"); el.addEventListener("click", (e) => handle(e.target as HTMLElement));',
  ],
};

export const SAFE_PROBES = [
  'import { closestEventTarget } from "@/utils/event-element"; el.addEventListener("click", (e) => { closestEventTarget(e.target, ".btn"); });',
  'import { getEventElement } from "@/utils/event-element"; el.addEventListener("click", (e) => { const target = getEventElement(e.target); if (!target) return; target.closest(".btn"); });',
  'el.addEventListener("click", (e) => { const target = e.target instanceof Element ? e.target : null; target?.closest(".btn"); });',
  'el.addEventListener("click", (e) => { if (!(e.target instanceof Element)) return; e.target.closest(".btn"); });',
  'el.addEventListener("click", (e) => { if (e.target instanceof Element && e.target.closest(".btn")) return; });',
  'function f(el: HTMLElement) { return el.closest(".panel"); }',
];

function unwrap(node) {
  let cur = node;
  while (
    cur &&
    (ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isSatisfiesExpression(cur))
  ) {
    cur = cur.expression;
  }
  return cur;
}

function isEventTargetExpr(node) {
  const u = unwrap(node);
  if (!ts.isPropertyAccessExpression(u) || u.name.text !== 'target') return false;
  // ResizeObserverEntry / IntersectionObserverEntry `.target` is always an Element.
  const obj = unwrap(u.expression);
  if (ts.isIdentifier(obj) && obj.text === 'entry') return false;
  return true;
}

function isInstanceofElementCheck(node, sf) {
  if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.InstanceOfKeyword) {
    return null;
  }
  const rhs = node.right.getText(sf).trim();
  if (!/^(?:HTML|SVG)?Element$/.test(rhs)) return null;
  return unwrap(node.left);
}

function collectSafeGuardsFromCondition(cond, sf, negated) {
  const u = unwrap(cond);
  const checked = new Set();

  if (!negated) {
    const target = isInstanceofElementCheck(u, sf);
    if (target) {
      checked.add(target.getText(sf));
      return checked;
    }
    if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      for (const s of collectSafeGuardsFromCondition(u.left, sf, false)) checked.add(s);
      for (const s of collectSafeGuardsFromCondition(u.right, sf, false)) checked.add(s);
    }
    return checked;
  }

  if (ts.isPrefixUnaryExpression(u) && u.operator === ts.SyntaxKind.ExclamationToken) {
    const target = isInstanceofElementCheck(unwrap(u.operand), sf);
    if (target) checked.add(target.getText(sf));
    return checked;
  }
  if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
    for (const s of collectSafeGuardsFromCondition(u.left, sf, true)) checked.add(s);
    for (const s of collectSafeGuardsFromCondition(u.right, sf, true)) checked.add(s);
  }
  return checked;
}

function alwaysExits(stmt) {
  if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt) || ts.isContinueStatement(stmt) || ts.isBreakStatement(stmt)) {
    return true;
  }
  if (ts.isBlock(stmt) && stmt.statements.length > 0) {
    return alwaysExits(stmt.statements[stmt.statements.length - 1]);
  }
  return false;
}

function isCallToSafeHelper(node) {
  const u = unwrap(node);
  if (!ts.isCallExpression(u)) return false;
  const callee = unwrap(u.expression);
  if (ts.isIdentifier(callee)) {
    return callee.text === 'getEventElement' || callee.text === 'closestEventTarget';
  }
  return false;
}

/**
 * Scan TypeScript source text for unchecked `event.target` `.closest()` calls.
 * @returns {Array<{ line: number, label: string, snippet: string }>}
 */
export function scanSource(sourceText, fileName = 'input.ts') {
  if (!sourceText.includes('.closest')) return [];

  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const violations = [];

  // Pass 1: find local functions/methods called with an unchecked `*.target` argument.
  const forwardedParamsByFn = new Map();
  function collectForwarded(node) {
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      let fnName = null;
      if (ts.isIdentifier(callee) && callee.text !== 'getEventElement' && callee.text !== 'closestEventTarget') {
        fnName = callee.text;
      } else if (ts.isPropertyAccessExpression(callee) && callee.expression.kind === ts.SyntaxKind.ThisKeyword) {
        fnName = `this.${callee.name.text}`;
      }
      if (fnName) {
        node.arguments.forEach((arg, idx) => {
          if (isEventTargetExpr(arg)) {
            if (!forwardedParamsByFn.has(fnName)) forwardedParamsByFn.set(fnName, new Set());
            forwardedParamsByFn.get(fnName).add(idx);
          }
        });
      }
    }
    ts.forEachChild(node, collectForwarded);
  }
  collectForwarded(sf);

  // Pass 2: walk AST tracking variable bindings and instanceof-Element guards.
  function visit(node, scope, guardedExprs) {
    let curScope = scope;
    let curGuarded = guardedExprs;
    if (ts.isBlock(node) || ts.isFunctionLike(node) || ts.isSourceFile(node)) {
      curScope = new Map(scope);
      curGuarded = new Set(guardedExprs);
    }

    if (ts.isFunctionLike(node)) {
      let fnName = null;
      if (ts.isFunctionDeclaration(node) && node.name) {
        fnName = node.name.text;
      } else if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) {
        fnName = `this.${node.name.text}`;
      } else if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) {
        fnName = node.parent.name.text;
      }
      const taintedIndices = fnName ? forwardedParamsByFn.get(fnName) : null;
      if (taintedIndices) {
        node.parameters.forEach((param, idx) => {
          if (taintedIndices.has(idx) && ts.isIdentifier(param.name)) {
            curScope.set(param.name.text, { safe: false, label: VIOLATION_LABELS.forwardedParam });
          }
        });
      }
    }

    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name)) {
        const init = unwrap(node.initializer);
        if (isCallToSafeHelper(init)) {
          curScope.set(node.name.text, { safe: true });
        } else if (isEventTargetExpr(init)) {
          const targetText = init.getText(sf);
          curScope.set(node.name.text, {
            safe: curGuarded.has(targetText),
            label: VIOLATION_LABELS.alias,
          });
        } else if (ts.isConditionalExpression(init)) {
          const checked = collectSafeGuardsFromCondition(init.condition, sf, false);
          if (checked.size > 0) {
            curScope.set(node.name.text, { safe: true });
          }
        }
      } else if (ts.isObjectBindingPattern(node.name)) {
        for (const el of node.name.elements) {
          const propName = el.propertyName ? el.propertyName.getText(sf) : (ts.isIdentifier(el.name) ? el.name.text : '');
          if (propName === 'target' && ts.isIdentifier(el.name)) {
            curScope.set(el.name.text, { safe: false, label: VIOLATION_LABELS.destructure });
          }
        }
      }
    }

    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      const narrowed = collectSafeGuardsFromCondition(node.left, sf, false);
      if (narrowed.size > 0) {
        visit(node.left, curScope, curGuarded);
        const rightGuarded = new Set(curGuarded);
        const rightScope = new Map(curScope);
        for (const exprText of narrowed) {
          rightGuarded.add(exprText);
          if (rightScope.has(exprText)) rightScope.set(exprText, { safe: true });
        }
        visit(node.right, rightScope, rightGuarded);
        return;
      }
    }

    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
      const narrowed = collectSafeGuardsFromCondition(node.left, sf, true);
      if (narrowed.size > 0) {
        visit(node.left, curScope, curGuarded);
        const rightGuarded = new Set(curGuarded);
        const rightScope = new Map(curScope);
        for (const exprText of narrowed) {
          rightGuarded.add(exprText);
          if (rightScope.has(exprText)) rightScope.set(exprText, { safe: true });
        }
        visit(node.right, rightScope, rightGuarded);
        return;
      }
    }

    if (ts.isConditionalExpression(node)) {
      const narrowed = collectSafeGuardsFromCondition(node.condition, sf, false);
      if (narrowed.size > 0) {
        visit(node.condition, curScope, curGuarded);
        const thenGuarded = new Set(curGuarded);
        const thenScope = new Map(curScope);
        for (const exprText of narrowed) {
          thenGuarded.add(exprText);
          if (thenScope.has(exprText)) thenScope.set(exprText, { safe: true });
        }
        visit(node.whenTrue, thenScope, thenGuarded);
        visit(node.whenFalse, curScope, curGuarded);
        return;
      }
    }

    if (ts.isIfStatement(node)) {
      const posGuards = collectSafeGuardsFromCondition(node.expression, sf, false);
      const negGuards = collectSafeGuardsFromCondition(node.expression, sf, true);

      visit(node.expression, curScope, curGuarded);

      const thenGuarded = new Set(curGuarded);
      const thenScope = new Map(curScope);
      for (const exprText of posGuards) {
        thenGuarded.add(exprText);
        if (thenScope.has(exprText)) thenScope.set(exprText, { safe: true });
      }
      visit(node.thenStatement, thenScope, thenGuarded);

      if (node.elseStatement) {
        const elseGuarded = new Set(curGuarded);
        const elseScope = new Map(curScope);
        for (const exprText of negGuards) {
          elseGuarded.add(exprText);
          if (elseScope.has(exprText)) elseScope.set(exprText, { safe: true });
        }
        visit(node.elseStatement, elseScope, elseGuarded);
      }

      if (negGuards.size > 0 && alwaysExits(node.thenStatement)) {
        for (const exprText of negGuards) {
          curGuarded.add(exprText);
          if (curScope.has(exprText)) curScope.set(exprText, { safe: true });
        }
      }
      return;
    }

    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'closest') {
        const recv = unwrap(callee.expression);
        const isOptionalCall = Boolean(node.questionDotToken);
        let label = null;

        if (isEventTargetExpr(recv)) {
          if (isOptionalCall) {
            label = VIOLATION_LABELS.optionalCall;
          } else if (!curGuarded.has(recv.getText(sf))) {
            label = VIOLATION_LABELS.direct;
          }
        } else if (ts.isIdentifier(recv)) {
          const binding = curScope.get(recv.text);
          if (binding && !binding.safe) {
            label = isOptionalCall ? VIOLATION_LABELS.optionalCall : binding.label;
          }
        }

        if (label) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          violations.push({
            line: line + 1,
            label,
            snippet: node.getText(sf).replace(/\s+/g, ' ').slice(0, 100),
          });
        }
      }
    }

    ts.forEachChild(node, (child) => visit(child, curScope, curGuarded));
  }

  visit(sf, new Map(), new Set());
  return violations;
}

export function scanRepository(rootDir = REPO_ROOT) {
  const srcDir = path.join(rootDir, 'src');
  const files = collectTsFiles(srcDir, { readdirSync, lstatSync, join: path.join });
  const results = [];

  for (const file of files) {
    const rel = path.relative(rootDir, file).split(path.sep).join('/');
    if (EXEMPT_FILES.has(rel)) continue;
    const text = readFileSync(file, 'utf8');
    const violations = scanSource(text, rel);
    for (const v of violations) {
      results.push({ file: rel, ...v });
    }
  }
  return results;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const violations = scanRepository(REPO_ROOT);
  if (violations.length > 0) {
    console.error(`[safe-event-target] Found ${violations.length} unchecked event.target .closest() call(s) in src/:`);
    for (const v of violations) {
      console.error(`  ${v.file}:${v.line} [${v.label}] ${v.snippet}`);
    }
    console.error('\nUse getEventElement() or closestEventTarget() from @/utils/event-element instead.');
    process.exit(1);
  }
  console.log('[safe-event-target] Clean: 0 unchecked event.target .closest() calls in src/.');
}

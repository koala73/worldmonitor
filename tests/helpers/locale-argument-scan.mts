import ts from 'typescript';

const FORMAT_METHODS = new Set(['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString']);

export function lacksLocale(argument: ts.Expression | undefined): boolean {
  if (!argument || ts.isObjectLiteralExpression(argument)) return true;
  if (ts.isIdentifier(argument)) return argument.text === 'undefined';
  return ts.isArrayLiteralExpression(argument) && argument.elements.length === 0;
}

const isIntl = (receiver: ts.Expression): boolean =>
  (ts.isPropertyAccessExpression(receiver) ? receiver.name : receiver).getText() === 'Intl';

export const fixesLocale = (argument: ts.Expression | undefined): boolean =>
  !!argument && ts.isStringLiteralLike(argument);

export function formatCalls(
  source: string,
  matches: (argument: ts.Expression | undefined) => boolean,
  scriptKind: ts.ScriptKind = ts.ScriptKind.TS,
): number[] {
  const file = ts.createSourceFile('scan.ts', source, ts.ScriptTarget.Latest, true, scriptKind);
  const lines: number[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && ts.isPropertyAccessExpression(node.expression)) {
      const { expression: receiver, name } = node.expression;
      const formats = FORMAT_METHODS.has(name.text)
        || (isIntl(receiver) && name.text.endsWith('Format'));
      // Reading the browser's time zone is not formatting.
      const readsOptions = ts.isPropertyAccessExpression(node.parent) && node.parent.name.text === 'resolvedOptions';
      if (formats && !readsOptions && matches(node.arguments?.[0])) {
        lines.push(file.getLineAndCharacterOfPosition(node.getStart()).line + 1);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return lines;
}

export const callsWithoutLocale = (source: string, scriptKind: ts.ScriptKind = ts.ScriptKind.TS): number[] =>
  formatCalls(source, lacksLocale, scriptKind);

const EMBEDDED_FORMAT_HINT = /toLocale(?:Date|Time)?String|Intl\.\w*Format/;

function templateTextWithLineOffsets(file: ts.SourceFile, node: ts.TemplateExpression): string {
  let out = node.head.text;
  let cursor = node.head.getEnd();
  for (const span of node.templateSpans) {
    const exprEnd = span.literal.getStart(file);
    const gap = file.text.slice(cursor, exprEnd);
    const newlines = gap.match(/\n/g)?.length ?? 0;
    out += (newlines > 0 ? '\n'.repeat(newlines) : '') + '0';
    out += span.literal.text;
    cursor = span.literal.getEnd();
  }
  return out;
}

/**
 * Finds locale-less formatting calls in both outer TypeScript code and
 * embedded inline JS stored inside string or template literals.
 */
export function callsWithoutLocaleIncludingEmbedded(source: string): number[] {
  const file = ts.createSourceFile('scan.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found = new Set<number>(callsWithoutLocale(source, ts.ScriptKind.TS));

  const visit = (node: ts.Node): void => {
    if (ts.isNoSubstitutionTemplateLiteral(node) || ts.isStringLiteral(node)) {
      if (EMBEDDED_FORMAT_HINT.test(node.text)) {
        const startLine = file.getLineAndCharacterOfPosition(node.getStart(file)).line;
        for (const line of callsWithoutLocale(node.text, ts.ScriptKind.JS)) {
          found.add(startLine + line);
        }
      }
      return;
    }
    if (ts.isTemplateExpression(node)) {
      const raw = file.text.slice(node.getStart(file), node.getEnd());
      if (EMBEDDED_FORMAT_HINT.test(raw)) {
        const startLine = file.getLineAndCharacterOfPosition(node.getStart(file)).line;
        const reconstructed = templateTextWithLineOffsets(file, node);
        for (const line of callsWithoutLocale(reconstructed, ts.ScriptKind.JS)) {
          found.add(startLine + line);
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(file);
  return [...found].sort((a, b) => a - b);
}

import ts from 'typescript';

const FORMAT_METHODS = new Set(['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString']);

export function lacksLocale(argument: ts.Expression | undefined): boolean {
  if (!argument) return true;
  if (ts.isParenthesizedExpression(argument)) return lacksLocale(argument.expression);
  if (ts.isSpreadElement(argument)) {
    return ts.isArrayLiteralExpression(argument.expression) && argument.expression.elements.length > 0
      ? lacksLocale(argument.expression.elements[0])
      : true;
  }
  if (ts.isObjectLiteralExpression(argument) || ts.isVoidExpression(argument)) return true;
  if (ts.isIdentifier(argument)) return argument.text === 'undefined';
  return ts.isArrayLiteralExpression(argument) && argument.elements.length === 0;
}

const isIntl = (receiver: ts.Expression): boolean =>
  (ts.isPropertyAccessExpression(receiver) ? receiver.name : receiver).getText() === 'Intl';

export const fixesLocale = (argument: ts.Expression | undefined): boolean =>
  !!argument && ts.isStringLiteralLike(argument);

function formatCallOffsets(
  source: string,
  matches: (argument: ts.Expression | undefined) => boolean,
  scriptKind: ts.ScriptKind = ts.ScriptKind.TS,
): { file: ts.SourceFile; offsets: number[] } {
  const file = ts.createSourceFile('scan.ts', source, ts.ScriptTarget.Latest, true, scriptKind);
  const offsets: number[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && ts.isPropertyAccessExpression(node.expression)) {
      const { expression: receiver, name } = node.expression;
      const formats = FORMAT_METHODS.has(name.text)
        || (isIntl(receiver) && name.text.endsWith('Format'));
      // Reading the browser's time zone is not formatting.
      const readsOptions = ts.isPropertyAccessExpression(node.parent) && node.parent.name.text === 'resolvedOptions';
      if (formats && !readsOptions && matches(node.arguments?.[0])) {
        offsets.push(node.getStart(file));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { file, offsets };
}

export function formatCalls(
  source: string,
  matches: (argument: ts.Expression | undefined) => boolean,
  scriptKind: ts.ScriptKind = ts.ScriptKind.TS,
): number[] {
  const { file, offsets } = formatCallOffsets(source, matches, scriptKind);
  return offsets.map((offset) => file.getLineAndCharacterOfPosition(offset).line + 1);
}

export const callsWithoutLocale = (source: string, scriptKind: ts.ScriptKind = ts.ScriptKind.TS): number[] =>
  formatCalls(source, lacksLocale, scriptKind);

const EMBEDDED_FORMAT_HINT = /toLocale(?:Date|Time)?String|Intl\.\w*Format/;

interface DecodedSegment {
  text: string;
  lines: number[];
}

function appendDecodedRaw(raw: string, startLine: number, out: DecodedSegment): void {
  let rawLine = startLine;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1]!;
      if (next === '\r' || next === '\n') {
        if (next === '\r' && raw[i + 2] === '\n') i++;
        rawLine++;
        i++;
        continue;
      }
      let decoded: string;
      if (next === 'n') { decoded = '\n'; i++; }
      else if (next === 'r') { decoded = '\r'; i++; }
      else if (next === 't') { decoded = '\t'; i++; }
      else if (next === 'b') { decoded = '\b'; i++; }
      else if (next === 'f') { decoded = '\f'; i++; }
      else if (next === 'v') { decoded = '\v'; i++; }
      else if (next === '0') { decoded = '\0'; i++; }
      else if (next === 'x' && /^[0-9a-fA-F]{2}$/.test(raw.slice(i + 2, i + 4))) {
        decoded = String.fromCharCode(parseInt(raw.slice(i + 2, i + 4), 16));
        i += 3;
      } else if (next === 'u' && raw[i + 2] === '{') {
        const end = raw.indexOf('}', i + 3);
        if (end !== -1 && /^[0-9a-fA-F]+$/.test(raw.slice(i + 3, end))) {
          decoded = String.fromCodePoint(parseInt(raw.slice(i + 3, end), 16));
          i = end;
        } else {
          decoded = next;
          i++;
        }
      } else if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(raw.slice(i + 2, i + 6))) {
        decoded = String.fromCharCode(parseInt(raw.slice(i + 2, i + 6), 16));
        i += 5;
      } else {
        decoded = next;
        i++;
      }
      out.text += decoded;
      for (let k = 0; k < decoded.length; k++) out.lines.push(rawLine);
      continue;
    }
    if (ch === '\r' && raw[i + 1] === '\n') {
      out.text += '\n';
      out.lines.push(rawLine);
      rawLine++;
      i++;
      continue;
    }
    out.text += ch;
    out.lines.push(rawLine);
    if (ch === '\n' || ch === '\r') rawLine++;
  }
}

function decodeTemplateWithSourceLines(file: ts.SourceFile, node: ts.TemplateExpression): DecodedSegment {
  const out: DecodedSegment = { text: '', lines: [] };
  const headStart = node.head.getStart(file) + 1;
  const headEnd = node.head.getEnd() - 2;
  const headLine = file.getLineAndCharacterOfPosition(headStart).line + 1;
  appendDecodedRaw(file.text.slice(headStart, headEnd), headLine, out);
  for (const span of node.templateSpans) {
    const exprLine = file.getLineAndCharacterOfPosition(span.expression.getStart(file)).line + 1;
    const inserted = ts.isStringLiteralLike(span.expression) ? span.expression.text : '0';
    out.text += inserted;
    for (let k = 0; k < inserted.length; k++) out.lines.push(exprLine);
    const litStart = span.literal.getStart(file) + 1;
    const trimEnd = ts.isTemplateMiddle(span.literal) ? 2 : 1;
    const litEnd = span.literal.getEnd() - trimEnd;
    const litLine = file.getLineAndCharacterOfPosition(litStart).line + 1;
    appendDecodedRaw(file.text.slice(litStart, litEnd), litLine, out);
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
        const innerStart = node.getStart(file) + 1;
        const innerEnd = node.getEnd() - 1;
        const startLine = file.getLineAndCharacterOfPosition(innerStart).line + 1;
        const decoded: DecodedSegment = { text: '', lines: [] };
        appendDecodedRaw(file.text.slice(innerStart, innerEnd), startLine, decoded);
        for (const offset of formatCallOffsets(decoded.text, lacksLocale, ts.ScriptKind.JS).offsets) {
          found.add(decoded.lines[offset] ?? startLine);
        }
      }
      return;
    }
    if (ts.isTemplateExpression(node)) {
      const raw = file.text.slice(node.getStart(file), node.getEnd());
      if (EMBEDDED_FORMAT_HINT.test(raw)) {
        const decoded = decodeTemplateWithSourceLines(file, node);
        const fallbackLine = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
        for (const offset of formatCallOffsets(decoded.text, lacksLocale, ts.ScriptKind.JS).offsets) {
          found.add(decoded.lines[offset] ?? fallbackLine);
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(file);
  return [...found].sort((a, b) => a - b);
}

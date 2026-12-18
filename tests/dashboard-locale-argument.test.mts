import assert from 'node:assert/strict';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import ts from 'typescript';
import { collectTsFiles } from '../scripts/lib/source-scan.mjs';

// Without a locale these calls format in the browser's language, so a Turkish
// dashboard on an English browser mixes "100,000" with "2.500" (#12615). Pass
// getLocale() for dashboard text, or 'en-US' where the text is English only.

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FORMAT_METHODS = new Set(['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString']);

// Calls that fix a language on purpose, by file. Dashboard text uses getLocale().
const FIXED_LOCALE_CALLS: Record<string, number> = {
  // English-only output.
  'src/app/country-intel.ts': 1, // model context
  'src/components/CountryBriefOutput.ts': 4, // country export
  'src/components/CountryDeepDivePanel.ts': 3, // untranslated sentences
  'src/components/SpeciesComebackPanel.ts': 1, // chart default
  'src/components/claim-card.ts': 1, // /verify
  'src/plugin-country-main.ts': 1,
  'src/plugin-main.ts': 1,
  'src/plugin-market-main.ts': 2,
  'src/services/notifications-settings.ts': 1, // untranslated trial sentence
  'src/services/pro-business-upgrade-copy.ts': 2, // matches the /pro prices
  'src/verify-main.ts': 1,
  // Parts that code reads or lays out itself.
  'src/components/MapPopup.ts': 1,
  'src/components/OrbitalImageViewer.ts': 1,
  'src/components/WorldClockPanel.ts': 1,
  'src/components/nq-catalysts-content.ts': 1,
  'src/services/daily-market-brief.ts': 3,
  'src/services/orbital/local-time.ts': 1,
  'src/utils/place-time-zone.ts': 1,
};

function lacksLocale(argument: ts.Expression | undefined): boolean {
  // An options object in the locale's place is ignored.
  if (!argument || ts.isObjectLiteralExpression(argument)) return true;
  if (ts.isIdentifier(argument)) return argument.text === 'undefined';
  return ts.isArrayLiteralExpression(argument) && argument.elements.length === 0;
}

/** `Intl`, or `globalThis.Intl` and the like. */
const isIntl = (receiver: ts.Expression): boolean =>
  (ts.isPropertyAccessExpression(receiver) ? receiver.name : receiver).getText() === 'Intl';

const fixesLocale = (argument: ts.Expression | undefined): boolean => !!argument && ts.isStringLiteralLike(argument);

/** Lines of the formatting calls whose locale argument matches. */
function formatCalls(source: string, matches: (argument: ts.Expression | undefined) => boolean): number[] {
  const file = ts.createSourceFile('scan.ts', source, ts.ScriptTarget.Latest, true);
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

const callsWithoutLocale = (source: string): number[] => formatCalls(source, lacksLocale);

function dashboardSources(): { file: string; source: string }[] {
  const files = collectTsFiles(path.join(ROOT, 'src'), { readdirSync, lstatSync, join: path.join })
    .map((file: string) => path.relative(ROOT, file).split(path.sep).join('/'))
    .filter((file: string) => !file.startsWith('src/generated/'));
  assert.ok(files.length > 700, `scanned only ${files.length} files`);
  return files.map((file: string) => ({ file, source: readFileSync(path.join(ROOT, file), 'utf8') }));
}

describe('number and date formatting names its locale (#12615)', () => {
  it('recognizes a missing locale in each form', () => {
    for (const source of [
      'n.toLocaleString();',
      'n?.toLocaleString();',
      'd.toLocaleDateString(undefined, { month: "short" });',
      'd.toLocaleTimeString([], { hour: "2-digit" });',
      'n.toLocaleString({ maximumFractionDigits: 2 });',
      'new Intl.NumberFormat();',
      'Intl.DateTimeFormat(undefined, {}).format(d);',
      'new Intl.RelativeTimeFormat(undefined);',
      'new globalThis.Intl.NumberFormat();',
      'window.Intl.DateTimeFormat(undefined).format(d);',
    ]) assert.deepEqual(callsWithoutLocale(source), [1], source);

    for (const source of [
      'n.toLocaleString(getLocale());',
      'd.toLocaleDateString("en-US", {});',
      'new Intl.NumberFormat(locale);',
      'Intl.DateTimeFormat().resolvedOptions().timeZone;',
      'n.toString();',
    ]) assert.deepEqual(callsWithoutLocale(source), [], source);
  });

  it('finds no call without a locale in src/', () => {
    const found = dashboardSources().flatMap(({ file, source }) =>
      callsWithoutLocale(source).map((line) => `${file}:${line}`));
    assert.deepEqual(found, [], 'pass getLocale() from @/services/i18n (or @/utils/ui-locale where i18n cannot load), or \'en-US\' for English-only text');
  });

  it('fixes a language only where that was reviewed', () => {
    const found = Object.fromEntries(dashboardSources()
      .map(({ file, source }) => [file, formatCalls(source, fixesLocale).length] as const)
      .filter(([, count]) => count > 0));
    assert.deepEqual(found, FIXED_LOCALE_CALLS, 'pass getLocale() for dashboard text; list English-only or parsed text in FIXED_LOCALE_CALLS');
  });
});

// MCP App cards are English-only, so their embedded scripts must pin 'en-US'
// instead of following the host browser's language (#12630). These scripts live
// inside template strings, so the TypeScript AST cannot see their calls.
const MCP_LOCALE_CALL = /\btoLocale(?:String|DateString|TimeString)\(\s*([^,)\n]*)/g;

function mcpCallsWithoutLocale(source: string): number[] {
  return [...source.matchAll(MCP_LOCALE_CALL)]
    .filter((match) => !/^["']en-US["']/.test(match[1]!.trim()))
    .map((match) => source.slice(0, match.index).split('\n').length);
}

describe('MCP App cards keep their English formatting (#12630)', () => {
  const mcpSources = [
    ...readdirSync(path.join(ROOT, 'api/mcp/ui'))
      .filter((name) => name.endsWith('.ts'))
      .map((name) => `api/mcp/ui/${name}`),
    'shared/mcp-refusal-ui.ts',
  ].map((file) => ({ file, source: readFileSync(path.join(ROOT, file), 'utf8') }));

  it('recognizes a call without a fixed locale', () => {
    for (const source of [
      'n.toLocaleString()',
      'n.toLocaleString(undefined, {})',
      'd.toLocaleDateString({ month: "short" })',
      'd.toLocaleTimeString([])',
    ]) assert.deepEqual(mcpCallsWithoutLocale(source), [1], source);

    for (const source of [
      'n.toLocaleString("en-US")',
      "d.toLocaleDateString('en-US', {})",
      'n.toLocaleString("en-US", { month: "short" })',
    ]) assert.deepEqual(mcpCallsWithoutLocale(source), [], source);
  });

  it("finds no toLocale* call without 'en-US' in MCP App scripts", () => {
    const found = mcpSources.flatMap(({ file, source }) =>
      mcpCallsWithoutLocale(source).map((line) => `${file}:${line}`));
    assert.deepEqual(found, [], "MCP App cards are English-only; pass 'en-US' to toLocale* calls");
  });
});

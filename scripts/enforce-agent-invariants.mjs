#!/usr/bin/env node
/**
 * Executable enforcement of repository invariants previously kept only in
 * unstructured agent prose (AGENTS.md, subfolder AGENTS.md, .agents/skills/*,
 * CONCEPTS.md).
 *
 * Checks:
 *   1. no-fetch-bind                 — Bans fetch.bind(globalThis) everywhere and any fetch.bind(...) in api/, server/, scripts/.
 *   2. no-edge-node-http-zlib        — Bans node:http, node:https, node:zlib (and bare forms) in api/ and edge-reachable server/.
 *   3. no-custom-env-or-home-literal — Bans direct .env file parsers outside canonical loaders and hardcoded /Users/ or /home/ literals.
 *   4. proto-sebuf-conventions       — Bans google.protobuf.Timestamp, requires sebuf.http.config on RPCs, and ratchets int64 time fields to INT64_ENCODING_NUMBER.
 *   5. panel-layout-registration     — Requires every leaf concrete Panel subclass in src/components/ to be wired into src/app/panel-layout.ts.
 *   6. seeder-runseed-and-meta       — Requires scripts/seed-*.mjs seeders to invoke runSeed (or canonical seeder wrapper / writeSeedMeta).
 *   7. seed-owned-redis-raw-read     — Requires getCachedJson(key, true) in server/worldmonitor/ when reading known seed-owned keys from api/health.js.
 *   8. server-fetch-user-agent       — Requires User-Agent headers on external fetch()/fetchFn() calls in scripts/seed-*.mjs and server/worldmonitor/.
 *   9. no-stray-bundle-fixtures      — Flags leftover scripts/fixtures/_bundle-fixture-*.mjs test-run artifacts so interrupted runs never pollute diffs.
 *
 * Exit code 0 when clean, 1 on any violation. Agent-readable file:line + remedy output.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { cleanLintCache } from './lib/clean-lint-cache.mjs';
import { isMainModule } from './lib/main-module.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const NODE_ONLY_SERVER_FILES = new Set([
  'server/worldmonitor/shipping/v2/deliver-webhook.ts',
]);

const CANONICAL_ENV_READER_FILES = new Set([
  'scripts/_env-file.mjs',
  'scripts/_seed-utils.mjs',
  'scripts/bootstrap-worktree.mjs',
  'scripts/check-local-secret-dumps.mjs',
  'scripts/agent-preflight.mjs',
  'scripts/ais-relay-test-preload.cjs',
  'scripts/check-vite-env-secrets.mjs',
]);

// Grandfathered legacy int64 time fields lacking INT64_ENCODING_NUMBER.
// New fields must include [(sebuf.http.int64_encoding) = INT64_ENCODING_NUMBER].
const LEGACY_PROTO_INT64_ALLOWLIST = new Set([
  'proto/worldmonitor/climate/v1/co2_monitoring.proto:measured_at',
  'proto/worldmonitor/conflict/v1/list_iran_events.proto:timestamp',
  'proto/worldmonitor/conflict/v1/list_iran_events.proto:scraped_at',
  'proto/worldmonitor/consumer_prices/v1/consumer_prices_data.proto:last_run_at',
  'proto/worldmonitor/economic/v1/get_ecb_fx_rates.proto:seeded_at',
  'proto/worldmonitor/economic/v1/get_eu_gas_storage.proto:seeded_at',
  'proto/worldmonitor/economic/v1/get_eurostat_country_data.proto:seeded_at',
  'proto/worldmonitor/resilience/v1/resilience.proto:last_observed_at_ms',
  'proto/worldmonitor/sanctions/v1/list_sanctions_pressure.proto:fetched_at',
  'proto/worldmonitor/sanctions/v1/sanctions_entry.proto:effective_at',
  'proto/worldmonitor/supply_chain/v1/get_chokepoint_history.proto:fetched_at',
]);

// Legacy non-standard seeders and shared option helpers exempt from direct runSeed/writeSeedMeta requirement.
const LEGACY_SEEDER_META_ALLOWLIST = new Set([
  'scripts/seed-gta-update.mjs',
  'scripts/seed-infra.mjs',
  'scripts/seed-iran-events.mjs',
  'scripts/seed-military-maritime-news.mjs',
  'scripts/seed-yield-curves-shared.mjs',
]);

const CANONICAL_SEEDER_MODULE_EXPORTS = new Map([
  ['./_seed-utils.mjs', new Set([
    'runSeed',
    'writeSeedMeta',
    'writeFreshnessMetadata',
    'writeExtraKeyWithMetaAtomically',
  ])],
  ['./lib/food-prices-seed.mjs', new Set(['runFoodPriceSource'])],
  ['./_bundle-runner.mjs', new Set(['runBundle'])],
]);

// Grandfathered server/worldmonitor getCachedJson() calls matching health keys without raw=true.
// Remove entries as they are migrated to raw=true (or explicitly verified app-owned).
const LEGACY_RAW_READ_ALLOWLIST = new Set([
  'server/worldmonitor/conflict/v1/list-iran-events.ts:conflict:iran-events:v1',
  'server/worldmonitor/infrastructure/v1/list-temporal-anomalies.ts:seed-meta:temporal:anomalies',
  'server/worldmonitor/intelligence/v1/get-risk-scores.ts:seed-meta:intelligence:risk-scores',
  'server/worldmonitor/military/v1/list-military-bases.ts:military:bases:active',
  'server/worldmonitor/supply-chain/v1/get-chokepoint-status.ts:seed-meta:supply_chain:chokepoints',
]);

// Grandfathered external fetch() calls in seeders / server handlers without an inline User-Agent header.
// Keyed per call site by "<file>::<target-expression>" so new calls in these files are still enforced.
const LEGACY_MISSING_UA_ALLOWLIST = new Set([
  'scripts/seed-aviation.mjs::url',
  'scripts/seed-cross-source-signals.mjs::url',
  'scripts/seed-eia-petroleum.mjs::url',
  'scripts/seed-forecasts.mjs::AXIOM_WM_API_USAGE_INGEST_URL',
  'scripts/seed-forecasts.mjs::url',
  'scripts/seed-jodi-oil.mjs::url',
  'scripts/seed-military-bases.mjs::r2Url',
  'scripts/seed-military-cii.mjs::url',
  'scripts/seed-webcams.mjs::url',
  'server/worldmonitor/infrastructure/v1/list-service-statuses.ts::service.statusPage',
  "server/worldmonitor/leads/v1/register-interest.ts::'api.resend.com/emails'",
]);

const BANNED_EDGE_NODE_MODULES = new Set([
  'node:http',
  'node:https',
  'node:zlib',
  'http',
  'https',
  'zlib',
]);

const HEADER_MOUNTED_PANELS = new Set([
  // Lazily mounted by src/app/event-handlers.ts (header status popover), not panel-layout.ts.
  'StatusPanel',
]);

const CODE_EXT_RE = /\.[cm]?[jt]sx?$/;
const TEST_OR_GEN_RE = /(?:^|\/)(?:__tests__|fixtures|generated)(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$/;

function listRepoFiles(root) {
  const out = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  return out
    .split('\0')
    .filter((rel) => rel && existsSync(path.join(root, rel)));
}

function lineOf(sourceFile, node) {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

// A single-file caller supplies text. The repository scan shares one
// read-only syntax tree across all rules for that file.
function parseSource(file, code) {
  return typeof code === 'string' ? ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true) : code;
}

export function checkFetchBind(file, code) {
  const violations = [];
  const sf = parseSource(file, code);
  const isServerOrScript = /^(?:api|server|scripts)\//.test(file);

  function visit(node) {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'bind'
    ) {
      const target = node.expression.expression.getText(sf);
      const firstArg = node.arguments[0]?.getText(sf) ?? '';
      const isFetchTarget = /^(?:(?:globalThis|window|global|self)\.)?fetch$/.test(target);
      if (isFetchTarget) {
        if (isServerOrScript || target === 'globalThis.fetch' || firstArg === 'globalThis') {
          violations.push({
            rule: 'no-fetch-bind',
            file,
            line: lineOf(sf, node),
            message: `Forbidden ${node.getText(sf)} — use (...args) => globalThis.fetch(...args) so Edge shims and test mocks are not bypassed.`,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return violations;
}

function isTypeOnlyModuleDecl(node) {
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause;
    if (!clause) return false;
    if (clause.isTypeOnly) return true;
    if (
      !clause.name
      && clause.namedBindings
      && ts.isNamedImports(clause.namedBindings)
      && clause.namedBindings.elements.length > 0
      && clause.namedBindings.elements.every((el) => el.isTypeOnly)
    ) {
      return true;
    }
    return false;
  }
  if (ts.isExportDeclaration(node)) {
    if (node.isTypeOnly) return true;
    if (
      node.exportClause
      && ts.isNamedExports(node.exportClause)
      && node.exportClause.elements.length > 0
      && node.exportClause.elements.every((el) => el.isTypeOnly)
    ) {
      return true;
    }
    return false;
  }
  return false;
}

export function checkEdgeNodeImports(file, code) {
  if (NODE_ONLY_SERVER_FILES.has(file)) return [];
  const violations = [];
  const sf = parseSource(file, code);

  function visit(node) {
    let spec = null;
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      && !isTypeOnlyModuleDecl(node)
      && node.moduleSpecifier
      && ts.isStringLiteral(node.moduleSpecifier)
    ) {
      spec = node.moduleSpecifier.text;
    } else if (
      ts.isCallExpression(node)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
      && node.arguments[0]
      && ts.isStringLiteral(node.arguments[0])
    ) {
      spec = node.arguments[0].text;
    }
    if (spec && BANNED_EDGE_NODE_MODULES.has(spec)) {
      violations.push({
        rule: 'no-edge-node-http-zlib',
        file,
        line: lineOf(sf, node),
        message: `Forbidden Edge import "${spec}" — use globalThis.fetch() or Web CompressionStream instead of node:http/https/zlib.`,
      });
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return violations;
}

export function checkEnvParsersAndAbsHome(file, code) {
  const violations = [];
  const sf = parseSource(file, code);
  const isCanonicalEnvReader = CANONICAL_ENV_READER_FILES.has(file);

  function visit(node) {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const val = node.text;
      if (/^\/(?:Users|home)\/[^/\s]+/.test(val)) {
        violations.push({
          rule: 'no-custom-env-or-home-literal',
          file,
          line: lineOf(sf, node),
          message: `Hardcoded home directory literal "${val.slice(0, 40)}" — load credentials via loadEnvFile() and resolve paths relative to repo/process.`,
        });
      }
    }

    if (!isCanonicalEnvReader && ts.isCallExpression(node)) {
      const callee = node.expression.getText(sf);
      if (/(?:^|\.)readFile(?:Sync)?$/.test(callee)) {
        const arg0 = node.arguments[0]?.getText(sf) ?? '';
        if (/['"`][^'"`]*\.env(?:\.local|\.production|\.development)?['"`]/.test(arg0)) {
          violations.push({
            rule: 'no-custom-env-or-home-literal',
            file,
            line: lineOf(sf, node),
            message: 'Do not read or parse .env files directly — import loadEnvFile() from scripts/_seed-utils.mjs or scripts/_env-file.mjs.',
          });
        }
      }
    }

    ts.forEachChild(node, visit);
  }
  visit(sf);
  return violations;
}

function stripProtoCommentsPreserveNewlines(content) {
  let out = '';
  let i = 0;
  let quote = null;

  while (i < content.length) {
    const ch = content[i];
    const next = content[i + 1];

    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < content.length) {
        out += content[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      while (i < content.length && content[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < content.length) {
        if (content[i] === '*' && content[i + 1] === '/') {
          out += '  ';
          i += 2;
          break;
        }
        out += content[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

export function checkProtoConventions(file, content, allowlist = LEGACY_PROTO_INT64_ALLOWLIST) {
  const violations = [];
  const cleaned = stripProtoCommentsPreserveNewlines(content);
  const lineAt = (offset) => content.slice(0, offset).split('\n').length;

  // Ban google.protobuf.Timestamp imports and field types
  for (const m of cleaned.matchAll(/\bgoogle\.protobuf\.Timestamp\b|google\/protobuf\/timestamp\.proto/g)) {
    violations.push({
      rule: 'proto-sebuf-conventions',
      file,
      line: lineAt(m.index),
      message: 'Do not use google.protobuf.Timestamp — use int64 Unix epoch milliseconds with [(sebuf.http.int64_encoding) = INT64_ENCODING_NUMBER].',
    });
  }

  // Inspect each int64 time field strictly through its own terminating semicolon
  const int64FieldRe = /\bint64\s+(\w*(?:_at|_ms|timestamp|time))\s*=\s*\d+([^;]*);/g;
  for (const m of cleaned.matchAll(int64FieldRe)) {
    const fieldName = m[1];
    const optionsSegment = m[2] ?? '';
    if (!optionsSegment.includes('INT64_ENCODING_NUMBER')) {
      const key = `${file}:${fieldName}`;
      if (!allowlist.has(key)) {
        violations.push({
          rule: 'proto-sebuf-conventions',
          file,
          line: lineAt(m.index),
          message: `int64 time field "${fieldName}" must declare [(sebuf.http.int64_encoding) = INT64_ENCODING_NUMBER].`,
        });
      }
    }
  }

  // Check every rpc declaration has option (sebuf.http.config)
  const rpcRe = /\brpc\s+(\w+)\s*\([^)]*\)\s*returns\s*\([^)]*\)\s*(\{[^}]*\}|;)/g;
  for (const m of cleaned.matchAll(rpcRe)) {
    const rpcName = m[1];
    const body = m[2];
    if (!body.includes('sebuf.http.config')) {
      violations.push({
        rule: 'proto-sebuf-conventions',
        file,
        line: lineAt(m.index),
        message: `RPC "${rpcName}" is missing option (sebuf.http.config) = { path: "...", method: ... }.`,
      });
    }
  }

  return violations;
}

function collectExecutablePanelRefs(panelLayoutSource) {
  const sf = ts.createSourceFile('src/app/panel-layout.ts', panelLayoutSource, ts.ScriptTarget.Latest, true);
  const refs = new Set();

  function visit(node) {
    if (
      ts.isImportDeclaration(node)
      || ts.isTypeNode(node)
      || ts.isTypeAliasDeclaration(node)
      || ts.isInterfaceDeclaration(node)
    ) {
      return;
    }
    if (ts.isIdentifier(node)) {
      refs.add(node.text);
    } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      refs.add(node.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return refs;
}

export function checkPanelRegistration(componentFiles, panelLayoutSource) {
  const violations = [];
  const declaredPanels = [];
  const extendedBaseNames = new Set();

  for (const { file, code, source } of componentFiles) {
    if (!source && !code.includes('extends') && !code.includes('\\u')) continue;
    const sf = source ?? ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
    function visit(node) {
      if (ts.isClassDeclaration(node) && node.name && node.heritageClauses) {
        const isAbstract = node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AbstractKeyword);
        const isExported = node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
        for (const clause of node.heritageClauses) {
          if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
          const baseName = clause.types[0]?.expression.getText(sf);
          if (!baseName) continue;
          extendedBaseNames.add(baseName);
          if (isExported && !isAbstract && (baseName === 'Panel' || baseName.endsWith('Panel'))) {
            declaredPanels.push({
              file,
              line: lineOf(sf, node),
              name: node.name.text,
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(sf);
  }

  const executableRefs = collectExecutablePanelRefs(panelLayoutSource);

  for (const panel of declaredPanels) {
    // Intermediate base classes (like TokenListPanel) are extended by concrete panels.
    if (extendedBaseNames.has(panel.name) || HEADER_MOUNTED_PANELS.has(panel.name)) continue;
    if (!executableRefs.has(panel.name)) {
      violations.push({
        rule: 'panel-layout-registration',
        file: panel.file,
        line: panel.line,
        message: `Concrete Panel subclass "${panel.name}" is not wired in src/app/panel-layout.ts (and register its id in src/config/panels.ts).`,
      });
    }
  }

  return violations;
}

export function checkSeederRunSeed(file, code, allowlist = LEGACY_SEEDER_META_ALLOWLIST) {
  if (allowlist.has(file)) return [];
  const sf = parseSource(file, code);
  const helperNames = new Set();
  const namespaceAliases = new Map();
  let hasCanonicalOperation = false;

  // Record only helpers imported from canonical seeder modules (aliased, unaliased, or namespace).
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const allowedExports = CANONICAL_SEEDER_MODULE_EXPORTS.get(stmt.moduleSpecifier.text);
    if (!allowedExports) continue;
    const bindings = stmt.importClause?.namedBindings;
    if (!bindings) continue;
    if (ts.isNamedImports(bindings)) {
      for (const spec of bindings.elements) {
        const exported = spec.propertyName ? spec.propertyName.text : spec.name.text;
        if (allowedExports.has(exported)) {
          helperNames.add(spec.name.text);
        }
      }
    } else if (ts.isNamespaceImport(bindings)) {
      namespaceAliases.set(bindings.name.text, allowedExports);
    }
  }

  // Track local aliases such as `runSeedImpl = runSeed`, `const seed = utils.runSeed`,
  // or `const { runSeed: seed } = utils` derived from canonical imports, independent
  // of declaration order (e.g. a function referencing a later top-level destructuring).
  let changed = true;
  function collectAliases(node) {
    if (ts.isParameter(node) || ts.isVariableDeclaration(node)) {
      if (ts.isIdentifier(node.name) && node.initializer) {
        if (ts.isIdentifier(node.initializer)) {
          if (helperNames.has(node.initializer.text) && !helperNames.has(node.name.text)) {
            helperNames.add(node.name.text);
            changed = true;
          } else if (
            namespaceAliases.has(node.initializer.text)
            && !namespaceAliases.has(node.name.text)
          ) {
            namespaceAliases.set(node.name.text, namespaceAliases.get(node.initializer.text));
            changed = true;
          }
        } else if (
          ts.isPropertyAccessExpression(node.initializer)
          && ts.isIdentifier(node.initializer.expression)
          && namespaceAliases.get(node.initializer.expression.text)?.has(node.initializer.name.text)
          && !helperNames.has(node.name.text)
        ) {
          helperNames.add(node.name.text);
          changed = true;
        }
      } else if (
        ts.isObjectBindingPattern(node.name)
        && node.initializer
        && ts.isIdentifier(node.initializer)
        && namespaceAliases.has(node.initializer.text)
      ) {
        const allowedExports = namespaceAliases.get(node.initializer.text);
        for (const el of node.name.elements) {
          if (!ts.isBindingElement(el) || !ts.isIdentifier(el.name)) continue;
          const exported = el.propertyName
            ? (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName)
              ? el.propertyName.text
              : null)
            : el.name.text;
          if (exported && allowedExports.has(exported) && !helperNames.has(el.name.text)) {
            helperNames.add(el.name.text);
            changed = true;
          }
        }
      }
    }
    ts.forEachChild(node, collectAliases);
  }
  while (changed) {
    changed = false;
    collectAliases(sf);
  }

  function visit(node) {
    if (hasCanonicalOperation) return;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;

    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      if (ts.isIdentifier(expr) && helperNames.has(expr.text)) {
        hasCanonicalOperation = true;
        return;
      }
      if (
        ts.isPropertyAccessExpression(expr)
        && ts.isIdentifier(expr.expression)
        && namespaceAliases.get(expr.expression.text)?.has(expr.name.text)
      ) {
        hasCanonicalOperation = true;
        return;
      }
    }

    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (node.text.includes('seed-meta:')) {
        hasCanonicalOperation = true;
        return;
      }
    } else if (ts.isTemplateExpression(node)) {
      const parts = [node.head.text, ...node.templateSpans.map((s) => s.literal.text)];
      if (parts.some((p) => p.includes('seed-meta:'))) {
        hasCanonicalOperation = true;
        return;
      }
    }

    ts.forEachChild(node, visit);
  }
  visit(sf);

  if (hasCanonicalOperation) return [];
  return [{
    rule: 'seeder-runseed-and-meta',
    file,
    line: 1,
    message: 'Seeder must invoke runSeed(...) from scripts/_seed-utils.mjs (or writeSeedMeta / seed-meta:<key>) so freshness is monitored.',
  }];
}

export function extractSeedOwnedHealthKeys(healthSource) {
  const sf = ts.createSourceFile('api/health.js', healthSource, ts.ScriptTarget.Latest, true);
  const keys = new Set();
  const keyRe = /^[A-Za-z0-9_.-]+:[A-Za-z0-9_.:-]+$/;

  function visit(node) {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (keyRe.test(node.text) && !/^https?:/i.test(node.text)) {
        keys.add(node.text);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return keys;
}

function isScopeBoundary(node) {
  return (
    ts.isSourceFile(node)
    || ts.isBlock(node)
    || ts.isFunctionLike(node)
    || ts.isModuleBlock(node)
    || ts.isForStatement(node)
    || ts.isForInStatement(node)
    || ts.isForOfStatement(node)
  );
}

export function checkSeedOwnedRedisRawRead(
  file,
  code,
  seedOwnedKeys,
  allowlist = LEGACY_RAW_READ_ALLOWLIST,
) {
  const violations = [];
  const sf = parseSource(file, code);
  const scopeStack = [];

  function resolveLexicalConst(name) {
    for (let i = scopeStack.length - 1; i >= 0; i--) {
      if (scopeStack[i].has(name)) return scopeStack[i].get(name);
    }
    return undefined;
  }

  function recordDeclList(declList, scope) {
    for (const decl of declList.declarations) {
      if (!ts.isIdentifier(decl.name)) continue;
      if (
        decl.initializer
        && (ts.isStringLiteral(decl.initializer) || ts.isNoSubstitutionTemplateLiteral(decl.initializer))
      ) {
        scope.set(decl.name.text, decl.initializer.text);
      } else {
        // Shadow outer constant when redeclared with a non-literal value.
        scope.set(decl.name.text, null);
      }
    }
  }

  function collectDirectScopeConsts(container) {
    const scope = new Map();
    if (
      (ts.isForStatement(container) || ts.isForInStatement(container) || ts.isForOfStatement(container))
      && container.initializer
      && ts.isVariableDeclarationList(container.initializer)
    ) {
      recordDeclList(container.initializer, scope);
      return scope;
    }
    const statements = container.statements ?? [];
    for (const stmt of statements) {
      if (!ts.isVariableStatement(stmt)) continue;
      recordDeclList(stmt.declarationList, scope);
    }
    return scope;
  }

  function visit(node) {
    const pushed = isScopeBoundary(node);
    if (pushed) {
      scopeStack.push(collectDirectScopeConsts(node));
    }

    if (ts.isCallExpression(node) && node.expression.getText(sf) === 'getCachedJson') {
      const arg0 = node.arguments[0];
      const arg1 = node.arguments[1];
      let resolvedKey = null;
      if (arg0 && (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0))) {
        resolvedKey = arg0.text;
      } else if (arg0 && ts.isIdentifier(arg0)) {
        const val = resolveLexicalConst(arg0.text);
        if (typeof val === 'string') resolvedKey = val;
      }
      const isRawTrue = arg1 && arg1.getText(sf) === 'true';
      if (resolvedKey && seedOwnedKeys.has(resolvedKey) && !isRawTrue) {
        if (!allowlist.has(`${file}:${resolvedKey}`)) {
          violations.push({
            rule: 'seed-owned-redis-raw-read',
            file,
            line: lineOf(sf, node),
            message: `getCachedJson(${arg0.getText(sf)}) reads seed-owned key "${resolvedKey}" without raw=true — pass getCachedJson(key, true) so preview/dev deployments do not prefix and miss.`,
          });
        }
      }
    }

    ts.forEachChild(node, visit);

    if (pushed) {
      scopeStack.pop();
    }
  }
  visit(sf);
  return violations;
}

function isInternalRedisOrConvexTarget(arg0, sf) {
  if (!arg0) return false;
  const text = arg0.getText(sf);
  if (/(?:redis|upstash|convex)/i.test(text)) return true;
  // Exempt Upstash REST templates like `${url}/pipeline`, `${url}/get/${k}`, `${url}/lrange/...`
  // without exempting plain external URLs such as 'https://example.org/get/data'.
  if (ts.isTemplateExpression(arg0)) {
    const head = arg0.head.text;
    const firstSpan = arg0.templateSpans[0];
    const spanExpr = firstSpan?.expression.getText(sf) ?? '';
    const afterFirst = firstSpan?.literal.text ?? '';
    if (
      head === ''
      && /^(?:url|baseUrl|redisUrl|creds\.url|upstashUrl|endpoint)$/i.test(spanExpr)
      && /^\/(?:pipeline|get|getdel|set|scan|lrange|strlen)(?:\/|$)/.test(afterFirst)
    ) {
      return true;
    }
  }
  return false;
}

function collectBindingNames(nameNode, out) {
  if (ts.isIdentifier(nameNode)) {
    out.push(nameNode.text);
  } else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
    for (const el of nameNode.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
    }
  }
}

export function checkServerFetchUserAgent(
  file,
  code,
  allowlist = LEGACY_MISSING_UA_ALLOWLIST,
) {
  const violations = [];
  const sf = parseSource(file, code);
  const scopesByNode = new Map();

  function isFunctionContainer(node) {
    return ts.isSourceFile(node) || ts.isFunctionLike(node);
  }

  function headerLiteralHasUserAgent(objLit) {
    if (objLit.properties.some(ts.isSpreadAssignment)) return true;
    return objLit.properties.some(
      (p) => ts.isPropertyAssignment(p) && /^['"]?user-agent['"]?$/i.test(p.name.getText(sf)),
    );
  }

  function assignmentCanAffectUserAgent(lhs) {
    if (ts.isIdentifier(lhs)) return true;
    if (ts.isPropertyAccessExpression(lhs)) {
      return /^user-agent$/i.test(lhs.name.text);
    }
    if (ts.isElementAccessExpression(lhs)) {
      const arg = lhs.argumentExpression;
      if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) {
        return /^user-agent$/i.test(arg.text);
      }
      return true;
    }
    return false;
  }

  function buildScopeBindings(container) {
    const scope = new Map();
    if (ts.isFunctionLike(container) && container.parameters) {
      const paramNames = [];
      for (const param of container.parameters) {
        collectBindingNames(param.name, paramNames);
      }
      for (const name of paramNames) scope.set(name, { literal: null, mutations: [] });
    }
    const recordList = (declList) => {
      for (const decl of declList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          if (decl.initializer && ts.isObjectLiteralExpression(decl.initializer)) {
            scope.set(decl.name.text, { literal: decl.initializer, mutations: [] });
          } else {
            scope.set(decl.name.text, { literal: null, mutations: [] });
          }
        } else {
          const boundNames = [];
          collectBindingNames(decl.name, boundNames);
          for (const name of boundNames) scope.set(name, { literal: null, mutations: [] });
        }
      }
    };
    if (
      (ts.isForStatement(container) || ts.isForInStatement(container) || ts.isForOfStatement(container))
      && container.initializer
      && ts.isVariableDeclarationList(container.initializer)
    ) {
      recordList(container.initializer);
      return scope;
    }
    for (const stmt of container.statements ?? []) {
      if (ts.isVariableStatement(stmt)) recordList(stmt.declarationList);
    }
    return scope;
  }

  function resolveBinding(scopeStack, name) {
    for (let i = scopeStack.length - 1; i >= 0; i--) {
      if (scopeStack[i].has(name)) return scopeStack[i].get(name);
    }
    return null;
  }

  // Pass 1: build lexical scopes and record User-Agent-relevant mutations with their
  // source position and enclosing function so unrelated field writes and later straight-line
  // mutations cannot mask an earlier headerless fetch.
  const pass1Stack = [];
  const pass1FnStack = [];
  function markMutations(node) {
    const pushed = isScopeBoundary(node);
    const pushedFn = isFunctionContainer(node);
    if (pushed) {
      const scope = buildScopeBindings(node);
      scopesByNode.set(node, scope);
      pass1Stack.push(scope);
    }
    if (pushedFn) pass1FnStack.push(node);

    const currentFn = pass1FnStack[pass1FnStack.length - 1];
    if (
      ts.isBinaryExpression(node)
      && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
      && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      const lhs = node.left;
      let targetName = null;
      if (ts.isIdentifier(lhs)) {
        targetName = lhs.text;
      } else if (
        (ts.isElementAccessExpression(lhs) || ts.isPropertyAccessExpression(lhs))
        && ts.isIdentifier(lhs.expression)
      ) {
        targetName = lhs.expression.text;
      }
      if (targetName && assignmentCanAffectUserAgent(lhs)) {
        const binding = resolveBinding(pass1Stack, targetName);
        if (binding) binding.mutations.push({ pos: node.pos, fn: currentFn });
      }
    } else if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.expression.getText(sf) === 'Object'
      && node.expression.name.text === 'assign'
      && node.arguments[0]
      && ts.isIdentifier(node.arguments[0])
    ) {
      const sources = node.arguments.slice(1);
      const canAffectUa = sources.some(
        (arg) => !ts.isObjectLiteralExpression(arg) || headerLiteralHasUserAgent(arg),
      );
      if (canAffectUa) {
        const binding = resolveBinding(pass1Stack, node.arguments[0].text);
        if (binding) binding.mutations.push({ pos: node.pos, fn: currentFn });
      }
    }

    ts.forEachChild(node, markMutations);
    if (pushedFn) pass1FnStack.pop();
    if (pushed) pass1Stack.pop();
  }
  markMutations(sf);

  const scopeStack = [];
  const fnStack = [];

  function resolveLexicalHeadersObj(name, fetchNode, fetchFn) {
    const binding = resolveBinding(scopeStack, name);
    if (!binding) return null;
    const hasReachingMutation = binding.mutations.some(
      (m) => m.fn !== fetchFn || m.pos < fetchNode.end,
    );
    if (hasReachingMutation) return null;
    return binding.literal;
  }

  function inspectInitOptions(node, opt, fetchFn) {
    if (!opt) {
      violations.push({
        rule: 'server-fetch-user-agent',
        file,
        line: lineOf(sf, node),
        message: 'Server/seeder fetch() call omits options and headers["User-Agent"] — include a descriptive User-Agent (e.g. CHROME_UA).',
      });
      return;
    }
    if (!ts.isObjectLiteralExpression(opt)) return;
    if (opt.properties.some(ts.isSpreadAssignment)) return;

    const hdrProp = opt.properties.find(
      (p) =>
        (ts.isPropertyAssignment(p) && p.name.getText(sf).replace(/['"]/g, '') === 'headers')
        || (ts.isShorthandPropertyAssignment(p) && p.name.text === 'headers'),
    );
    if (!hdrProp) {
      violations.push({
        rule: 'server-fetch-user-agent',
        file,
        line: lineOf(sf, node),
        message: 'Server/seeder fetch() call is missing headers["User-Agent"] — include a descriptive User-Agent (e.g. CHROME_UA).',
      });
      return;
    }

    let hdrObj = null;
    if (ts.isPropertyAssignment(hdrProp)) {
      if (ts.isObjectLiteralExpression(hdrProp.initializer)) {
        hdrObj = hdrProp.initializer;
      } else if (ts.isIdentifier(hdrProp.initializer)) {
        hdrObj = resolveLexicalHeadersObj(hdrProp.initializer.text, node, fetchFn);
      }
    } else if (ts.isShorthandPropertyAssignment(hdrProp)) {
      hdrObj = resolveLexicalHeadersObj(hdrProp.name.text, node, fetchFn);
    }

    if (hdrObj && !headerLiteralHasUserAgent(hdrObj)) {
      violations.push({
        rule: 'server-fetch-user-agent',
        file,
        line: lineOf(sf, node),
        message: 'Server/seeder fetch() headers omit "User-Agent" — include a descriptive User-Agent (e.g. CHROME_UA).',
      });
    }
  }

  function visit(node) {
    const pushed = isScopeBoundary(node);
    const pushedFn = isFunctionContainer(node);
    if (pushed) scopeStack.push(scopesByNode.get(node));
    if (pushedFn) fnStack.push(node);

    const currentFn = fnStack[fnStack.length - 1];
    if (
      ts.isCallExpression(node)
      && /^(?:(?:globalThis\.)?fetch|fetchFn|fetchImpl|fetcher)$/.test(node.expression.getText(sf))
    ) {
      // Forwarding wrappers such as `(...args) => globalThis.fetch(...args)` pass caller headers through.
      if (!node.arguments.some(ts.isSpreadElement)) {
        const arg0 = node.arguments[0];
        if (!isInternalRedisOrConvexTarget(arg0, sf)) {
          const target = (arg0?.getText(sf) ?? '').replace(/\s+/g, ' ').replace(/https?:\/\//g, '');
          const callKey = `${file}::${target}`;
          if (!allowlist.has(callKey)) {
            const opt = node.arguments[1];
            if (
              !opt
              && arg0
              && ts.isNewExpression(arg0)
              && arg0.expression.getText(sf) === 'Request'
            ) {
              inspectInitOptions(node, arg0.arguments?.[1], currentFn);
            } else {
              inspectInitOptions(node, opt, currentFn);
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);

    if (pushedFn) fnStack.pop();
    if (pushed) scopeStack.pop();
  }
  visit(sf);
  return violations;
}

export function checkNoStrayBundleFixtures(files) {
  const violations = [];
  for (const rel of files) {
    if (/^scripts\/fixtures\/_bundle-fixture-.*\.mjs$/.test(rel)) {
      violations.push({
        rule: 'no-stray-bundle-fixtures',
        file: rel,
        line: 1,
        message: 'Leftover bundle-runner test fixture artifact — remove stray scripts/fixtures/_bundle-fixture-*.mjs files before committing.',
      });
    }
  }
  return violations;
}

export function runAllChecks(root = REPO_ROOT, { includeStrayBundleFixtures = true, cache = null } = {}) {
  const files = listRepoFiles(root);
  const violations = [];
  if (includeStrayBundleFixtures) {
    violations.push(...checkNoStrayBundleFixtures(files));
  }

  const healthPath = path.join(root, 'api/health.js');
  const seedOwnedKeys = existsSync(healthPath)
    ? extractSeedOwnedHealthKeys(readFileSync(healthPath, 'utf8'))
    : new Set();

  const panelLayoutPath = path.join(root, 'src/app/panel-layout.ts');
  const panelLayoutSource = existsSync(panelLayoutPath)
    ? readFileSync(panelLayoutPath, 'utf8')
    : '';
  const componentFiles = [];
  const componentKeys = [];
  const healthKey = cache?.key('health', JSON.stringify([...seedOwnedKeys]));

  for (const rel of files) {
    if (rel.startsWith('proto/worldmonitor/') && rel.endsWith('.proto')) {
      const content = readFileSync(path.join(root, rel), 'utf8');
      violations.push(...checkProtoConventions(rel, content));
      continue;
    }

    if (!CODE_EXT_RE.test(rel) || TEST_OR_GEN_RE.test(rel)) continue;
    if (!/^(?:api|server|scripts|src)\//.test(rel)) continue;

    const code = readFileSync(path.join(root, rel), 'utf8');
    const serverHandler = /^server\/worldmonitor\/.*\.ts$/.test(rel);
    const isApiOrServer = /^(?:api|server)\//.test(rel);
    const isSeeder = /^scripts\/seed-[^/]+\.mjs$/.test(rel) && !rel.includes('seed-bundle-');
    const isComponent = /^src\/components\/.*\.ts$/.test(rel);
    const key = cache?.key(serverHandler ? healthKey + rel : rel, code);
    const componentEntry = isComponent ? { file: rel, code, source: null } : null;
    if (componentEntry) {
      componentFiles.push(componentEntry);
      componentKeys.push(key);
    }
    if (cache?.get(key) !== undefined) continue;

    // Sound token pre-filter: skip AST parsing when no active rule's trigger
    // token (nor any JS escape sequence that could synthesize one) appears in
    // the file. Identifiers can only escape via \u; string/template literals
    // can also use identity (\p), hex (\x), octal, or line-continuation escapes,
    // all of which contain a backslash. Seeder checks test for absence of
    // runSeed, so seeders always parse.
    const hasIdentEscape = code.includes('\\u');
    const hasStringEscape = code.includes('\\');
    const needsFetchBind = (code.includes('bind') && code.includes('fetch')) || hasIdentEscape;
    const needsEnvHome = code.includes('/Users/')
      || code.includes('/home/')
      || (!CANONICAL_ENV_READER_FILES.has(rel) && code.includes('.env') && code.includes('readFile'))
      || hasStringEscape;
    const needsEdge = isApiOrServer && (code.includes('http') || code.includes('zlib') || hasStringEscape);
    const needsSeeder = isSeeder;
    const needsRawRead = serverHandler && (code.includes('getCachedJson') || hasIdentEscape);
    const needsUa = (isSeeder || serverHandler) && (code.includes('fetch') || hasIdentEscape);
    const needsPanel = isComponent && (code.includes('extends') || hasIdentEscape);

    if (needsFetchBind || needsEnvHome || needsEdge || needsSeeder || needsRawRead || needsUa || needsPanel) {
      const source = parseSource(rel, code);
      if (componentEntry) componentEntry.source = source;
      if (needsFetchBind) violations.push(...checkFetchBind(rel, source));
      if (needsEnvHome) violations.push(...checkEnvParsersAndAbsHome(rel, source));
      if (needsEdge) violations.push(...checkEdgeNodeImports(rel, source));
      if (needsSeeder) violations.push(...checkSeederRunSeed(rel, source));
      if (needsRawRead) violations.push(...checkSeedOwnedRedisRawRead(rel, source, seedOwnedKeys));
      if (needsUa) violations.push(...checkServerFetchUserAgent(rel, source));
    }
    cache?.remember(key);
  }

  if (panelLayoutSource) {
    // A new subclass can turn a leaf into a base class. Check the whole
    // component set together whenever any member or the layout changes.
    const key = cache?.key('panels:' + componentKeys.join(''), panelLayoutSource);
    if (cache?.get(key) === undefined) {
      violations.push(...checkPanelRegistration(componentFiles, panelLayoutSource));
      cache?.remember(key);
    }
  }

  if (!violations.length) cache?.save();
  return violations;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const cache = process.env.CI ? null : cleanLintCache(REPO_ROOT, new URL(import.meta.url));
  const violations = runAllChecks(REPO_ROOT, { cache });
  if (violations.length > 0) {
    for (const v of violations) {
      process.stderr.write(`${v.file}:${v.line} [${v.rule}] ${v.message}\n`);
    }
    process.stderr.write(`\nenforce-agent-invariants: ${violations.length} violation(s) found.\n`);
    process.exit(1);
  }
  process.stdout.write('enforce-agent-invariants: ok (all 9 invariant groups clean)\n');
}

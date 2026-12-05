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
 *   6. seeder-runseed-and-meta       — Requires scripts/seed-*.mjs seeders to use runSeed (or canonical seeder wrapper / writeSeedMeta).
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

// Legacy non-standard seeders exempt from runSeed/writeSeedMeta requirement.
const LEGACY_SEEDER_META_ALLOWLIST = new Set([
  'scripts/seed-gta-update.mjs',
  'scripts/seed-infra.mjs',
  'scripts/seed-iran-events.mjs',
  'scripts/seed-military-maritime-news.mjs',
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
// Keyed by file path + target expression so line shifts do not cause false positives, while new calls fail.
const LEGACY_MISSING_UA_ALLOWLIST = new Set([
  'scripts/seed-aviation.mjs',
  'scripts/seed-cross-source-signals.mjs',
  'scripts/seed-crypto-quotes.mjs',
  'scripts/seed-crypto-sectors.mjs',
  'scripts/seed-cve-reference.mjs',
  'scripts/seed-eia-petroleum.mjs',
  'scripts/seed-fear-greed.mjs',
  'scripts/seed-forecasts.mjs',
  'scripts/seed-gas-storage-countries.mjs',
  'scripts/seed-gie-gas-storage.mjs',
  'scripts/seed-global-tenders.mjs',
  'scripts/seed-insights.mjs',
  'scripts/seed-internet-outages.mjs',
  'scripts/seed-military-bases.mjs',
  'scripts/seed-military-cii.mjs',
  'scripts/seed-regulatory-actions.mjs',
  'scripts/seed-resilience-scores.mjs',
  'scripts/seed-ucdp-events.mjs',
  'scripts/seed-webcams.mjs',
  'server/worldmonitor/economic/v1/_fetch-with-timeout.ts',
  'server/worldmonitor/infrastructure/v1/list-service-statuses.ts',
  'server/worldmonitor/leads/v1/register-interest.ts',
  'server/worldmonitor/market/v1/_shared.ts',
  'server/worldmonitor/news/v1/list-feed-digest.ts',
]);

const BANNED_EDGE_NODE_MODULES = new Set([
  'node:http',
  'node:https',
  'node:zlib',
  'http',
  'https',
  'zlib',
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

export function checkFetchBind(file, code) {
  const violations = [];
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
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

export function checkEdgeNodeImports(file, code) {
  if (NODE_ONLY_SERVER_FILES.has(file)) return [];
  const violations = [];
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);

  function visit(node) {
    let spec = null;
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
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
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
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

export function checkProtoConventions(file, content, allowlist = LEGACY_PROTO_INT64_ALLOWLIST) {
  const violations = [];
  const lines = content.split('\n');

  lines.forEach((rawLine, idx) => {
    const lineNo = idx + 1;
    const stripped = rawLine.replace(/\/\/.*$/, '');
    if (
      stripped.includes('google.protobuf.Timestamp')
      || stripped.includes('google/protobuf/timestamp.proto')
    ) {
      violations.push({
        rule: 'proto-sebuf-conventions',
        file,
        line: lineNo,
        message: 'Do not use google.protobuf.Timestamp — use int64 Unix epoch milliseconds with [(sebuf.http.int64_encoding) = INT64_ENCODING_NUMBER].',
      });
    }

    const int64Match = stripped.match(/\bint64\s+(\w*(?:_at|_ms|timestamp|time))\s*=\s*\d+/);
    if (int64Match) {
      const fieldName = int64Match[1];
      const windowText = lines.slice(idx, Math.min(lines.length, idx + 3)).join(' ');
      if (!windowText.includes('INT64_ENCODING_NUMBER')) {
        const key = `${file}:${fieldName}`;
        if (!allowlist.has(key)) {
          violations.push({
            rule: 'proto-sebuf-conventions',
            file,
            line: lineNo,
            message: `int64 time field "${fieldName}" must declare [(sebuf.http.int64_encoding) = INT64_ENCODING_NUMBER].`,
          });
        }
      }
    }
  });

  // Check every rpc declaration has option (sebuf.http.config)
  const noLineComments = content.replace(/\/\/[^\n]*/g, (m) => ' '.repeat(m.length));
  const rpcRe = /\brpc\s+(\w+)\s*\([^)]*\)\s*returns\s*\([^)]*\)\s*(\{[^}]*\}|;)/g;
  for (const m of noLineComments.matchAll(rpcRe)) {
    const rpcName = m[1];
    const body = m[2];
    if (!body.includes('sebuf.http.config')) {
      const lineNo = content.slice(0, m.index).split('\n').length;
      violations.push({
        rule: 'proto-sebuf-conventions',
        file,
        line: lineNo,
        message: `RPC "${rpcName}" is missing option (sebuf.http.config) = { path: "...", method: ... }.`,
      });
    }
  }

  return violations;
}

const HEADER_MOUNTED_PANELS = new Set([
  // Lazily mounted by src/app/event-handlers.ts (header status popover), not panel-layout.ts.
  'StatusPanel',
]);

export function checkPanelRegistration(componentFiles, panelLayoutSource) {
  const violations = [];
  const declaredPanels = [];
  const extendedBaseNames = new Set();

  for (const { file, code } of componentFiles) {
    const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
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

  for (const panel of declaredPanels) {
    // Intermediate base classes (like TokenListPanel) are extended by concrete panels.
    if (extendedBaseNames.has(panel.name) || HEADER_MOUNTED_PANELS.has(panel.name)) continue;
    const refRe = new RegExp(`\\b${panel.name}\\b`);
    if (!refRe.test(panelLayoutSource)) {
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
  const hasCanonical = /\b(?:runSeed|runFredSeed|runBisSeed|runFoodPriceSource|runBundle|writeSeedMeta|writeFreshnessMetadata|writeExtraKeyWithMetaAtomically)\b/.test(code)
    || /seed-meta:/.test(code);
  if (hasCanonical) return [];
  return [{
    rule: 'seeder-runseed-and-meta',
    file,
    line: 1,
    message: 'Seeder must use runSeed(...) from scripts/_seed-utils.mjs (or writeSeedMeta) so seed-meta:<key> is written and monitored.',
  }];
}

export function extractSeedOwnedHealthKeys(healthSource) {
  return new Set(
    [...healthSource.matchAll(/['"]([a-z0-9_-]+:[a-z0-9_:-]+)['"]/g)].map((m) => m[1]),
  );
}

export function checkSeedOwnedRedisRawRead(
  file,
  code,
  seedOwnedKeys,
  allowlist = LEGACY_RAW_READ_ALLOWLIST,
) {
  const violations = [];
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const constStrings = new Map();

  function collectConsts(node) {
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.initializer
      && (ts.isStringLiteral(node.initializer) || ts.isNoSubstitutionTemplateLiteral(node.initializer))
    ) {
      constStrings.set(node.name.text, node.initializer.text);
    }
    ts.forEachChild(node, collectConsts);
  }
  collectConsts(sf);

  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(sf) === 'getCachedJson') {
      const arg0 = node.arguments[0];
      const arg1 = node.arguments[1];
      let resolvedKey = null;
      if (arg0 && (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0))) {
        resolvedKey = arg0.text;
      } else if (arg0 && ts.isIdentifier(arg0) && constStrings.has(arg0.text)) {
        resolvedKey = constStrings.get(arg0.text);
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
  }
  visit(sf);
  return violations;
}

export function checkServerFetchUserAgent(
  file,
  code,
  allowlist = LEGACY_MISSING_UA_ALLOWLIST,
) {
  if (allowlist.has(file)) return [];
  const violations = [];
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);

  function visit(node) {
    if (
      ts.isCallExpression(node)
      && /^(?:(?:globalThis\.)?fetch|fetchFn|fetchImpl|fetcher)$/.test(node.expression.getText(sf))
    ) {
      const target = node.arguments[0]?.getText(sf) ?? '';
      if (/redis|upstash|\/pipeline|\/get\/|\/getdel\/|\/set\/|\/scan\/|\/lrange\/|\/strlen\/|convex/i.test(target)) {
        return;
      }
      const opt = node.arguments[1];
      if (opt && ts.isObjectLiteralExpression(opt)) {
        const hasOptSpread = opt.properties.some(ts.isSpreadAssignment);
        if (hasOptSpread) return;
        const hdrProp = opt.properties.find(
          (p) => ts.isPropertyAssignment(p) && p.name.getText(sf).replace(/['"]/g, '') === 'headers',
        );
        if (!hdrProp) {
          violations.push({
            rule: 'server-fetch-user-agent',
            file,
            line: lineOf(sf, node),
            message: 'Server/seeder fetch() call is missing headers["User-Agent"] — include a descriptive User-Agent (e.g. CHROME_UA).',
          });
        } else if (ts.isObjectLiteralExpression(hdrProp.initializer)) {
          const hasHdrSpread = hdrProp.initializer.properties.some(ts.isSpreadAssignment);
          const hasUa = hdrProp.initializer.properties.some(
            (p) => ts.isPropertyAssignment(p) && /^['"]?user-agent['"]?$/i.test(p.name.getText(sf)),
          );
          if (!hasHdrSpread && !hasUa) {
            violations.push({
              rule: 'server-fetch-user-agent',
              file,
              line: lineOf(sf, node),
              message: 'Server/seeder fetch() headers omit "User-Agent" — include a descriptive User-Agent (e.g. CHROME_UA).',
            });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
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

export function runAllChecks(root = REPO_ROOT) {
  const files = listRepoFiles(root);
  const violations = [];
  violations.push(...checkNoStrayBundleFixtures(files));

  const healthPath = path.join(root, 'api/health.js');
  const seedOwnedKeys = existsSync(healthPath)
    ? extractSeedOwnedHealthKeys(readFileSync(healthPath, 'utf8'))
    : new Set();

  const panelLayoutPath = path.join(root, 'src/app/panel-layout.ts');
  const panelLayoutSource = existsSync(panelLayoutPath)
    ? readFileSync(panelLayoutPath, 'utf8')
    : '';
  const componentFiles = [];

  for (const rel of files) {
    if (rel.startsWith('proto/worldmonitor/') && rel.endsWith('.proto')) {
      const content = readFileSync(path.join(root, rel), 'utf8');
      violations.push(...checkProtoConventions(rel, content));
      continue;
    }

    if (!CODE_EXT_RE.test(rel) || TEST_OR_GEN_RE.test(rel)) continue;
    if (!/^(?:api|server|scripts|src)\//.test(rel)) continue;

    const code = readFileSync(path.join(root, rel), 'utf8');

    violations.push(...checkFetchBind(rel, code));
    violations.push(...checkEnvParsersAndAbsHome(rel, code));

    if (/^(?:api|server)\//.test(rel)) {
      violations.push(...checkEdgeNodeImports(rel, code));
    }

    if (/^src\/components\/.*\.ts$/.test(rel)) {
      componentFiles.push({ file: rel, code });
    }

    if (/^scripts\/seed-[^/]+\.mjs$/.test(rel) && !rel.includes('seed-bundle-')) {
      violations.push(...checkSeederRunSeed(rel, code));
      violations.push(...checkServerFetchUserAgent(rel, code));
    }

    if (/^server\/worldmonitor\/.*\.ts$/.test(rel)) {
      violations.push(...checkSeedOwnedRedisRawRead(rel, code, seedOwnedKeys));
      violations.push(...checkServerFetchUserAgent(rel, code));
    }
  }

  if (panelLayoutSource) {
    violations.push(...checkPanelRegistration(componentFiles, panelLayoutSource));
  }

  return violations;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const violations = runAllChecks(REPO_ROOT);
  if (violations.length > 0) {
    for (const v of violations) {
      process.stderr.write(`${v.file}:${v.line} [${v.rule}] ${v.message}\n`);
    }
    process.stderr.write(`\nenforce-agent-invariants: ${violations.length} violation(s) found.\n`);
    process.exit(1);
  }
  process.stdout.write('enforce-agent-invariants: ok (all 9 invariant groups clean)\n');
}

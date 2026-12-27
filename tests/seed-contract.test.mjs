import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import {
  REQUIRED_SEED_OPTIONS,
  SeedContractError,
  validateDescriptor,
  resolveRecordCount,
} from '../scripts/_seed-contract.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const scriptsDir = resolve(here, '..', 'scripts');

function minimalDescriptor(overrides = {}) {
  return {
    domain: 'test',
    resource: 'thing',
    canonicalKey: 'test:thing:v1',
    fetchFn: async () => ({}),
    validateFn: () => true,
    declareRecords: (d) => (d?.items?.length ?? 0),
    ttlSeconds: 3600,
    sourceVersion: 'v1',
    schemaVersion: 1,
    maxStaleMin: 120,
    ...overrides,
  };
}

// ─── validateDescriptor ────────────────────────────────────────────────────

test('validateDescriptor: accepts a minimal valid descriptor', () => {
  assert.doesNotThrow(() => validateDescriptor(minimalDescriptor()));
});

test('validateDescriptor: rejects non-object input', () => {
  assert.throws(() => validateDescriptor(null), SeedContractError);
  assert.throws(() => validateDescriptor('string'), SeedContractError);
});

function expectThrows(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail('expected function to throw');
}

for (const field of [
  'domain', 'resource', 'canonicalKey', 'fetchFn', 'validateFn',
  'declareRecords', 'ttlSeconds', 'sourceVersion', 'schemaVersion', 'maxStaleMin',
]) {
  test(`validateDescriptor: rejects missing required field "${field}"`, () => {
    const d = minimalDescriptor();
    delete d[field];
    const err = expectThrows(() => validateDescriptor(d));
    assert.ok(err instanceof SeedContractError, `expected SeedContractError, got ${err?.constructor?.name}`);
    assert.equal(err.field, field);
  });
}

test('validateDescriptor: rejects wrong type on ttlSeconds', () => {
  assert.throws(() => validateDescriptor(minimalDescriptor({ ttlSeconds: '3600' })), SeedContractError);
});

test('validateDescriptor: rejects ttlSeconds <= 0', () => {
  assert.throws(() => validateDescriptor(minimalDescriptor({ ttlSeconds: 0 })), SeedContractError);
  assert.throws(() => validateDescriptor(minimalDescriptor({ ttlSeconds: -5 })), SeedContractError);
});

test('validateDescriptor: rejects non-finite ttlSeconds (NaN, Infinity)', () => {
  // `typeof NaN === "number"` and `NaN > 0 === false`, so the old check
  // silently accepted it; Number.isFinite is what we actually want.
  assert.throws(() => validateDescriptor(minimalDescriptor({ ttlSeconds: NaN })), SeedContractError);
  assert.throws(() => validateDescriptor(minimalDescriptor({ ttlSeconds: Infinity })), SeedContractError);
  assert.throws(() => validateDescriptor(minimalDescriptor({ ttlSeconds: -Infinity })), SeedContractError);
});

test('validateDescriptor: rejects non-finite maxStaleMin (NaN, Infinity)', () => {
  assert.throws(() => validateDescriptor(minimalDescriptor({ maxStaleMin: NaN })), SeedContractError);
  assert.throws(() => validateDescriptor(minimalDescriptor({ maxStaleMin: Infinity })), SeedContractError);
});

for (const field of ['domain', 'resource', 'canonicalKey', 'sourceVersion']) {
  test(`validateDescriptor: rejects empty string for "${field}"`, () => {
    const err = expectThrows(() => validateDescriptor(minimalDescriptor({ [field]: '' })));
    assert.ok(err instanceof SeedContractError);
    assert.equal(err.field, field);
  });

  test(`validateDescriptor: rejects whitespace-only string for "${field}"`, () => {
    const err = expectThrows(() => validateDescriptor(minimalDescriptor({ [field]: '   ' })));
    assert.ok(err instanceof SeedContractError);
    assert.equal(err.field, field);
  });
}

test('validateDescriptor: rejects non-integer schemaVersion', () => {
  assert.throws(() => validateDescriptor(minimalDescriptor({ schemaVersion: 1.5 })), SeedContractError);
  assert.throws(() => validateDescriptor(minimalDescriptor({ schemaVersion: 0 })), SeedContractError);
});

test('validateDescriptor: rejects invalid populationMode', () => {
  assert.throws(() => validateDescriptor(minimalDescriptor({ populationMode: 'never' })), SeedContractError);
});

test('validateDescriptor: accepts valid populationMode values', () => {
  assert.doesNotThrow(() => validateDescriptor(minimalDescriptor({ populationMode: 'scheduled' })));
  assert.doesNotThrow(() => validateDescriptor(minimalDescriptor({ populationMode: 'on_demand' })));
});

test('validateDescriptor: rejects unknown fields (prevents silent typos)', () => {
  const err = expectThrows(() => validateDescriptor(minimalDescriptor({ recordCoount: 5 })));
  assert.ok(err instanceof SeedContractError);
  assert.equal(err.field, 'recordCoount');
});

// ─── resolveRecordCount ────────────────────────────────────────────────────

test('resolveRecordCount: returns non-negative integer', () => {
  assert.equal(resolveRecordCount((d) => d.length, [1, 2, 3]), 3);
  assert.equal(resolveRecordCount(() => 0, null), 0);
});

test('resolveRecordCount: rejects negative returns', () => {
  assert.throws(() => resolveRecordCount(() => -1, {}), SeedContractError);
});

test('resolveRecordCount: rejects non-integer returns', () => {
  assert.throws(() => resolveRecordCount(() => 1.5, {}), SeedContractError);
  assert.throws(() => resolveRecordCount(() => 'three', {}), SeedContractError);
  assert.throws(() => resolveRecordCount(() => null, {}), SeedContractError);
});

test('resolveRecordCount: wraps thrown errors with SeedContractError + cause', () => {
  const err = expectThrows(() => resolveRecordCount(() => { throw new Error('boom'); }, {}));
  assert.ok(err instanceof SeedContractError);
  assert.match(err.message, /declareRecords threw: boom/);
  assert.equal(err.cause?.message, 'boom');
});

test('SeedContractError: accepts cause via options bag (Error v2 spec)', () => {
  const underlying = new TypeError('inner');
  const err = new SeedContractError('wrap', { field: 'declareRecords', cause: underlying });
  assert.equal(err.cause, underlying);
  assert.equal(err.field, 'declareRecords');
});

test('resolveRecordCount: rejects non-function declareRecords', () => {
  assert.throws(() => resolveRecordCount('not a function', {}), SeedContractError);
});

// Parse source without loading seeders or contacting providers.
function missingSeedOptions(code) {
  const source = ts.createSourceFile('seed.mjs', code, ts.ScriptTarget.Latest, true);
  const runners = new Set();
  const namespaces = new Set();
  const constants = new Map();

  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)
      && statement.moduleSpecifier.text.endsWith('/_seed-utils.mjs')) {
      const bindings = statement.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const entry of bindings.elements) {
          if ((entry.propertyName ?? entry.name).text === 'runSeed') runners.add(entry.name.text);
        }
      } else if (bindings && ts.isNamespaceImport(bindings)) {
        namespaces.add(bindings.name.text);
      }
    }
  }

  function isRunner(node) {
    return ts.isIdentifier(node) ? runners.has(node.text)
      : ts.isPropertyAccessExpression(node) && node.name.text === 'runSeed'
        && ts.isIdentifier(node.expression) && namespaces.has(node.expression.text);
  }

  function collectDeclarations(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)
      && (node.parent.flags & ts.NodeFlags.Const) && node.initializer) {
      // Treat duplicate names in separate scopes as unresolved.
      constants.set(node.name.text, constants.has(node.name.text) ? null : node.initializer);
    }
    if (ts.isBindingElement(node) && ts.isIdentifier(node.name)
      && node.initializer && isRunner(node.initializer)) {
      runners.add(node.name.text);
    }
    ts.forEachChild(node, collectDeclarations);
  }
  collectDeclarations(source);

  function optionEntries(node, seen = new Set()) {
    if (!node || seen.has(node)) return [];
    seen.add(node);
    const unwrapped = ts.skipOuterExpressions(node);
    if (ts.isIdentifier(unwrapped)) return optionEntries(constants.get(unwrapped.text), seen);
    if (ts.isCallExpression(unwrapped) && unwrapped.expression.getText(source) === 'Object.freeze') {
      return optionEntries(unwrapped.arguments[0], seen);
    }
    if (!ts.isObjectLiteralExpression(unwrapped)) return [];
    return unwrapped.properties.flatMap((property) => {
      if (ts.isSpreadAssignment(property)) return optionEntries(property.expression, new Set(seen));
      if (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property) || ts.isMethodDeclaration(property)) {
        const { name } = property;
        if (ts.isIdentifier(name) || ts.isStringLiteral(name)) {
          const value = ts.isPropertyAssignment(property) ? ts.skipOuterExpressions(property.initializer) : null;
          const absent = value && (value.kind === ts.SyntaxKind.NullKeyword
            || ts.isVoidExpression(value) || (ts.isIdentifier(value) && value.text === 'undefined'));
          return [[name.text, !absent]];
        }
      }
      return [];
    });
  }

  const missing = [];
  function visit(node) {
    if (ts.isCallExpression(node) && isRunner(ts.skipOuterExpressions(node.expression))) {
      const fields = new Map(optionEntries(node.arguments[4]));
      missing.push(REQUIRED_SEED_OPTIONS.filter((field) => !fields.get(field)));
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return missing;
}

test('seeder option scan sees renamed and namespace calls, named options and spreads', () => {
  const calls = missingSeedOptions(`
    import { runSeed as seed } from './_seed-utils.mjs';
    import * as utils from './_seed-utils.mjs';
    const options = Object.freeze({
      validateFn, declareRecords, ttlSeconds: 60,
      sourceVersion: 'v1', schemaVersion: 1, maxStaleMin: 30,
    });
    seed('d', 'r', 'key', fetchData, { ...options });
    utils.runSeed('d', 'r', 'key', fetchData, { extra: { ...options, declareRecords } });
    seed('d', 'r', 'key', fetchData, { ...options, declareRecords: undefined, ttlSeconds: null });
    seed('d', 'r', 'key', fetchData, { ...options, declareRecords: undefined, ...options });
    // seed('d', 'r', 'comment', fetchData, {});
  `);
  assert.deepEqual(calls, [[], REQUIRED_SEED_OPTIONS, ['declareRecords', 'ttlSeconds'], []]);
});

test('seeder option scan checks dependency-injected calls with runSeed as the default', () => {
  assert.deepEqual(missingSeedOptions(`
    import { runSeed } from './_seed-utils.mjs';
    function main(deps = {}) {
      const { seed = runSeed } = deps;
      return seed('d', 'r', 'key', fetchData, { ttlSeconds: 60 });
    }
  `), [REQUIRED_SEED_OPTIONS.filter((field) => field !== 'ttlSeconds')]);
});

test('seeders cannot add calls missing required runSeed options', async (t) => {
  const baseline = JSON.parse(await readFile(resolve(here, 'fixtures', 'legacy-seeder-options.json'), 'utf8'));
  const entries = await readdir(scriptsDir);
  const exemptions = {};
  const failures = [];
  let callCount = 0;
  for (const file of entries.sort()) {
    if (!file.startsWith('seed-') || !file.endsWith('.mjs')) continue;
    const calls = missingSeedOptions(await readFile(resolve(scriptsDir, file), 'utf8'));
    callCount += calls.length;
    for (const field of calls.flat()) {
      const options = exemptions[file] ??= {};
      options[field] = (options[field] ?? 0) + 1;
    }
    for (const [field, count] of Object.entries(exemptions[file] ?? {})) {
      if (count > (baseline[file]?.[field] ?? 0)) {
        failures.push(`scripts/${file}: ${count} runSeed call(s) missing ${field}`);
      }
    }
  }
  assert.ok(callCount > 0, 'expected to scan production runSeed calls');
  t.diagnostic(`Scanned ${callCount} runSeed calls. ${Object.keys(exemptions).length} seeders have option exceptions.`);
  assert.deepEqual(failures, [], 'Provide the required options at these call sites');
  assert.deepEqual(exemptions, baseline, 'Remove migrated or deleted entries from tests/fixtures/legacy-seeder-options.json');
});

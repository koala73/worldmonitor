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

// Infer option shapes across imports without executing the seeders.
function seedProgram(files, fixtures = new Map()) {
  const options = {
    allowJs: true,
    noEmit: true,
    module: ts.ModuleKind.NodeNext,
    strictNullChecks: true,
    types: [],
  };
  const host = ts.createCompilerHost(options);
  if (fixtures.size) {
    const readFile = host.readFile;
    const fileExists = host.fileExists;
    host.readFile = (file) => fixtures.get(file) ?? readFile(file);
    host.fileExists = (file) => fixtures.has(file) || fileExists(file);
  }
  return ts.createProgram(files, options, host);
}

function missingSeedOptions(source, checker) {
  function isRunner(node, seen = new Set()) {
    if (seen.has(node)) return false;
    seen.add(node);
    const fn = checker.getTypeAtLocation(node).getSymbol();
    if (fn?.name === 'runSeed' && fn.valueDeclaration?.getSourceFile().fileName.endsWith('/_seed-utils.mjs')) {
      return true;
    }
    // An untyped dependency bag can obscure the default function's type.
    if (!ts.isIdentifier(node)) return false;
    const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
    return declaration && (ts.isBindingElement(declaration) || ts.isParameter(declaration))
      && declaration.initializer && isRunner(declaration.initializer, seen);
  }

  function argumentType(args, index) {
    const [first] = args;
    if (args.length === 1 && ts.isSpreadElement(first)) {
      const tuple = checker.getTypeAtLocation(first.expression);
      if (!checker.isTupleType(tuple)) return undefined;
      const element = checker.getPropertyOfType(tuple, String(index));
      return element && checker.getTypeOfSymbolAtLocation(element, first);
    }
    if (args[index] && !args.slice(0, index + 1).some(ts.isSpreadElement)) {
      return checker.getTypeAtLocation(args[index]);
    }
    return undefined;
  }

  const calls = [];
  function visit(node) {
    if (ts.isCallExpression(node) && isRunner(ts.skipOuterExpressions(node.expression))) {
      const key = argumentType(node.arguments, 2);
      const shape = argumentType(node.arguments, 4);
      const missing = REQUIRED_SEED_OPTIONS.filter((field) => {
        const property = shape && checker.getPropertyOfType(shape, field);
        if (!property || property.flags & ts.SymbolFlags.Optional) return true;
        const value = checker.getTypeOfSymbolAtLocation(property, node);
        return value !== checker.getNonNullableType(value);
      });
      calls.push({
        key: key?.isStringLiteral() ? key.value : undefined,
        line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        missing,
      });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return calls;
}

function scanFixture(code, helpers = {}) {
  const entry = resolve(here, 'fixtures', 'seed-contract-entry.mjs');
  const sources = new Map([
    [entry, code],
    [resolve(dirname(entry), '_seed-utils.mjs'), 'export async function runSeed() {}'],
  ]);
  for (const [file, content] of Object.entries(helpers)) {
    sources.set(resolve(dirname(entry), file), content);
  }
  const program = seedProgram([entry], sources);
  return missingSeedOptions(program.getSourceFile(entry), program.getTypeChecker()).map((call) => call.missing);
}

test('seeder option scan sees renamed and namespace calls, named options and spreads', () => {
  const calls = scanFixture(`
    import { runSeed as seed } from './_seed-utils.mjs';
    import * as utils from './_seed-utils.mjs';
    const alias = seed;
    const { runSeed: fromNamespace } = utils;
    const options = Object.freeze({
      validateFn, declareRecords, ttlSeconds: 60,
      sourceVersion: 'v1', schemaVersion: 1, maxStaleMin: 30,
    });
    seed('d', 'r', 'key', fetchData, { ...options });
    utils.runSeed('d', 'r', 'key', fetchData, { extra: { ...options, declareRecords } });
    seed('d', 'r', 'key', fetchData, { ...options, declareRecords: undefined, ttlSeconds: null });
    seed('d', 'r', 'key', fetchData, { ...options, declareRecords: undefined, ...options });
    alias('d', 'r', 'key', fetchData, {});
    fromNamespace('d', 'r', 'key', fetchData, {});
    utils['runSeed']('d', 'r', 'key', fetchData, {});
    // seed('d', 'r', 'comment', fetchData, {});
  `);
  assert.deepEqual(calls, [[], REQUIRED_SEED_OPTIONS, ['declareRecords', 'ttlSeconds'], [],
    REQUIRED_SEED_OPTIONS, REQUIRED_SEED_OPTIONS, REQUIRED_SEED_OPTIONS]);
});

test('seeder option scan rejects nullish values from shorthand and later spreads', () => {
  assert.deepEqual(scanFixture(`
    import { runSeed } from './_seed-utils.mjs';
    const options = { validateFn: () => true, declareRecords: () => 1, ttlSeconds: 60,
      sourceVersion: 'v1', schemaVersion: 1, maxStaleMin: 30 };
    const declareRecords = undefined;
    runSeed('d', 'r', 'key', fetchData, { ...options, declareRecords });
    function main(overrides = { declareRecords: undefined }) {
      runSeed('d', 'r', 'key', fetchData, { ...options, ...overrides });
      runSeed('d', 'r', 'key', fetchData, { ...options, ...overrides, declareRecords: () => 1 });
    }
  `), [['declareRecords'], ['declareRecords'], []]);
});

test('seeder option scan checks dependency-injected calls with runSeed as the default', () => {
  assert.deepEqual(scanFixture(`
    import { runSeed } from './_seed-utils.mjs';
    function main(deps = {}) {
      const { seed = runSeed } = deps;
      return seed('d', 'r', 'key', fetchData, { ttlSeconds: 60 });
    }
  `), [REQUIRED_SEED_OPTIONS.filter((field) => field !== 'ttlSeconds')]);
});

test('seeder option scan checks required fields across imported factory return paths', () => {
  const calls = scanFixture(`
    import { runSeed } from './_seed-utils.mjs';
    import { optionsFor as options, seedArgs } from './seed-contract-factory.mjs';
    runSeed('d', 'r', 'key', fetchData, options());
    runSeed('d', 'r', 'other', fetchData, { ...options(), declareRecords: () => 1 });
    runSeed(...seedArgs());
  `, {
    'seed-contract-factory.mjs': `
      export function optionsFor() {
        const common = { validateFn: () => true, ttlSeconds: 60,
          sourceVersion: 'v1', schemaVersion: 1, maxStaleMin: 30 };
        if (Math.random() < 0.5) return { ...common, declareRecords: () => 1 };
        return common;
      }
      export function seedArgs() {
        return /** @type {const} */ (['d', 'r', 'spread', () => [], optionsFor()]);
      }
    `,
  });
  assert.deepEqual(calls, [['declareRecords'], [], ['declareRecords']]);
});

test('seeders cannot add calls missing required runSeed options', async (t) => {
  const baseline = JSON.parse(await readFile(resolve(here, 'fixtures', 'legacy-seeder-options.json'), 'utf8'));
  const files = (await readdir(scriptsDir)).sort().filter((file) => /^seed-.*\.mjs$/.test(file));
  const program = seedProgram(files.map((file) => resolve(scriptsDir, file)));
  const checker = program.getTypeChecker();
  const exemptions = {};
  const failures = [];
  let callCount = 0;
  for (const file of files) {
    const calls = missingSeedOptions(program.getSourceFile(resolve(scriptsDir, file)), checker);
    callCount += calls.length;
    for (const { key, line, missing } of calls) {
      if (!missing.length) continue;
      const location = `scripts/${file}:${line}`;
      if (key === undefined || calls.filter((call) => call.key === key).length !== 1) {
        failures.push(`${location}: runSeed needs a unique literal cache key to use a legacy exception (${missing.join(', ')})`);
        continue;
      }
      (exemptions[file] ??= {})[key] = missing;
      const uncovered = missing.filter((field) => !baseline[file]?.[key]?.includes(field));
      if (uncovered.length) failures.push(`${location}: runSeed for ${key} missing ${uncovered.join(', ')}`);
    }
  }
  assert.ok(callCount > 0, 'expected to scan production runSeed calls');
  t.diagnostic(`Scanned ${callCount} runSeed calls. ${Object.keys(exemptions).length} seeders have option exceptions.`);
  assert.deepEqual(failures, [], 'Provide the required options at these call sites');
  assert.deepEqual(exemptions, baseline, 'Remove migrated or deleted entries from tests/fixtures/legacy-seeder-options.json');
});

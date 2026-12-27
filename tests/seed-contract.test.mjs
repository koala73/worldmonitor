import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path, { dirname, resolve } from 'node:path';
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
    host.readFile = (file) => fixtures.get(resolve(file)) ?? readFile(file);
    host.fileExists = (file) => fixtures.has(resolve(file)) || fileExists(file);
  }
  return ts.createProgram(files, options, host);
}

function typeMembers(type) {
  return type ? (type.isUnion() ? type.types : [type]) : [];
}

function inspectSeedOptions(source, program) {
  const checker = program.getTypeChecker();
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
  const mutations = [];
  const copies = [];
  const invocations = [];
  const reassigned = new Set();
  const escapedFactories = new Set();
  const lineOf = (node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

  function collectReferences(node) {
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node);
      if (ts.isWriteAccess(node)) reassigned.add(symbol);
      const declaration = symbol?.valueDeclaration;
      if (declaration && ts.isFunctionDeclaration(declaration) && node !== declaration.name
        && !(ts.isCallExpression(node.parent) && node.parent.expression === node)) {
        escapedFactories.add(declaration);
      }
    }
    ts.forEachChild(node, collectReferences);
  }
  collectReferences(source);

  function possiblyNullish(type) {
    return type !== checker.getNonNullableType(type) || typeMembers(type).some((member) =>
      member.flags & (ts.TypeFlags.Void | ts.TypeFlags.Any | ts.TypeFlags.Unknown));
  }

  function suppliesField(shape, field, node) {
    const property = shape && checker.getPropertyOfType(shape, field);
    return property && !(property.flags & ts.SymbolFlags.Optional)
      && !possiblyNullish(checker.getTypeOfSymbolAtLocation(property, node));
  }

  function objectReference(expression) {
    let receiver = ts.skipOuterExpressions(expression);
    const seen = new Set();
    const shapes = new Set(typeMembers(checker.getTypeAtLocation(expression)));
    while (!seen.has(receiver)) {
      for (const type of typeMembers(checker.getTypeAtLocation(receiver))) shapes.add(type);
      if (!ts.isIdentifier(receiver)) break;
      seen.add(receiver);
      const symbol = checker.getSymbolAtLocation(receiver);
      const declaration = symbol?.valueDeclaration;
      if (declaration && ts.isParameter(declaration) && !reassigned.has(symbol)) {
        return { shapes, parameter: declaration };
      }
      if (!declaration || !ts.isVariableDeclaration(declaration)
        || !(declaration.parent.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let))
        || reassigned.has(symbol) || !declaration.initializer) break;
      const initializer = ts.skipOuterExpressions(declaration.initializer);
      if (!ts.isIdentifier(initializer)) {
        for (const type of typeMembers(checker.getTypeAtLocation(initializer))) shapes.add(type);
        return { shapes, allocation: ts.isObjectLiteralExpression(initializer) ? initializer : undefined };
      }
      receiver = initializer;
    }
    return { shapes };
  }

  function readKeys({ shapes, parameter }) {
    return parameter ? [...shapes, parameter] : shapes;
  }

  function recordMutation(target, node, value) {
    const operand = ts.skipOuterExpressions(target);
    let field;
    if (ts.isPropertyAccessExpression(operand)) {
      field = operand.name.text;
    } else if (ts.isElementAccessExpression(operand)) {
      const key = checker.getTypeAtLocation(operand.argumentExpression);
      if (key.isStringLiteral()) field = key.value;
    }
    if (!REQUIRED_SEED_OPTIONS.includes(field)) return;
    if (value && !possiblyNullish(checker.getTypeAtLocation(value))) return;
    mutations.push({ node, line: lineOf(node), field, ...objectReference(operand.expression),
      action: value ? 'assign a possibly nullish value to' : 'delete' });
  }

  function recordCopy(node, input, output, fields = REQUIRED_SEED_OPTIONS) {
    while (ts.isParenthesizedExpression(output.parent)) output = output.parent;
    const target = ts.isVariableDeclaration(output.parent) ? output.parent.name : output;
    const targets = new Set([...typeMembers(checker.getTypeAtLocation(output)), ...typeMembers(checker.getTypeAtLocation(target))]);
    const factory = ts.isReturnStatement(output.parent) ? ts.findAncestor(output.parent, ts.isFunctionLike)
      : ts.isArrowFunction(output.parent) ? output.parent : undefined;
    if (factory) {
      for (const type of typeMembers(checker.getContextualType(output))) targets.add(type);
      const signature = checker.getSignatureFromDeclaration(factory);
      if (signature) {
        for (const type of typeMembers(checker.getReturnTypeOfSignature(signature))) targets.add(type);
      }
    }
    copies.push({ node, factory, fields, sources: readKeys(objectReference(input)), targets });
  }

  function isSpreadProperty(declaration) {
    if (ts.isObjectLiteralExpression(declaration.parent)) return true;
    if (!ts.isPropertyDeclaration(declaration) || !declaration.initializer) return false;
    const owner = declaration.parent;
    // Recognize simple fields whose construction has no other initialization to trace.
    return ts.isClassLike(owner) && !owner.heritageClauses?.length
      && owner.members.every((member) => member === declaration || ts.isMethodDeclaration(member));
  }

  function recordSpreads(node) {
    const fields = new Set(REQUIRED_SEED_OPTIONS);
    for (const property of [...node.properties].reverse()) {
      if (ts.isSpreadAssignment(property)) {
        recordCopy(property, property.expression, node, [...fields]);
        const shape = checker.getTypeAtLocation(property.expression);
        for (const field of fields) {
          // Only suppress an earlier read when the later spread copies the field.
          // Members declared on a prototype or only in a type do not prove that.
          const declarations = checker.getPropertyOfType(shape, field)?.getDeclarations();
          if (declarations?.length && declarations.every(isSpreadProperty)
            && suppliesField(shape, field, property)) fields.delete(field);
        }
        continue;
      }
      const name = property.name;
      if (name && (ts.isIdentifier(name) || ts.isStringLiteral(name))) fields.delete(name.text);
      if (name && ts.isComputedPropertyName(name)) {
        const key = checker.getTypeAtLocation(name.expression);
        if (key.isStringLiteral()) fields.delete(key.value);
      }
    }
  }

  function isFreezeCall(node) {
    const declaration = checker.getResolvedSignature(node)?.getDeclaration();
    return declaration && ts.isMethodSignature(declaration) && ts.isIdentifier(declaration.name)
      && declaration.name.text === 'freeze' && program.isSourceFileDefaultLibrary(declaration.getSourceFile());
  }

  function recordArguments(node) {
    const declaration = checker.getResolvedSignature(node)?.getDeclaration();
    const targetFile = declaration?.getSourceFile();
    if (!targetFile || targetFile.isDeclarationFile || program.isSourceFileFromExternalLibrary(targetFile)) return;
    invocations.push({ declaration, node });
    for (const [index, parameter] of declaration.parameters.entries()) {
      if (!parameter || parameter.dotDotDotToken || !ts.isIdentifier(parameter.name)) continue;
      const type = checker.getTypeAtLocation(parameter.name);
      if (!REQUIRED_SEED_OPTIONS.some((field) => checker.getPropertyOfType(type, field))) continue;
      const argumentShape = argumentType(node.arguments, index);
      if (!argumentShape) continue;
      const argument = node.arguments[index];
      const sources = argument && !ts.isSpreadElement(argument)
        ? readKeys(objectReference(argument)) : typeMembers(argumentShape);
      copies.push({ node, fields: REQUIRED_SEED_OPTIONS, sources, targets: [parameter] });
    }
  }

  function visit(node) {
    if (ts.isDeleteExpression(node)) {
      recordMutation(node.expression, node);
    }
    if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      || node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken)) {
      recordMutation(node.left, node, node.right);
    }
    if (ts.isObjectLiteralExpression(node) && node.properties.some(ts.isSpreadAssignment)) recordSpreads(node);
    if (ts.isCallExpression(node) && node.arguments.length === 1 && isFreezeCall(node)) {
      recordCopy(node, node.arguments[0], node);
    } else if (ts.isCallExpression(node) && !isRunner(ts.skipOuterExpressions(node.expression))) {
      recordArguments(node);
    } else if (ts.isCallExpression(node)) {
      const key = argumentType(node.arguments, 2);
      const shape = argumentType(node.arguments, 4);
      const missing = REQUIRED_SEED_OPTIONS.filter((field) => !suppliesField(shape, field, node));
      const options = node.arguments[4];
      const shapes = shape && options ? readKeys(objectReference(options)) : typeMembers(shape);
      calls.push({
        node,
        key: key?.isStringLiteral() ? key.value : undefined,
        line: lineOf(node),
        missing,
        shapes,
      });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return { calls, mutations, copies, invocations, escapedFactories };
}

function scriptPath(root, filename, paths = path) {
  const file = paths.relative(root, filename);
  if (file && file !== '..' && !file.startsWith(`..${paths.sep}`) && !paths.isAbsolute(file)) {
    return file.split(paths.sep).join('/');
  }
  return undefined;
}

function seedSources(program, root) {
  const checker = program.getTypeChecker();
  const sources = [];
  const optionReads = new Map();
  const pendingFields = [];
  const copiesByTarget = new Map();
  const callsByDeclaration = new Map();
  const escapedFactories = new Set();

  function trackRead(keys, read, fields = REQUIRED_SEED_OPTIONS) {
    for (const key of keys) {
      if (!optionReads.has(key)) optionReads.set(key, new Map());
      const reads = optionReads.get(key);
      for (const field of fields) {
        if (!reads.has(field)) {
          reads.set(field, new Set());
          pendingFields.push({ key, field });
        }
        reads.get(field).add(read);
      }
    }
  }

  for (const source of program.getSourceFiles()) {
    const file = scriptPath(root, source.fileName);
    if (!file || source.isDeclarationFile || program.isSourceFileFromExternalLibrary(source)) continue;
    const inspected = inspectSeedOptions(source, program);
    sources.push({ file, ...inspected });
    for (const factory of inspected.escapedFactories) escapedFactories.add(factory);
    for (const call of inspected.calls) trackRead(call.shapes, call);
    for (const { declaration, node } of inspected.invocations) {
      if (!callsByDeclaration.has(declaration)) callsByDeclaration.set(declaration, []);
      callsByDeclaration.get(declaration).push(node);
    }
    for (const copy of inspected.copies) {
      for (const target of copy.targets) {
        if (!copiesByTarget.has(target)) copiesByTarget.set(target, []);
        copiesByTarget.get(target).push(copy);
      }
    }
  }
  // A spread reads the source when the copy is made. Mutating the original
  // later in the same straight-line block cannot change the copy.
  for (const { key, field } of pendingFields) {
    for (const copy of copiesByTarget.get(key) ?? []) {
      if (copy.fields.includes(field)) trackRead(copy.sources, copy, [field]);
    }
  }

  function executionScope(node) {
    return ts.findAncestor(node, (parent) =>
      ts.isBlock(parent) || ts.isSourceFile(parent) || ts.isFunctionLike(parent) || ts.isIterationStatement(parent, false));
  }

  function mayAffectRead(write, { node: read, factory }, allocation) {
    const block = executionScope(write);
    // A helper can run again with the same captured object, but it allocates
    // an object literal in its own body anew on each call.
    const localObject = allocation && ts.isBlock(block) && ts.isFunctionLike(block.parent)
      && executionScope(allocation) === block;
    // A direct synchronous factory can copy the object before a later write
    // in the same straight-line scope. Otherwise keep the conservative check.
    const invocations = factory && ts.isFunctionDeclaration(factory) && !escapedFactories.has(factory)
      && !factory.asteriskToken && !factory.modifiers?.some((modifier) =>
        modifier.kind === ts.SyntaxKind.AsyncKeyword || modifier.kind === ts.SyntaxKind.ExportKeyword
        || modifier.kind === ts.SyntaxKind.DefaultKeyword) && callsByDeclaration.get(factory);
    if ((ts.isSourceFile(block) || localObject) && invocations?.length
      && invocations.every((call) => executionScope(call) === block)) {
      return invocations.some((call) => write.getEnd() <= call.getEnd());
    }
    return block !== executionScope(read) || !(ts.isSourceFile(block) || localObject) || write.getEnd() <= read.getEnd();
  }

  return sources.map(({ file, calls, mutations }) => ({
    file,
    calls,
    mutations: mutations.filter(({ shapes, parameter, field, node, allocation }) => {
      const keys = [...shapes].filter((type) => checker.getPropertyOfType(type, field));
      if (parameter) keys.push(parameter);
      return keys.some((key) =>
        [...(optionReads.get(key)?.get(field) ?? [])].some((read) => mayAffectRead(node, read, allocation)));
    }),
  }));
}

function fixtureSources(code, helpers = {}) {
  const entry = resolve(here, 'fixtures', 'seed-contract-entry.mjs');
  const sources = new Map([
    [entry, code],
    [resolve(dirname(entry), '_seed-utils.mjs'), 'export async function runSeed() {}'],
  ]);
  for (const [file, content] of Object.entries(helpers)) {
    sources.set(resolve(dirname(entry), file), content);
  }
  const program = seedProgram([entry], sources);
  return seedSources(program, dirname(entry)).filter(({ file }) => sources.has(resolve(dirname(entry), file)));
}

function scanFixture(code, helpers = {}) {
  return fixtureSources(code, helpers).flatMap(({ calls }) => calls.map((call) => call.missing));
}

test('seeder option scan sees renamed and namespace calls, named options and spreads', () => {
  const calls = scanFixture(`
    import { runSeed as seed } from './_seed-utils.mjs';
    import * as utils from './_seed-utils.mjs';
    const alias = seed;
    const { runSeed: fromNamespace } = utils;
    const validateFn = () => true;
    const declareRecords = () => 1;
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
    runSeed('d', 'r', 'key', fetchData, { ...options, declareRecords: JSON.parse('null') });
    delete options.declareRecords;
    runSeed('d', 'r', 'key', fetchData, { ...options, declareRecords: JSON.parse('null') });
    function main(overrides = { declareRecords: undefined }) {
      runSeed('d', 'r', 'key', fetchData, { ...options, ...overrides });
      runSeed('d', 'r', 'key', fetchData, { ...options, ...overrides, declareRecords: () => 1 });
    }
  `), [['declareRecords'], ['declareRecords'], ['declareRecords'], ['declareRecords'], []]);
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

test('seeder option scan checks nullability of generic required values', () => {
  const [entry] = fixtureSources(`
    import { runSeed } from './_seed-utils.mjs';
    const original = { validateFn: () => true, declareRecords: () => 1, ttlSeconds: 60,
      sourceVersion: 'v1', schemaVersion: 1, maxStaleMin: 30 };
    /** @template T @param {T} value */
    function unconstrained(value) {
      runSeed('d', 'r', 'first', () => [], { ...original, declareRecords: value });
    }
    /** @template {Function | null} T @param {T} value */
    function nullable(value) {
      original.declareRecords = value;
      runSeed('d', 'r', 'second', () => [], { ...original, declareRecords: value });
    }
    /** @template {Function} T @param {T} value */
    function nonNullable(value) {
      runSeed('d', 'r', 'third', () => [], { ...original, declareRecords: value });
    }
    runSeed('d', 'r', 'fourth', () => [], original);
  `).filter(({ file }) => file === 'seed-contract-entry.mjs');
  assert.deepEqual(entry.calls.map(({ missing }) => missing), [['declareRecords'], ['declareRecords'], [], []]);
  assert.deepEqual(entry.mutations.map(({ field }) => field), ['declareRecords']);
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

test('seeder option scan checks imported helper bodies and rejects deleted required options', () => {
  const sources = fixtureSources(`
    import { seed } from './seed-contract-shared.mjs';
    seed();
  `, {
    'seed-contract-shared.mjs': `
      import { runSeed } from './_seed-utils.mjs';
      export function seed() {
        const options = { validateFn: () => true, declareRecords: () => 1, ttlSeconds: 60,
          sourceVersion: 'v1', schemaVersion: 1, maxStaleMin: 30 };
        const alias = options;
        delete alias['declareRecords'];
        runSeed('d', 'r', 'key', () => [], options);
        runSeed('d', 'r', 'other', () => [], { ...options, ttlSeconds: undefined });
      }
    `,
  });
  const helper = sources.find(({ file }) => file === 'seed-contract-shared.mjs');
  assert.deepEqual(helper.calls.map(({ missing }) => missing), [[], ['ttlSeconds']]);
  assert.deepEqual(helper.mutations.map(({ field, action }) => [field, action]), [['declareRecords', 'delete']]);
});

test('seeder option scan tracks mutations to partially migrated options through aliases', () => {
  const [entry] = fixtureSources(`
    import { runSeed } from './_seed-utils.mjs';
    const unrelated = { declareRecords: () => 1 };
    delete unrelated.declareRecords;
    const options = { declareRecords: () => 1, ttlSeconds: 60,
      sourceVersion: 'v1', schemaVersion: 1, maxStaleMin: 30 };
    const alias = options;
    delete alias.declareRecords;
    alias['ttlSeconds'] = undefined;
    alias.maxStaleMin = JSON.parse('null');
    alias.declareRecords &&= undefined;
    alias.schemaVersion = 2;
    runSeed('d', 'r', 'key', () => [], options);
  `).filter(({ file }) => file === 'seed-contract-entry.mjs');
  assert.deepEqual(entry.calls.map(({ missing }) => missing), [['validateFn']]);
  assert.deepEqual(entry.mutations.map(({ field, action }) => [field, action]), [
    ['declareRecords', 'delete'],
    ['ttlSeconds', 'assign a possibly nullish value to'],
    ['maxStaleMin', 'assign a possibly nullish value to'],
    ['declareRecords', 'assign a possibly nullish value to'],
  ]);
});

test('seeder option scan checks spread values at the time of the copy', () => {
  const [entry] = fixtureSources(`
    import { runSeed } from './_seed-utils.mjs';
    const original = { validateFn: () => true, declareRecords: () => 1, ttlSeconds: 60,
      sourceVersion: 'v1', schemaVersion: 1, maxStaleMin: 30 };
    const options = { ...original };
    original.declareRecords = undefined;
    runSeed('d', 'r', 'first', () => [], options);
    const other = { ...options };
    other.ttlSeconds = undefined;
    const copiedAfterMutation = { ...other };
    runSeed('d', 'r', 'second', () => [], copiedAfterMutation);
  `).filter(({ file }) => file === 'seed-contract-entry.mjs');
  assert.deepEqual(entry.calls.map(({ missing }) => missing), [[], []]);
  assert.deepEqual(entry.mutations.map(({ field }) => field), ['ttlSeconds']);
});

test('seeder option scan follows spreads wrapped in Object.freeze', () => {
  const [entry] = fixtureSources(`
    import { runSeed } from './_seed-utils.mjs';
    const original = { validateFn: () => true, declareRecords: () => 1, ttlSeconds: 60,
      sourceVersion: 'v1', schemaVersion: 1, maxStaleMin: 30 };
    delete original.declareRecords;
    const frozen = Object.freeze({ ...original });
    original.ttlSeconds = undefined;
    runSeed('d', 'r', 'key', () => [], frozen);
  `).filter(({ file }) => file === 'seed-contract-entry.mjs');
  assert.deepEqual(entry.calls.map(({ missing }) => missing), [[]]);
  assert.deepEqual(entry.mutations.map(({ field }) => field), ['declareRecords']);
});

test('seeder option scan checks writes before calls made through concise helpers', () => {
  const [entry] = fixtureSources(`
    import { runSeed } from './_seed-utils.mjs';
    const options = { validateFn: () => true, declareRecords: () => 1, ttlSeconds: 60,
      sourceVersion: 'v1', schemaVersion: 1, maxStaleMin: 30 };
    const seed = () => runSeed('d', 'r', 'key', () => [], options);
    delete options.declareRecords;
    seed();
  `).filter(({ file }) => file === 'seed-contract-entry.mjs');
  assert.deepEqual(entry.calls.map(({ missing }) => missing), [[]]);
  assert.deepEqual(entry.mutations.map(({ field }) => field), ['declareRecords']);
});

for (const [name, code, expected] of [
  ['freeze alias', `
    const freeze = Object.freeze;
    delete original.declareRecords;
    runSeed('d', 'r', 'key', () => [], freeze({ ...original }));
  `, ['declareRecords']],
  ['destructured and bracket-access freeze', `
    const { freeze } = Object;
    delete original.declareRecords;
    delete original.validateFn;
    runSeed('d', 'r', 'key', () => [], Object['freeze'](freeze({ ...original })));
  `, ['declareRecords', 'validateFn']],
  ['spread over a union', `
    const a = { ...original, a: 1 };
    const b = { ...original, b: 1 };
    const source = Math.random() < 0.5 ? a : b;
    delete a.declareRecords;
    runSeed('d', 'r', 'key', () => [], { ...source });
  `, ['declareRecords']],
  ['explicit override after a spread', `
    delete original.declareRecords;
    delete original.validateFn;
    runSeed('d', 'r', 'key', () => [], { ...original, declareRecords: () => 1 });
  `, ['validateFn']],
  ['required repairing spread', `
    delete original.declareRecords;
    const repair = { declareRecords: () => 1 };
    runSeed('d', 'r', 'key', () => [], { ...original, ...repair });
  `, []],
  ['optional repairing spread', `
    delete original.declareRecords;
    const repair = Math.random() < 0.5 ? { declareRecords: () => 1 } : {};
    runSeed('d', 'r', 'key', () => [], { ...original, ...repair });
  `, ['declareRecords']],
  ['inherited method in a later spread', `
    delete original.declareRecords;
    class Repair {
      declareRecords() { return 1; }
    }
    runSeed('d', 'r', 'key', () => [], { ...original, ...new Repair() });
  `, ['declareRecords']],
  ['initialized instance field in a later spread', `
    delete original.declareRecords;
    class Repair {
      declareRecords = () => 1;
    }
    runSeed('d', 'r', 'key', () => [], { ...original, ...new Repair() });
  `, []],
  ['instance field deleted during construction', `
    delete original.declareRecords;
    class Repair {
      declareRecords = () => 1;
      constructor() { delete this.declareRecords; }
    }
    runSeed('d', 'r', 'key', () => [], { ...original, ...new Repair() });
  `, ['declareRecords']],
  ['mutation to a repairing spread', `
    const repair = { declareRecords: () => 1 };
    delete repair.declareRecords;
    runSeed('d', 'r', 'key', () => [], { ...original, ...repair });
  `, ['declareRecords']],
  ['mutation through an annotated alias', `
    /** @type {{ validateFn: Function, declareRecords: Function, ttlSeconds: number,
     * sourceVersion: string, schemaVersion: number, maxStaleMin: number }} */
    const options = original;
    delete options.declareRecords;
    runSeed('d', 'r', 'key', () => [], options);
  `, ['declareRecords']],
  ['read through an annotated alias', `
    /** @type {{ validateFn: Function, declareRecords: Function, ttlSeconds: number,
     * sourceVersion: string, schemaVersion: number, maxStaleMin: number }} */
    const options = original;
    delete original.declareRecords;
    runSeed('d', 'r', 'key', () => [], options);
  `, ['declareRecords']],
  ['read through a let alias with no reassignment', `
    /** @type {Pick<typeof original, keyof typeof original>} */
    let options = original;
    delete original.declareRecords;
    runSeed('d', 'r', 'key', () => [], options);
  `, ['declareRecords']],
  ['read through a reassigned let alias', `
    /** @type {Pick<typeof original, keyof typeof original>} */
    let options = original;
    options = { ...original };
    delete original.declareRecords;
    runSeed('d', 'r', 'key', () => [], options);
  `, []],
  ['copy through a declared factory return type', `
    /** @returns {Pick<typeof original, keyof typeof original>} */
    function copy() { return { ...original }; }
    delete original.declareRecords;
    runSeed('d', 'r', 'key', () => [], copy());
  `, ['declareRecords']],
  ['copy through an inferred factory return type', `
    function copy() { return { ...original }; }
    delete original.declareRecords;
    runSeed('d', 'r', 'key', () => [], copy());
  `, ['declareRecords']],
  ['factory copy before the original is changed', `
    /** @returns {Pick<typeof original, keyof typeof original>} */
    function copy() { return { ...original }; }
    const options = copy();
    delete original.declareRecords;
    runSeed('d', 'r', 'key', () => [], options);
  `, []],
  ['factory passed as a callback after a direct call', `
    /** @returns {Pick<typeof original, keyof typeof original>} */
    function copy() { return { ...original }; }
    copy();
    delete original.declareRecords;
    const options = [0].map(copy)[0];
    runSeed('d', 'r', 'key', () => [], options);
  `, ['declareRecords']],
  ['read through a typed helper parameter', `
    /** @param {Pick<typeof original, keyof typeof original>} options */
    function seed(options) { runSeed('d', 'r', 'key', () => [], options); }
    delete original.declareRecords;
    seed(original);
  `, ['declareRecords']],
  ['read through a helper parameter with tuple spread arguments', `
    /** @param {Pick<typeof original, keyof typeof original>} options */
    function seed(options) { runSeed('d', 'r', 'key', () => [], options); }
    delete original.declareRecords;
    seed(...[original]);
  `, ['declareRecords']],
  ['unrelated helpers with the same parameter type', `
    /** @typedef {{ declareRecords: Function }} Options */
    /** @param {Options} options */
    function discard(options) {}
    /** @param {Options} options */
    function seed(options) { runSeed('d', 'r', 'key', () => [], { ...original, ...options }); }
    const unrelated = { declareRecords: () => 1 };
    delete unrelated.declareRecords;
    discard(unrelated);
    seed({ declareRecords: () => 1 });
  `, []],
  ['spread read through an annotated alias', `
    /** @type {{ validateFn: Function, declareRecords: Function, ttlSeconds: number,
     * sourceVersion: string, schemaVersion: number, maxStaleMin: number }} */
    const options = original;
    delete original.declareRecords;
    runSeed('d', 'r', 'key', () => [], { ...options });
  `, ['declareRecords']],
  ['object captured across helper invocations', `
    function seed() {
      const options = { ...original };
      delete original.declareRecords;
      runSeed('d', 'r', 'key', () => [], options);
    }
    seed();
    seed();
  `, ['declareRecords']],
  ['fresh object inside a helper', `
    function seed() {
      const fresh = { ...original };
      const options = { ...fresh };
      delete fresh.declareRecords;
      runSeed('d', 'r', 'key', () => [], options);
    }
    seed();
    seed();
  `, []],
  ['repeated unbraced loop', `
    for (let index = 0; index < 2; (delete original.declareRecords, index++))
      runSeed('d', 'r', 'key', () => [], original);
  `, ['declareRecords']],
  ['writes during operand evaluation', `
    const options = { ...(delete original.declareRecords, original) };
    runSeed('d', 'r', 'key', () => [], (delete options.validateFn, options));
    delete options.ttlSeconds;
  `, ['declareRecords', 'validateFn']],
  ['type assertions and untyped aliases', `
    delete (/** @type {any} */ (original)).declareRecords;
    /** @type {any} */
    const alias = original;
    alias.validateFn = undefined;
    runSeed('d', 'r', 'key', () => [], original);
  `, ['declareRecords', 'validateFn']],
]) {
  test(`seeder option mutation scan handles ${name}`, () => {
    const entry = fixtureSources(`
      import { runSeed } from './_seed-utils.mjs';
      const original = { validateFn: () => true, declareRecords: () => 1, ttlSeconds: 60,
        sourceVersion: 'v1', schemaVersion: 1, maxStaleMin: 30 };
      ${code}
    `).find(({ file }) => file === 'seed-contract-entry.mjs');
    assert.deepEqual(entry.mutations.map(({ field }) => field), expected);
  });
}

test('seeder option scan accepts TypeScript paths with Windows separators and stable fixture keys', () => {
  const root = String.raw`C:\repo\scripts`;
  assert.equal(scriptPath(root, 'C:/repo/scripts/lib/seed-helper.mjs', path.win32), 'lib/seed-helper.mjs');
  assert.equal(scriptPath(root, 'C:/repo/scripts-other/seed.mjs', path.win32), undefined);
  assert.equal(scriptPath(root, 'D:/repo/scripts/seed.mjs', path.win32), undefined);
});

test('seeders cannot add calls missing required runSeed options', async (t) => {
  const baseline = JSON.parse(await readFile(resolve(here, 'fixtures', 'legacy-seeder-options.json'), 'utf8'));
  const files = (await readdir(scriptsDir)).sort().filter((file) => /^seed-.*\.mjs$/.test(file));
  const program = seedProgram(files.map((file) => resolve(scriptsDir, file)));
  const exemptions = {};
  const failures = [];
  let callCount = 0;
  for (const { file, calls, mutations } of seedSources(program, scriptsDir)) {
    callCount += calls.length;
    for (const { line, field, action } of mutations) {
      failures.push(`scripts/${file}:${line}: do not ${action} required runSeed option ${field}`);
    }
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

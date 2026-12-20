import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { getDataTypeFromTypedArray } from '@luma.gl/core';
import { normalize } from '@sentry/core';

import { describeTypedArrayGlobals, isTypedArrayNameMessage } from '../src/utils/typed-array-globals.ts';

const NativeUint32Array = globalThis.Uint32Array;
const scope = globalThis as unknown as Record<string, unknown>;

/** A same-named subclass, as an injected script could install. */
function lookalikeUint32Array(): typeof Uint32Array {
  const Lookalike = class extends NativeUint32Array {};
  Object.defineProperty(Lookalike, 'name', { value: 'Uint32Array' });
  return Lookalike as typeof Uint32Array;
}

function fakeDocument(srcs: Array<string | null>): Pick<Document, 'scripts'> {
  const scripts = srcs.map((src) => ({ getAttribute: (name: string) => (name === 'src' ? src : null) }));
  return { scripts: scripts as unknown as HTMLCollectionOf<HTMLScriptElement> };
}

describe('typed-array global replacement (Sentry WORLDMONITOR-1KQ)', () => {
  afterEach(() => {
    globalThis.Uint32Array = NativeUint32Array;
  });

  it('reproduces the reported error: luma rejects an array built from a same-named replacement', () => {
    assert.equal(getDataTypeFromTypedArray(new NativeUint32Array(3)), 'uint32');
    globalThis.Uint32Array = lookalikeUint32Array();
    assert.throws(() => getDataTypeFromTypedArray(new globalThis.Uint32Array(3)), (error: Error) => {
      assert.equal(error.message, 'Uint32Array');
      assert.equal(isTypedArrayNameMessage(error.message), true);
      return true;
    });
  });

  it('reports nothing replaced in an untouched runtime', () => {
    assert.deepEqual(describeTypedArrayGlobals(scope, undefined, 'https://www.worldmonitor.app').replaced, []);
  });

  it('describes a replacement: not native, its parent, and its source', () => {
    globalThis.Uint32Array = lookalikeUint32Array();
    const report = describeTypedArrayGlobals(scope, undefined, 'https://www.worldmonitor.app');
    assert.deepEqual(report.replaced, ['Uint32Array']);
    assert.equal(report['Uint32Array.native'], false);
    assert.equal(report['Uint32Array.parent'], 'Uint32Array');
    assert.equal(report['Uint32Array.accessor'], false);
    assert.match(String(report['Uint32Array.source']), /^class extends NativeUint32Array/);
  });

  it('flags a global turned into an accessor even when it returns the native constructor', () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'Uint32Array')!;
    Object.defineProperty(globalThis, 'Uint32Array', { configurable: true, get: () => NativeUint32Array });
    try {
      const report = describeTypedArrayGlobals(scope, undefined, 'https://www.worldmonitor.app');
      assert.deepEqual(report.replaced, ['Uint32Array']);
      assert.equal(report['Uint32Array.native'], true);
      assert.equal(report['Uint32Array.parent'], 'TypedArray');
      assert.equal(report['Uint32Array.accessor'], true);
      assert.equal('Uint32Array.source' in report, false);
    } finally {
      Object.defineProperty(globalThis, 'Uint32Array', original);
    }
  });

  it('never throws when a replaced global has a throwing getter', () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'Uint32Array')!;
    Object.defineProperty(globalThis, 'Uint32Array', { configurable: true, get: () => { throw new Error('blocked'); } });
    try {
      const report = describeTypedArrayGlobals(scope, undefined, 'https://www.worldmonitor.app');
      assert.deepEqual(report.replaced, ['Uint32Array']);
      assert.equal(report['Uint32Array.error'], 'blocked');
      assert.equal(report['Uint32Array.accessor'], true);
    } finally {
      Object.defineProperty(globalThis, 'Uint32Array', original);
    }
  });

  it('marks a getter returning a non-function as an accessor', () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'Uint32Array')!;
    Object.defineProperty(globalThis, 'Uint32Array', { configurable: true, get: () => null });
    try {
      const report = describeTypedArrayGlobals(scope, undefined, 'https://www.worldmonitor.app');
      assert.equal(report['Uint32Array.parent'], 'object');
      assert.equal(report['Uint32Array.accessor'], true);
    } finally {
      Object.defineProperty(globalThis, 'Uint32Array', original);
    }
  });

  it('catches a native-looking proxy whose arrays come from another constructor', () => {
    const Lookalike = lookalikeUint32Array();
    globalThis.Uint32Array = new Proxy(NativeUint32Array, {
      construct: (_target, args) => new Lookalike(...(args as [number])),
    });
    assert.throws(() => getDataTypeFromTypedArray(new globalThis.Uint32Array(3)), /^Error: Uint32Array$/);
    const report = describeTypedArrayGlobals(scope, undefined, 'https://www.worldmonitor.app');
    assert.deepEqual(report.replaced, ['Uint32Array']);
    assert.equal(report['Uint32Array.instanceMatches'], false);
    assert.match(String(report['Uint32Array.instanceSource']), /^class extends NativeUint32Array/);
  });

  it('keeps the constructor details when building a test array fails', () => {
    const Lookalike = lookalikeUint32Array();
    globalThis.Uint32Array = new Proxy(Lookalike, {
      construct: () => { throw new RangeError('no zero-length arrays'); },
    });
    const report = describeTypedArrayGlobals(scope, undefined, 'https://www.worldmonitor.app');
    assert.deepEqual(report.replaced, ['Uint32Array']);
    assert.equal(report['Uint32Array.parent'], 'Uint32Array');
    assert.equal(report['Uint32Array.instanceError'], 'no zero-length arrays');
    assert.equal('Uint32Array.error' in report, false);
  });

  it('records an unprintable thrown value and still inspects the other globals', () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'Uint32Array')!;
    const hostile = Object.defineProperty(new Error(), 'message', { get: () => { throw new Error('nested'); } });
    Object.defineProperty(globalThis, 'Uint32Array', { configurable: true, get: () => { throw Object.create(null); } });
    const originalFloat = Object.getOwnPropertyDescriptor(globalThis, 'Float32Array')!;
    Object.defineProperty(globalThis, 'Float32Array', { configurable: true, get: () => { throw hostile; } });
    try {
      const report = describeTypedArrayGlobals(scope, undefined, 'https://www.worldmonitor.app');
      assert.deepEqual(report.replaced, ['Uint32Array', 'Float32Array']);
      assert.equal(report['Uint32Array.error'], 'unprintable thrown value');
      assert.equal(report['Float32Array.error'], 'unprintable thrown value');
    } finally {
      Object.defineProperty(globalThis, 'Uint32Array', original);
      Object.defineProperty(globalThis, 'Float32Array', originalFloat);
    }
  });

  it('survives Sentry normalization of contexts at the default depth', () => {
    globalThis.Uint32Array = lookalikeUint32Array();
    const report = describeTypedArrayGlobals(scope, fakeDocument(['chrome-extension://abc/x.js']), 'https://www.worldmonitor.app');
    const normalized = normalize({ typed_array_globals: report }, 3) as { typed_array_globals: typeof report };
    assert.deepEqual(normalized.typed_array_globals, JSON.parse(JSON.stringify(report)));
  });

  it('lists the origins of scripts that are not ours, once each, without paths', () => {
    const doc = fakeDocument([
      '/assets/main-abc.js',
      'https://www.worldmonitor.app/assets/x.js',
      null,
      'chrome-extension://abcdefghijklmnop/content.js?token=1',
      'chrome-extension://abcdefghijklmnop/other.js',
      'https://cdn.example.kr/sec/plugin.js',
    ]);
    assert.deepEqual(
      describeTypedArrayGlobals(scope, doc, 'https://www.worldmonitor.app').foreignScriptOrigins,
      ['chrome-extension://abcdefghijklmnop', 'https://cdn.example.kr'],
    );
  });

  it('matches only bare typed-array names', () => {
    assert.equal(isTypedArrayNameMessage('Float32Array'), true);
    assert.equal(isTypedArrayNameMessage('Uint32Array is not defined'), false);
    assert.equal(isTypedArrayNameMessage('Array'), false);
  });
});

describe('DeckGLMap loop-stop report', () => {
  const src = readFileSync(resolve(import.meta.dirname, '..', 'src/components/DeckGLMap.ts'), 'utf8');
  const body = src.slice(src.indexOf('function reportDeckLoopStop('), src.indexOf('function extractClickPoint('));

  it('attaches the typed-array description when the error is a bare typed-array name', () => {
    assert.match(body, /isTypedArrayNameMessage\(error\.message\)/);
    assert.match(body, /typed_array_globals: describeTypedArrayGlobals\(\)/);
  });

  it('keeps a failed description from interrupting the restart or the SVG fallback', () => {
    assert.match(body, /try \{[^}]*describeTypedArrayGlobals\(\)[\s\S]*?\} catch/);
  });
});

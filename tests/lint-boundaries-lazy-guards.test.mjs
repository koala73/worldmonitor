import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  checkBarrelBlockedDynamicImports,
  checkLazyWrapperBypass,
  checkUnawaitedAsyncLayerLoaders,
} from '../scripts/lib/lazy-boundary-checks.mjs';

const tempDirs = [];

function makeFixture(files) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-lazy-guard-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('lazy boundary lint guards', () => {
  describe('checkBarrelBlockedDynamicImports', () => {
    it('flags a service re-exported from src/services/index.ts when dynamically imported in src/', () => {
      const root = makeFixture({
        'src/services/index.ts': "export * from './foo';\nexport * from './bar';\n",
        'src/app/loader.ts': "async function run() { const m = await import('@/services/foo'); return m; }\n",
      });
      const violations = checkBarrelBlockedDynamicImports(root);
      assert.equal(violations.length, 1);
      assert.equal(violations[0].file, 'src/services/index.ts');
      assert.equal(violations[0].line, 1);
      assert.match(violations[0].to, /@\/services\/foo/);
    });

    it('flags multiline grouped and namespace re-exports while allowing type-only barrel re-exports', () => {
      const root = makeFixture({
        'src/services/index.ts': [
          'export {',
          '  loadFoo,',
          "} from './foo';",
          "export * as barNs from './bar';",
          "export type { Baz } from './baz';",
          "export { type Qux } from './qux';",
        ].join('\n'),
        'src/app/loader.ts': [
          "const pending = { foo: import('@/services/foo'), bar: import('@/services/bar') };",
          "const ok = { baz: import('@/services/baz'), qux: import('@/services/qux') };",
          'export { pending, ok };',
        ].join('\n'),
      });
      const violations = checkBarrelBlockedDynamicImports(root);
      assert.equal(violations.length, 2);
      assert.deepEqual(
        violations.map((v) => v.line).sort((a, b) => a - b),
        [1, 4],
      );
    });

    it('ignores TypeScript type-only import() expressions', () => {
      const root = makeFixture({
        'src/services/index.ts': "export * from './foo';\n",
        'src/app/context.ts': "export type Foo = import('@/services/foo').Foo;\ntype M = typeof import('@/services/foo');\n",
      });
      assert.deepEqual(checkBarrelBlockedDynamicImports(root), []);
    });

    it('detects relative dynamic imports against the services barrel', () => {
      const root = makeFixture({
        'src/services/index.ts': "export * from './foo';\n",
        'src/services/consumer.ts': "export const run = () => import('./foo');\n",
      });
      const violations = checkBarrelBlockedDynamicImports(root);
      assert.equal(violations.length, 1);
      assert.match(violations[0].to, /src\/services\/consumer\.ts:1/);
    });

    it('passes when dynamically imported services are not in src/services/index.ts', () => {
      const root = makeFixture({
        'src/services/index.ts': "export * from './bar';\n",
        'src/app/loader.ts': "async function run() { return import('@/services/foo'); }\n",
      });
      assert.deepEqual(checkBarrelBlockedDynamicImports(root), []);
    });
  });

  describe('checkLazyWrapperBypass', () => {
    it('flags direct static, dynamic, object-property, and value re-export bypasses of a *-lazy.ts wrapper', () => {
      const root = makeFixture({
        'src/services/flights-lazy.ts': "export const getFlights = () => import('@/services/flights');\n",
        'src/services/flights.ts': 'export function fetchFlights() {}\n',
        'src/services/orbital/ctx.ts': "const pending = { flights: import('@/services/flights') };\n",
        'src/services/bridge.ts': "export { fetchFlights } from './flights';\n",
        'src/app/bad-static.ts': "import { fetchFlights } from '@/services/flights';\n",
      });
      const violations = checkLazyWrapperBypass(root);
      assert.equal(violations.length, 3);
      assert.deepEqual(
        violations.map((v) => v.file).sort(),
        ['src/app/bad-static.ts', 'src/services/bridge.ts', 'src/services/orbital/ctx.ts'],
      );
    });

    it('flags multiline value and mixed imports while allowing type-only imports and re-exports', () => {
      const root = makeFixture({
        'src/services/flights-lazy.ts': "export const getFlights = () => import('@/services/flights');\n",
        'src/services/flights.ts': 'export type Flight = { id: string };\nexport function fetchFlights() {}\n',
        'src/app/bad-multiline.ts': [
          'import {',
          '  fetchFlights,',
          "} from '@/services/flights';",
        ].join('\n'),
        'src/app/bad-mixed.ts': [
          'import {',
          '  type Flight,',
          '  fetchFlights,',
          "} from '@/services/flights';",
        ].join('\n'),
        'src/app/good-multiline-type.ts': [
          'import type {',
          '  Flight,',
          "} from '@/services/flights';",
        ].join('\n'),
        'src/app/good-inline-type-only.ts': [
          'import {',
          '  type Flight,',
          "} from '@/services/flights';",
        ].join('\n'),
        'src/services/good-type-reexport.ts': [
          "export type { Flight } from './flights';",
          "export { type Flight as F } from './flights';",
        ].join('\n'),
      });
      const violations = checkLazyWrapperBypass(root);
      assert.equal(violations.length, 2);
      assert.deepEqual(
        violations.map((v) => v.file).sort(),
        ['src/app/bad-mixed.ts', 'src/app/bad-multiline.ts'],
      );
    });

    it('detects wrapper bypasses through parent-relative paths', () => {
      const root = makeFixture({
        'src/services/flights-lazy.ts': "export const getFlights = () => import('@/services/flights');\n",
        'src/services/flights.ts': 'export function fetchFlights() {}\n',
        'src/services/orbital/ctx.ts': "export const run = () => import('../flights');\n",
      });
      const violations = checkLazyWrapperBypass(root);
      assert.equal(violations.length, 1);
      assert.equal(violations[0].file, 'src/services/orbital/ctx.ts');
    });

    it('allows import type and calls routed through *-lazy.ts', () => {
      const root = makeFixture({
        'src/services/flights-lazy.ts': "export const getFlights = () => import('@/services/flights');\n",
        'src/services/flights.ts': 'export type Flight = { id: string };\n',
        'src/app/good.ts': "import type { Flight } from '@/services/flights';\nimport { getFlights } from '@/services/flights-lazy';\n",
      });
      assert.deepEqual(checkLazyWrapperBypass(root), []);
    });
  });

  describe('checkUnawaitedAsyncLayerLoaders', () => {
    it('flags an unawaited async load* call inside loadDataForLayer, including same-line detached calls', () => {
      const root = makeFixture({
        'src/app/data-loader.ts': [
          'export class DataLoaderManager {',
          '  async loadDataForLayer(layer: string): Promise<void> {',
          '    switch (layer) {',
          "      case 'kindness':",
          '        this.loadKindnessData();',
          '        break;',
          "      case 'good':",
          '        await this.loadGoodData();',
          '        break;',
          "      case 'same-line-detached':",
          '        await this.loadGoodData(); this.loadGoodData();',
          '        break;',
          "      case 'parallel':",
          '        await Promise.all([this.loadGoodData(), this.loadKindnessData()]);',
          '        break;',
          '    }',
          '  }',
          '  private async loadKindnessData(): Promise<void> {}',
          '  private async loadGoodData(): Promise<void> {}',
          '}',
        ].join('\n'),
      });
      const violations = checkUnawaitedAsyncLayerLoaders(root);
      assert.equal(violations.length, 2);
      assert.deepEqual(
        violations.map((v) => v.line),
        [5, 11],
      );
    });

    it('allows multiline await Promise.all with URL strings while flagging subsequent unawaited calls', () => {
      const root = makeFixture({
        'src/app/data-loader.ts': [
          'export class DataLoaderManager {',
          '  async loadDataForLayer(layer: string): Promise<void> {',
          '    switch (layer) {',
          "      case 'parallel':",
          '        await Promise.all([',
          "          fetch('https://example.com'),",
          '          this.loadGoodData(),',
          '          this.loadKindnessData(),',
          '        ]);',
          '        this.loadKindnessData();',
          '        break;',
          '    }',
          '  }',
          '  private async loadKindnessData(): Promise<void> {}',
          '  private async loadGoodData(): Promise<void> {}',
          '}',
        ].join('\n'),
      });
      const violations = checkUnawaitedAsyncLayerLoaders(root);
      assert.equal(violations.length, 1);
      assert.equal(violations[0].line, 10);
      assert.match(violations[0].to, /this\.loadKindnessData\(\)/);
    });

    it('rejects callback returns, nested Promise.all arrays, comma-dropped promises, and non-comment boundary-ignore strings while scoping to DataLoaderManager', () => {
      const root = makeFixture({
        'src/app/data-loader.ts': [
          'class OtherClass {',
          '  async loadSyncStuff(): Promise<void> {}',
          '}',
          'export class DataLoaderManager {',
          '  async loadDataForLayer(layer: string): Promise<void> {',
          "    const label = 'boundary-ignore';",
          '    this.loadGoodData();',
          '    [1].forEach(() => { return this.loadGoodData(); });',
          '    await Promise.all([[this.loadGoodData()]]);',
          '    await (this.loadGoodData(), this.loadKindnessData());',
          '    if (layer === label) this.loadSyncStuff();',
          '  }',
          '  private loadSyncStuff(): void {}',
          '  private async loadKindnessData(): Promise<void> {}',
          '  private async loadGoodData(): Promise<void> {}',
          '}',
        ].join('\n'),
      });
      const violations = checkUnawaitedAsyncLayerLoaders(root);
      assert.deepEqual(
        violations.map((v) => v.line),
        [7, 8, 9, 10],
      );
    });

    it('allows synchronous load* calls without await', () => {
      const root = makeFixture({
        'src/app/data-loader.ts': [
          'export class DataLoaderManager {',
          '  async loadDataForLayer(layer: string): Promise<void> {',
          "    if (layer === 'sync') this.loadSyncStuff();",
          '  }',
          '  private loadSyncStuff(): void {}',
          '}',
        ].join('\n'),
      });
      assert.deepEqual(checkUnawaitedAsyncLayerLoaders(root), []);
    });
  });
});

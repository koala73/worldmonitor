import assert from 'node:assert/strict';
import { afterEach, before, it } from 'node:test';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, type Plugin } from 'esbuild';

interface ClerkHarness {
  scriptsInjected: string[];
  loadCalls: number;
  instance: unknown;
}

declare global {
  // eslint-disable-next-line no-var
  var __proClerkSiteDataHarness: ClerkHarness;
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
// pk_test_<base64("clerk.example.test$")>
const TEST_PUBLISHABLE_KEY = `pk_test_${Buffer.from('clerk.example.test$').toString('base64')}`;
let moduleUrl: string;

before(async () => {
  const stubSources: Record<string, string> = {
    './clerk-dom-safety': 'export function protectClerkDomFromTranslators() { return () => {}; }',
  };
  const plugin: Plugin = {
    name: 'pro-clerk-site-data-stubs',
    setup(buildApi) {
      buildApi.onResolve({ filter: /.*/ }, (args) =>
        Object.hasOwn(stubSources, args.path) ? { path: args.path, namespace: 'stub' } : null,
      );
      buildApi.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({ contents: stubSources[args.path], loader: 'js' }));
    },
  };
  const result = await build({
    absWorkingDir: repoRoot,
    entryPoints: ['pro-test/src/services/clerk.ts'],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
    define: {
      'import.meta.env.VITE_CLERK_PUBLISHABLE_KEY': JSON.stringify(TEST_PUBLISHABLE_KEY),
      __CLERK_JS_VERSION__: '"6.13.0"',
    },
    plugins: [plugin],
  });
  moduleUrl = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
});

afterEach(() => {
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
  else Reflect.deleteProperty(globalThis, 'window');
  if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
  else Reflect.deleteProperty(globalThis, 'document');
});

async function loadClerkService(localStorage: () => unknown): Promise<{ ensureClerk(): Promise<unknown> }> {
  const instance = {
    async load() {
      globalThis.__proClerkSiteDataHarness.loadCalls += 1;
    },
  };
  globalThis.__proClerkSiteDataHarness = { scriptsInjected: [], loadCalls: 0, instance };
  const windowObj: Record<string, unknown> = {};
  Object.defineProperty(windowObj, 'localStorage', { configurable: true, get: localStorage });
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: windowObj });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: {
      createElement() {
        const listeners: Record<string, Array<() => void>> = {};
        return {
          src: '',
          async: false,
          attrs: {} as Record<string, string>,
          setAttribute(k: string, v: string) { this.attrs[k] = v; },
          addEventListener(type: string, cb: () => void) { (listeners[type] ??= []).push(cb); },
          remove() {},
          _emit(type: string) { for (const cb of listeners[type] ?? []) cb(); },
        };
      },
      head: {
        appendChild(script: { src: string; _emit(type: string): void }) {
          globalThis.__proClerkSiteDataHarness.scriptsInjected.push(script.src);
          if (script.src.includes('clerk.browser.js')) windowObj.Clerk = instance;
          if (script.src.includes('ui.browser.js')) windowObj.__internal_ClerkUICtor = function FakeUi() {};
          queueMicrotask(() => script._emit('load'));
        },
      },
    },
  });
  return import(`${moduleUrl}#${Math.random()}`);
}

it('rejects with SiteDataBlockedError and never loads Clerk when the browser blocks site data', async () => {
  const securityError = Object.assign(new Error("Failed to read the 'localStorage' property from 'Window': Access is denied for this document."), { name: 'SecurityError' });
  const { ensureClerk } = await loadClerkService(() => { throw securityError; });

  await assert.rejects(ensureClerk(), (err: Error) => {
    assert.equal(err.name, 'SiteDataBlockedError');
    assert.equal(err.cause, securityError);
    return true;
  });
  assert.deepEqual(globalThis.__proClerkSiteDataHarness.scriptsInjected, [], 'Clerk must not be downloaded when it cannot work');
  assert.equal(globalThis.__proClerkSiteDataHarness.loadCalls, 0);
});

it('loads Clerk UMD bundles when localStorage is readable', async () => {
  const { ensureClerk } = await loadClerkService(() => ({}));

  const loaded = await ensureClerk();
  assert.equal(globalThis.__proClerkSiteDataHarness.loadCalls, 1);
  assert.equal(globalThis.__proClerkSiteDataHarness.scriptsInjected.length, 2);
  assert.ok(globalThis.__proClerkSiteDataHarness.scriptsInjected.some((s) => s.includes('/npm/@clerk/clerk-js@6.13.0/dist/clerk.browser.js')));
  assert.ok(globalThis.__proClerkSiteDataHarness.scriptsInjected.some((s) => s.includes('/npm/@clerk/ui@1.42.4/dist/ui.browser.js')));
  assert.equal(loaded, globalThis.__proClerkSiteDataHarness.instance);
});

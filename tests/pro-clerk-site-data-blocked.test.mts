import assert from 'node:assert/strict';
import { afterEach, before, it } from 'node:test';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, type Plugin } from 'esbuild';

interface ClerkHarness {
  scriptsInjected: string[];
  loadCalls: number;
  loadOptions: Array<Record<string, unknown>>;
  windowListeners: Array<{ type: string; listener: (event: unknown) => void; capture: unknown }>;
  instance: unknown;
}

interface HarnessOptions {
  /** Script URLs containing one of these substrings fire `error` on their first injection only. */
  failOnce?: string[];
  /** Delay before firing `load` on injected scripts (defaults to microtask). */
  delayMs?: number;
  /** Globals already present before ensureClerk(), as when another surface loaded them. */
  preset?: { clerk?: boolean; ui?: boolean };
  moduleUrl?: string;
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
let badKeyModuleUrl: string;

async function buildClerkModule(publishableKey: string): Promise<string> {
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
      'import.meta.env.VITE_CLERK_PUBLISHABLE_KEY': JSON.stringify(publishableKey),
      __CLERK_JS_VERSION__: '"6.13.0"',
    },
    plugins: [plugin],
  });
  return `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
}

before(async () => {
  moduleUrl = await buildClerkModule(TEST_PUBLISHABLE_KEY);
  // Not base64 after the prefix, so the Frontend API host cannot be derived.
  badKeyModuleUrl = await buildClerkModule('pk_test_!!not-base64!!');
});

afterEach(() => {
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
  else Reflect.deleteProperty(globalThis, 'window');
  if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
  else Reflect.deleteProperty(globalThis, 'document');
});

async function loadClerkService(
  localStorage: () => unknown,
  options: HarnessOptions = {},
): Promise<{ ensureClerk(opts?: { freshTimeout?: boolean; timeoutMs?: number }): Promise<unknown> }> {
  const instance = {
    async load(opts: Record<string, unknown>) {
      globalThis.__proClerkSiteDataHarness.loadCalls += 1;
      globalThis.__proClerkSiteDataHarness.loadOptions.push(opts);
    },
  };
  globalThis.__proClerkSiteDataHarness = { scriptsInjected: [], loadCalls: 0, loadOptions: [], windowListeners: [], instance };
  const pendingFailures = new Set(options.failOnce ?? []);
  const windowObj: Record<string, unknown> = {
    addEventListener(type: string, listener: (event: unknown) => void, capture: unknown) {
      globalThis.__proClerkSiteDataHarness.windowListeners.push({ type, listener, capture });
    },
    removeEventListener() {},
  };
  if (options.preset?.clerk) windowObj.Clerk = instance;
  if (options.preset?.ui) windowObj.__internal_ClerkUICtor = function FakeUi() {};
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
          const failure = [...pendingFailures].find((needle) => script.src.includes(needle));
          if (failure) {
            pendingFailures.delete(failure);
            queueMicrotask(() => script._emit('error'));
            return;
          }
          const emitLoad = () => {
            if (script.src.includes('clerk.browser.js')) windowObj.Clerk = instance;
            if (script.src.includes('ui.browser.js')) windowObj.__internal_ClerkUICtor = function FakeUi() {};
            script._emit('load');
          };
          if (typeof options.delayMs === 'number') setTimeout(emitLoad, options.delayMs);
          else queueMicrotask(emitLoad);
        },
      },
    },
  });
  return import(`${options.moduleUrl ?? moduleUrl}#${Math.random()}`);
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

it('passes the v6 UI constructor and the /pro sign-out destination to clerk.load()', async () => {
  const { ensureClerk } = await loadClerkService(() => ({}));

  await ensureClerk();
  const [opts] = globalThis.__proClerkSiteDataHarness.loadOptions;
  assert.equal(typeof opts.clerkUICtor, 'function', 'v6 needs the @clerk/ui constructor to render any modal');
  // v6 removed UserButton.afterSignOutUrl; the destination now lives on load().
  assert.equal(opts.afterSignOutUrl, 'https://www.worldmonitor.app/pro');
});

it('rejects with the script URL when a Clerk UMD script is blocked, then retries cleanly', async () => {
  const { ensureClerk } = await loadClerkService(() => ({}), { failOnce: ['ui.browser.js'] });

  await assert.rejects(ensureClerk(), /^Error: \[clerk\] failed to load https:\/\/clerk\.example\.test\/npm\/@clerk\/ui@1\.42\.4\/dist\/ui\.browser\.js$/);
  assert.equal(globalThis.__proClerkSiteDataHarness.loadCalls, 0, 'load() must not run without the UI constructor');

  // A failed load must not wedge the loader: the next attempt re-injects only
  // the script that failed (clerk.browser.js already defined window.Clerk).
  const loaded = await ensureClerk();
  assert.equal(loaded, globalThis.__proClerkSiteDataHarness.instance);
  assert.equal(globalThis.__proClerkSiteDataHarness.loadCalls, 1);
  const injected = globalThis.__proClerkSiteDataHarness.scriptsInjected;
  assert.equal(injected.filter((s) => s.includes('ui.browser.js')).length, 2);
  assert.equal(injected.filter((s) => s.includes('clerk.browser.js')).length, 1);
});

it('injects only the missing UMD script when the other global is already present', async () => {
  for (const [preset, expected] of [
    [{ clerk: true }, 'https://clerk.example.test/npm/@clerk/ui@1.42.4/dist/ui.browser.js'],
    [{ ui: true }, 'https://clerk.example.test/npm/@clerk/clerk-js@6.13.0/dist/clerk.browser.js'],
  ] as const) {
    const { ensureClerk } = await loadClerkService(() => ({}), { preset });

    await ensureClerk();
    assert.deepEqual(globalThis.__proClerkSiteDataHarness.scriptsInjected, [expected], JSON.stringify(preset));
  }
});

it('injects nothing when both UMD globals are already present', async () => {
  const { ensureClerk } = await loadClerkService(() => ({}), { preset: { clerk: true, ui: true } });

  await ensureClerk();
  assert.deepEqual(globalThis.__proClerkSiteDataHarness.scriptsInjected, []);
  assert.equal(globalThis.__proClerkSiteDataHarness.loadCalls, 1);
});

it('fails before injecting any script when the Frontend API host cannot be derived', async () => {
  const { ensureClerk } = await loadClerkService(() => ({}), { moduleUrl: badKeyModuleUrl });

  await assert.rejects(ensureClerk(), /cannot derive Frontend API host from publishable key/);
  assert.deepEqual(globalThis.__proClerkSiteDataHarness.scriptsInjected, []);
});

it('installs a capture-phase guard that cancels only Clerk virtual-router links', async () => {
  const originalElement = Object.getOwnPropertyDescriptor(globalThis, 'Element');
  const originalAnchor = Object.getOwnPropertyDescriptor(globalThis, 'HTMLAnchorElement');
  class FakeElement {
    closest(this: FakeElement, _selector: string): FakeElement | null { return this; }
  }
  class FakeAnchor extends FakeElement {
    constructor(public pathname: string) { super(); }
  }
  Object.defineProperty(globalThis, 'Element', { configurable: true, writable: true, value: FakeElement });
  Object.defineProperty(globalThis, 'HTMLAnchorElement', { configurable: true, writable: true, value: FakeAnchor });
  try {
    const { ensureClerk } = await loadClerkService(() => ({}));
    await ensureClerk();

    const guards = globalThis.__proClerkSiteDataHarness.windowListeners.filter((l) => l.type === 'click');
    assert.equal(guards.length, 1);
    assert.equal(guards[0].capture, true, 'must run before Clerk and the browser follow the link');

    const click = (target: unknown) => {
      let prevented = false;
      guards[0].listener({ target, preventDefault() { prevented = true; } });
      return prevented;
    };
    assert.equal(click(new FakeAnchor('/CLERK-ROUTER/VIRTUAL/sign-in/factor-one')), true);
    assert.equal(click(new FakeAnchor('/pro')), false);
    assert.equal(click(new FakeElement()), false, 'a non-anchor match is left alone');
    assert.equal(click(null), false);
  } finally {
    if (originalElement) Object.defineProperty(globalThis, 'Element', originalElement);
    else Reflect.deleteProperty(globalThis, 'Element');
    if (originalAnchor) Object.defineProperty(globalThis, 'HTMLAnchorElement', originalAnchor);
    else Reflect.deleteProperty(globalThis, 'HTMLAnchorElement');
  }
});

it('reuses in-flight preload tags and finishes an interactive ensureClerk() that joins just before preload timeout', async () => {
  const { ensureClerk } = await loadClerkService(() => ({}), { delayMs: 65 });

  // Background preload with a short timeout (25ms); scripts arrive at ~65ms.
  const preload = ensureClerk({ freshTimeout: false, timeoutMs: 25 });
  await new Promise((r) => setTimeout(r, 12));

  // Interactive click joins the preload 13ms before it times out, with a 120ms budget.
  const interactive = ensureClerk({ timeoutMs: 120 });

  await assert.rejects(preload, { name: 'TimeoutError' });
  const loaded = await interactive;
  assert.equal(loaded, globalThis.__proClerkSiteDataHarness.instance);
  assert.equal(globalThis.__proClerkSiteDataHarness.loadCalls, 1);
  assert.equal(
    globalThis.__proClerkSiteDataHarness.scriptsInjected.length,
    2,
    'interactive retry must reuse the two in-flight preload <script> tags without injecting duplicates',
  );
});

/**
 * /pro loads the sign-up escape funnel lazily, apart from Clerk (#11510). When
 * Clerk is already signed in by the time the funnel registers, registering
 * must report that sign-in, or the completion waits for an auth change that
 * may never come on this page.
 */
import assert from 'node:assert/strict';
import { afterEach, before, it } from 'node:test';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, type Plugin } from 'esbuild';

declare global {
  // eslint-disable-next-line no-var
  var __proClerkReplayUser: { createdAt: Date } | null;
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
let moduleUrl: string;

before(async () => {
  const stubSources: Record<string, string> = {
    './clerk-dom-safety': 'export function protectClerkDomFromTranslators() { return () => {}; }',
  };
  const plugin: Plugin = {
    name: 'pro-clerk-replay-stubs',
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
    define: { 'import.meta.env.VITE_CLERK_PUBLISHABLE_KEY': '"pk_test"', __CLERK_JS_VERSION__: '"6.13.0"' },
    plugins: [plugin],
  });
  moduleUrl = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
});

afterEach(() => {
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
  else Reflect.deleteProperty(globalThis, 'window');
});

type ClerkService = {
  ensureClerk(): Promise<unknown>;
  registerSignUpEscapeFunnel(funnel: unknown): void;
};

async function loadSignedIn(user: { createdAt: Date } | null): Promise<ClerkService> {
  globalThis.__proClerkReplayUser = user;
  const fakeClerk = {
    user,
    client: {},
    async load() {},
    addListener() { return () => {}; },
  };
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: { localStorage: {}, Clerk: fakeClerk, __internal_ClerkUICtor: function FakeUi() {} },
  });
  const service: ClerkService = await import(`${moduleUrl}#${Math.random()}`);
  await service.ensureClerk();
  return service;
}

function recordingFunnel(seen: Array<number | null>) {
  return { shown: () => {}, clicked: () => {}, signedIn: (createdAtMs: number | null) => seen.push(createdAtMs) };
}

it('reports the current sign-in when the funnel registers after Clerk has loaded', async () => {
  const createdAt = new Date('2026-11-30T03:00:00Z');
  const { registerSignUpEscapeFunnel } = await loadSignedIn({ createdAt });
  const seen: Array<number | null> = [];
  registerSignUpEscapeFunnel(recordingFunnel(seen));
  assert.deepEqual(seen, [createdAt.getTime()]);
});

it('reports signed out the same way, and nothing when the funnel is cleared', async () => {
  const { registerSignUpEscapeFunnel } = await loadSignedIn(null);
  const seen: Array<number | null> = [];
  registerSignUpEscapeFunnel(recordingFunnel(seen));
  registerSignUpEscapeFunnel(null);
  assert.deepEqual(seen, [null]);
});

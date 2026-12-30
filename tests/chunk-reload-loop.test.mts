// A chunk that fails on every load must cost at most one reload per
// build, never a reload loop. Each "page load" below imports a fresh instance of
// the guard module, because a real reload discards the JS heap: only what the
// browser storage kept survives.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';

import { claimSentryPreloadErrors } from '../src/bootstrap/sentry-defer';
import { _resetPageUnloadSignalForTests, isPageUnloading, markPageUnloading } from '../src/bootstrap/page-unload-signal';

type GuardModule = typeof import('../src/bootstrap/chunk-reload');

interface FakeStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

function fakeStorage(): FakeStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
    removeItem: (key) => { map.delete(key); },
  };
}

let loadCounter = 0;
async function freshGuardModule(): Promise<GuardModule> {
  loadCounter += 1;
  return import(`../src/bootstrap/chunk-reload.ts?page-load=${loadCounter}`) as Promise<GuardModule>;
}

/** The server answers, and the chunk is gone: what a deploy leaves behind. */
const gone = async (): Promise<Response> => new Response('', { status: 404 });

/** Let the guard's post-dispatch microtask run. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
function setWindow(value: unknown): void {
  Object.defineProperty(globalThis, 'window', { configurable: true, value });
}
afterEach(() => {
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
  else Reflect.deleteProperty(globalThis, 'window');
});

/**
 * One page load of `version` on which a chunk fails, with the guard reading
 * browser storage from `window` the way main.ts installs it. Returns whether
 * the page reloaded.
 */
async function pageLoadWithChunkFailure(version: string): Promise<boolean> {
  const { installChunkReloadGuard } = await freshGuardModule();
  const target = new EventTarget();
  let reloaded = false;
  installChunkReloadGuard(version, { fetch: gone, eventTarget: target, reload: () => { reloaded = true; } });
  target.dispatchEvent(new Event('vite:preloadError', { cancelable: true }));
  await settle();
  return reloaded;
}

async function countReloads(loads: number, version = 'build-A'): Promise<number> {
  let reloads = 0;
  for (let i = 0; i < loads; i += 1) {
    if (await pageLoadWithChunkFailure(version)) reloads += 1;
  }
  return reloads;
}

describe('chunk reload guard across page loads', () => {
  it('reloads once per build when the chunk fails on every load', async () => {
    setWindow({ sessionStorage: fakeStorage(), localStorage: fakeStorage() });
    assert.equal(await countReloads(5), 1);
  });

  it('gives a new build its own single reload', async () => {
    setWindow({ sessionStorage: fakeStorage(), localStorage: fakeStorage() });
    assert.equal(await countReloads(3, 'build-A'), 1);
    assert.equal(await countReloads(3, 'build-B'), 1);
  });

  it('falls back to localStorage when sessionStorage is null (Android WebView)', async () => {
    setWindow({ sessionStorage: null, localStorage: fakeStorage() });
    assert.equal(await countReloads(5), 1);
  });

  it('never reloads when no storage can keep the record across the reload', async () => {
    setWindow({ sessionStorage: null, localStorage: null });
    assert.equal(await countReloads(5), 0);
  });

  it('falls back when sessionStorage rejects writes', async () => {
    const readOnly: FakeStorage = {
      getItem: () => null,
      setItem: () => { throw new DOMException('quota', 'QuotaExceededError'); },
      removeItem: () => {},
    };
    setWindow({ sessionStorage: readOnly, localStorage: fakeStorage() });
    assert.equal(await countReloads(5), 1);
  });

  it('stands down when another listener claims the failure with preventDefault', async () => {
    setWindow({ sessionStorage: fakeStorage(), localStorage: fakeStorage() });
    const { installChunkReloadGuard } = await freshGuardModule();
    const target = new EventTarget();
    let reloads = 0;
    // Registered first, as main.ts registers it before any lazy loader runs.
    installChunkReloadGuard('build-A', { fetch: gone, eventTarget: target, reload: () => { reloads += 1; } });
    target.addEventListener('vite:preloadError', (event) => event.preventDefault());
    target.dispatchEvent(new Event('vite:preloadError', { cancelable: true }));
    await settle();
    assert.equal(reloads, 0);
  });
});

describe('deferred Sentry loader claims its own chunk failures', () => {
  /** What Vite's __vitePreload does when the wrapped import() rejects. */
  function vitePreloadFailure(target: EventTarget, error: Error): Promise<undefined> {
    const event = Object.assign(new Event('vite:preloadError', { cancelable: true }), { payload: error });
    target.dispatchEvent(event);
    if (!event.defaultPrevented) return Promise.reject(error);
    return Promise.resolve(undefined);
  }

  async function sentryLoadAttempt(target: EventTarget, error: Error): Promise<unknown> {
    try {
      await claimSentryPreloadErrors(async () => {
        const mod = await vitePreloadFailure(target, error);
        // The destructure in defaultSentryLoader hits `undefined` here.
        return (mod as unknown as { loadAndInitSentry: () => unknown }).loadAndInitSentry();
      }, target);
    } catch (thrown) {
      return thrown;
    }
    return null;
  }

  it('a blocked Sentry chunk never reloads the page, on any load', async () => {
    setWindow({ sessionStorage: fakeStorage(), localStorage: fakeStorage() });
    const blocked = new TypeError(
      'Failed to fetch dynamically imported module: https://www.worldmonitor.app/assets/sentry-init-AbC12345.js',
    );
    let reloads = 0;
    for (let i = 0; i < 3; i += 1) {
      const { installChunkReloadGuard } = await freshGuardModule();
      const target = new EventTarget();
      installChunkReloadGuard('build-A', { fetch: gone, eventTarget: target, reload: () => { reloads += 1; } });
      const thrown = await sentryLoadAttempt(target, blocked);
      assert.equal(thrown, blocked, 'the loader rethrows the original import error');
      await settle();
    }
    assert.equal(reloads, 0);
  });

  it('does not preventDefault a Sentry chunk failure, so Vite still rejects the import', async () => {
    setWindow({ sessionStorage: fakeStorage(), localStorage: fakeStorage() });
    const blocked = new TypeError(
      'Failed to fetch dynamically imported module: https://www.worldmonitor.app/assets/sentry-AbC12345.js',
    );
    const { installChunkReloadGuard } = await freshGuardModule();
    const target = new EventTarget();
    let reloads = 0;
    installChunkReloadGuard('build-A', { fetch: gone, eventTarget: target, reload: () => { reloads += 1; } });
    let prevented = false;
    let settled: 'rejected' | 'fulfilled' = 'fulfilled';
    try {
      await claimSentryPreloadErrors(async () => {
        const event = Object.assign(new Event('vite:preloadError', { cancelable: true }), { payload: blocked });
        target.dispatchEvent(event);
        prevented = event.defaultPrevented;
        if (!event.defaultPrevented) {
          settled = 'rejected';
          throw blocked;
        }
        settled = 'fulfilled';
        return undefined;
      }, target);
    } catch (thrown) {
      assert.equal(thrown, blocked);
    }
    await settle();
    assert.equal(prevented, false);
    assert.equal(settled, 'rejected');
    assert.equal(reloads, 0);
  });

  it('leaves a URL-less failure (Safari) to the guard, which reloads once', async () => {
    setWindow({ sessionStorage: fakeStorage(), localStorage: fakeStorage() });
    const safari = new TypeError('Importing a module script failed.');
    let reloads = 0;
    for (let i = 0; i < 3; i += 1) {
      const { installChunkReloadGuard } = await freshGuardModule();
      const target = new EventTarget();
      installChunkReloadGuard('build-A', { fetch: gone, eventTarget: target, reload: () => { reloads += 1; } });
      // Unclaimed, so Vite rejects with the original error.
      assert.equal(await sentryLoadAttempt(target, safari), safari);
      await settle();
    }
    assert.equal(reloads, 1, 'it may be an unrelated chunk such as App, so it keeps its one reload');
  });

  it('leaves another chunk failure during the Sentry load to the guard', async () => {
    setWindow({ sessionStorage: fakeStorage(), localStorage: fakeStorage() });
    const { installChunkReloadGuard } = await freshGuardModule();
    const target = new EventTarget();
    let reloads = 0;
    installChunkReloadGuard('build-A', { fetch: gone, eventTarget: target, reload: () => { reloads += 1; } });
    const stale = new TypeError(
      'Failed to fetch dynamically imported module: https://www.worldmonitor.app/assets/MarketPanel-Xy98765.js',
    );
    assert.equal(await sentryLoadAttempt(target, stale), stale);
    await settle();
    assert.equal(reloads, 1);
  });

  it('a lazy import that Vite fulfills with undefined reloads once and does not yield a module', async () => {
    setWindow({ sessionStorage: fakeStorage(), localStorage: fakeStorage() });
    const stale = new TypeError(
      'Failed to fetch dynamically imported module: https://finance.worldmonitor.app/assets/MapContainer-BOSxSEpN.js',
    );
    let reloads = 0;
    const thrown: unknown[] = [];
    for (let i = 0; i < 3; i += 1) {
      const { installChunkReloadGuard, readChunkModule } = await freshGuardModule();
      const target = new EventTarget();
      installChunkReloadGuard('build-A', { fetch: gone, eventTarget: target, reload: () => { reloads += 1; } });
      // A vite:preloadError listener that calls preventDefault makes Vite's
      // helper fulfill the import with undefined. The guard stands down.
      target.addEventListener('vite:preloadError', (event) => event.preventDefault());
      try {
        thrown.push(await readChunkModule(vitePreloadFailure(target, stale)));
      } catch (error) {
        thrown.push(error);
      }
      await settle();
    }
    assert.equal(reloads, 1);
    assert.equal(thrown.length, 3);
    for (const error of thrown) {
      assert.ok(error instanceof Error);
      assert.equal(error instanceof TypeError, false);
      assert.equal(error.message, 'Chunk module failed to load');
    }
  });

  it('reloads a lazy import once when its preload error is claimed as a Sentry chunk', async () => {
    setWindow({ sessionStorage: fakeStorage(), localStorage: fakeStorage() });
    const blocked = new TypeError(
      'Failed to fetch dynamically imported module: https://www.worldmonitor.app/assets/sentry-init-AbC12345.js',
    );
    let reloads = 0;
    for (let i = 0; i < 3; i += 1) {
      const { installChunkReloadGuard, readChunkModule } = await freshGuardModule();
      const target = new EventTarget();
      installChunkReloadGuard('build-A', { fetch: gone, eventTarget: target, reload: () => { reloads += 1; } });
      try {
        await readChunkModule(claimSentryPreloadErrors(
          () => vitePreloadFailure(target, blocked),
          target,
        ));
        assert.fail('the import fulfilled');
      } catch (thrown) {
        assert.equal(thrown, blocked);
      }
      await settle();
    }
    assert.equal(reloads, 1);
  });

  it('counts the preload event and the lazy import as one reload', async () => {
    setWindow({ sessionStorage: fakeStorage(), localStorage: fakeStorage() });
    const stale = new TypeError(
      'Failed to fetch dynamically imported module: https://www.worldmonitor.app/assets/MarketPanel-Xy98765.js',
    );
    const { installChunkReloadGuard, readChunkModule } = await freshGuardModule();
    const target = new EventTarget();
    let reloads = 0;
    installChunkReloadGuard('build-A', { fetch: gone, eventTarget: target, reload: () => { reloads += 1; } });
    await assert.rejects(
      () => readChunkModule(vitePreloadFailure(target, stale)),
      (thrown: unknown) => thrown === stale,
    );
    await settle();
    assert.equal(reloads, 1);
  });

  it('returns a loaded module without reloading', async () => {
    setWindow({ sessionStorage: fakeStorage(), localStorage: fakeStorage() });
    const { installChunkReloadGuard, readChunkModule } = await freshGuardModule();
    const target = new EventTarget();
    let reloads = 0;
    installChunkReloadGuard('build-A', { fetch: gone, eventTarget: target, reload: () => { reloads += 1; } });
    const loaded = { MapContainer: function MapContainer() { return undefined; } };
    assert.equal(await readChunkModule(Promise.resolve(loaded)), loaded);
    await settle();
    assert.equal(reloads, 0);
  });

  it('does not reload a missing module when no storage can record it', async () => {
    setWindow({ sessionStorage: null, localStorage: null });
    const { installChunkReloadGuard, readChunkModule } = await freshGuardModule();
    const target = new EventTarget();
    let reloads = 0;
    installChunkReloadGuard('build-A', { fetch: gone, eventTarget: target, reload: () => { reloads += 1; } });
    await assert.rejects(
      () => readChunkModule(Promise.resolve(undefined)),
      (thrown: unknown) => thrown instanceof Error
        && !(thrown instanceof TypeError)
        && thrown.message === 'Chunk module failed to load',
    );
    await settle();
    assert.equal(reloads, 0);
  });

  it('stops claiming once the Sentry load settles', async () => {
    setWindow({ sessionStorage: fakeStorage(), localStorage: fakeStorage() });
    const { installChunkReloadGuard } = await freshGuardModule();
    const target = new EventTarget();
    let reloads = 0;
    installChunkReloadGuard('build-A', { fetch: gone, eventTarget: target, reload: () => { reloads += 1; } });
    await claimSentryPreloadErrors(async () => 'loaded', target);
    target.dispatchEvent(new Event('vite:preloadError', { cancelable: true }));
    await settle();
    assert.equal(reloads, 1);
  });

  it('marks the page as unloading before either reload path runs', async () => {
    for (const path of ['preloadError', 'readChunkModule'] as const) {
      _resetPageUnloadSignalForTests();
      setWindow({ sessionStorage: fakeStorage(), localStorage: fakeStorage() });
      const { installChunkReloadGuard, readChunkModule } = await freshGuardModule();
      const target = new EventTarget();
      const seen: boolean[] = [];
      installChunkReloadGuard('build-A', { fetch: gone, eventTarget: target, reload: () => { seen.push(isPageUnloading()); } });
      if (path === 'preloadError') {
        target.dispatchEvent(new Event('vite:preloadError', { cancelable: true }));
        await settle();
      } else {
        await assert.rejects(() => readChunkModule(Promise.reject(new TypeError('Load failed'))));
      }
      assert.deepEqual(seen, [true], path);
    }
    _resetPageUnloadSignalForTests();
  });

  it('default reload navigates via location.replace with a cache-busting query param so Cloudflare cache is bypassed', async () => {
    const replaced: string[] = [];
    let hardReloads = 0;
    setWindow({
      sessionStorage: fakeStorage(),
      localStorage: fakeStorage(),
      location: {
        href: 'https://www.worldmonitor.app/dashboard?lat=20#panel',
        replace: (url: string) => { replaced.push(url); },
        reload: () => { hardReloads += 1; },
      },
    });
    const { CHUNK_RELOAD_QUERY_PARAM, installChunkReloadGuard, readChunkModule } = await freshGuardModule();
    const target = new EventTarget();
    installChunkReloadGuard('build-A', { fetch: gone, eventTarget: target });

    await assert.rejects(() => readChunkModule(Promise.reject(new TypeError('Failed to fetch dynamically imported module'))));

    assert.equal(hardReloads, 0);
    assert.equal(replaced.length, 1);
    const nextUrl = new URL(replaced[0]!);
    assert.equal(nextUrl.pathname, '/dashboard');
    assert.equal(nextUrl.searchParams.get('lat'), '20');
    assert.match(nextUrl.searchParams.get(CHUNK_RELOAD_QUERY_PARAM) ?? '', /^\d+$/);
    assert.equal(nextUrl.hash, '#panel');
  });

  it('replaces an existing cache-busting param instead of duplicating it, and falls back to reload on non-HTTP URLs', async () => {
    const { CHUNK_RELOAD_QUERY_PARAM, buildCacheBustedReloadUrl, reloadBypassingEdgeCache } = await freshGuardModule();
    assert.equal(
      buildCacheBustedReloadUrl(`https://www.worldmonitor.app/dashboard?${CHUNK_RELOAD_QUERY_PARAM}=111&view=map#top`, 222),
      `https://www.worldmonitor.app/dashboard?${CHUNK_RELOAD_QUERY_PARAM}=222&view=map#top`,
    );
    assert.equal(buildCacheBustedReloadUrl('tauri://localhost/dashboard', 222), null);
    assert.equal(buildCacheBustedReloadUrl('file:///app/index.html', 222), null);

    let hardReloads = 0;
    let replaces = 0;
    setWindow({
      location: {
        href: 'tauri://localhost/dashboard',
        replace: () => { replaces += 1; },
        reload: () => { hardReloads += 1; },
      },
    });
    reloadBypassingEdgeCache(() => 222);
    assert.equal(replaces, 0);
    assert.equal(hardReloads, 1);
  });

  // Sentry WORLDMONITOR-1KM: Firefox threw NS_ERROR_NOT_AVAILABLE from
  // location.replace() inside a visibilitychange handler. The error escaped
  // as unhandled and the page, which stayed open, kept the unload mark.
  it('falls back to reload() when the browser refuses replace()', async () => {
    const { reloadBypassingEdgeCache } = await freshGuardModule();
    let hardReloads = 0;
    setWindow({
      location: {
        href: 'https://www.worldmonitor.app/dashboard',
        replace: () => { throw new Error('NS_ERROR_NOT_AVAILABLE'); },
        reload: () => { hardReloads += 1; },
      },
    });
    assert.doesNotThrow(() => reloadBypassingEdgeCache(() => 222));
    assert.equal(hardReloads, 1);
  });

  it('swallows a navigation the browser refuses and clears the unload mark, since the page stays open', async () => {
    const { reloadBypassingEdgeCache } = await freshGuardModule();
    _resetPageUnloadSignalForTests();
    setWindow({
      location: {
        href: 'https://www.worldmonitor.app/dashboard',
        replace: () => { throw new Error('NS_ERROR_NOT_AVAILABLE'); },
        reload: () => { throw new Error('NS_ERROR_NOT_AVAILABLE'); },
      },
    });
    markPageUnloading();
    assert.doesNotThrow(() => reloadBypassingEdgeCache(() => 222));
    assert.equal(isPageUnloading(), false);
  });

  it('keeps the unload mark when the navigation was accepted', async () => {
    const { reloadBypassingEdgeCache } = await freshGuardModule();
    _resetPageUnloadSignalForTests();
    const replaced: string[] = [];
    setWindow({
      location: {
        href: 'https://www.worldmonitor.app/dashboard',
        replace: (url: string) => { replaced.push(url); },
        reload: () => { throw new Error('unexpected reload'); },
      },
    });
    markPageUnloading();
    reloadBypassingEdgeCache(() => 222);
    assert.equal(replaced.length, 1);
    assert.equal(isPageUnloading(), true);
  });

  it('strips the cache-busting reload param on boot while preserving other query params, hash, and history state', async () => {
    const historyCalls: Array<{ state: unknown; url: string }> = [];
    const savedState = { from: 'previous' };
    setWindow({
      location: { href: 'https://www.worldmonitor.app/dashboard?_wm_reload=1700000000000&lat=10#alerts' },
      history: {
        state: savedState,
        replaceState: (state: unknown, _title: string, url: string) => { historyCalls.push({ state, url }); },
      },
    });
    const { stripChunkReloadParamFromUrl } = await freshGuardModule();
    stripChunkReloadParamFromUrl();

    assert.deepEqual(historyCalls, [{ state: savedState, url: '/dashboard?lat=10#alerts' }]);
  });

  it('leaves history untouched on boot when no cache-busting reload param is present', async () => {
    let calls = 0;
    setWindow({
      location: { href: 'https://www.worldmonitor.app/dashboard?lat=10' },
      history: {
        state: null,
        replaceState: () => { calls += 1; },
      },
    });
    const { stripChunkReloadParamFromUrl } = await freshGuardModule();
    stripChunkReloadParamFromUrl();
    assert.equal(calls, 0);
  });
});

// #13058: a reload can only recover a chunk that a deploy removed. When the
// server cannot be reached it replaces the open dashboard with an error page.
describe('a chunk that failed for another reason than a deploy', () => {
  const url = 'https://www.worldmonitor.app/assets/panels-economy-AbC12345.js';
  const script = async (): Promise<Response> => new Response('', { headers: { 'content-type': 'text/javascript; charset=utf-8' } });
  const html = async (): Promise<Response> => new Response('', { headers: { 'content-type': 'text/html' } });
  const noNetwork = async (): Promise<Response> => { throw new TypeError('Failed to fetch'); };
  const failure = (): TypeError => new TypeError(`Failed to fetch dynamically imported module: ${url}`);
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const setOnline = (onLine: boolean): void => {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine } });
  };
  afterEach(() => {
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
  });

  async function guarded(respond: () => Promise<Response>) {
    setWindow({ sessionStorage: fakeStorage(), localStorage: fakeStorage() });
    const { installChunkReloadGuard, readChunkModule } = await freshGuardModule();
    const target = new EventTarget();
    const state = { reloads: 0, respond, asked: [] as string[] };
    installChunkReloadGuard('build-A', {
      eventTarget: target,
      reload: () => { state.reloads += 1; },
      fetch: (input) => { state.asked.push(String(input)); return state.respond(); },
    });
    const paths = {
      preloadError: async (error = failure()) => {
        target.dispatchEvent(Object.assign(new Event('vite:preloadError', { cancelable: true }), { payload: error }));
        await settle();
        await settle();
      },
      readChunkModule: (error = failure()) => assert.rejects(readChunkModule(Promise.reject(error), { retries: true })),
    };
    return { state, paths, readChunkModule };
  }

  for (const path of ['preloadError', 'readChunkModule'] as const) {
    it(`${path}: offline keeps the page and the one reload, which a later deploy can still use`, async () => {
      const { state, paths } = await guarded(noNetwork);
      setOnline(false);
      await paths[path]();
      assert.equal(state.reloads, 0);
      setOnline(true);
      state.respond = gone;
      await paths[path]();
      assert.equal(state.reloads, 1);
      await paths[path]();
      assert.equal(state.reloads, 1);
    });

    it(`${path}: navigator.onLine without a working connection keeps the page and the reload`, async () => {
      setOnline(true);
      const { state, paths } = await guarded(noNetwork);
      for (let i = 0; i < 5; i += 1) await paths[path]();
      assert.equal(state.reloads, 0);
      state.respond = gone;
      await paths[path]();
      assert.equal(state.reloads, 1);
    });

    it(`${path}: a server that answers overrules a browser that wrongly reports offline`, async () => {
      setOnline(false);
      const { state, paths } = await guarded(gone);
      await paths[path]();
      assert.equal(state.reloads, 1);
    });

    it(`${path}: a server error keeps the page`, async () => {
      const { state, paths } = await guarded(async () => new Response('', { status: 503 }));
      await paths[path]();
      assert.equal(state.reloads, 0);
    });

    it(`${path}: HTML served in place of the chunk reloads once`, async () => {
      const { state, paths } = await guarded(html);
      for (let i = 0; i < 3; i += 1) await paths[path]();
      assert.equal(state.reloads, 1);
    });
  }

  // Safari names no file, so the guard asks for the build hash instead.
  describe('an error that names no file (Safari)', () => {
    const safari = (): TypeError => new TypeError('Load failed');
    const buildHash = async (): Promise<Response> => new Response('', { headers: { 'content-type': 'text/plain; charset=utf-8' } });

    it('reloads once when the server is healthy', async () => {
      const { state, readChunkModule } = await guarded(buildHash);
      for (let i = 0; i < 3; i += 1) await assert.rejects(readChunkModule(Promise.reject(safari()), { retries: true }));
      assert.deepEqual(state.asked[0], '/build-hash.txt');
      assert.equal(state.reloads, 1);
    });

    for (const [name, respond] of [
      ['answers with an error', async () => new Response('', { status: 503 })],
      ['cannot be reached', noNetwork],
    ] as const) {
      it(`keeps the page when the server ${name}`, async () => {
        const { state, readChunkModule } = await guarded(respond);
        await assert.rejects(readChunkModule(Promise.reject(safari()), { retries: true }));
        assert.equal(state.reloads, 0);
      });
    }
  });

  it('a stylesheet the server still has gets the same 2.5 seconds as a script', async (t) => {
    t.mock.timers.enable({ apis: ['Date'] });
    const { state, readChunkModule } = await guarded(async () => new Response('', { headers: { 'content-type': 'text/css; charset=utf-8' } }));
    const load = () => assert.rejects(readChunkModule(
      Promise.reject(new Error('Unable to preload CSS for /assets/grid-disruption-clock-AbC12345.css')),
      { retries: true },
    ));
    await load();
    t.mock.timers.tick(2_499);
    await load();
    assert.equal(state.reloads, 0);
    t.mock.timers.tick(1);
    await load();
    assert.equal(state.reloads, 1);
  });

  // Vite reports a failure as an event, then rejects the import with the same error.
  it('a dropped download is left to a caller that retries, and reloads once if it keeps failing', async (t) => {
    t.mock.timers.enable({ apis: ['Date'] });
    const { state, paths } = await guarded(script);
    const fail = async () => {
      const error = failure();
      const event = paths.preloadError(error);
      await paths.readChunkModule(error);
      await event;
    };
    await fail();
    await fail();
    assert.equal(state.reloads, 0);
    t.mock.timers.tick(2_500);
    await fail();
    await fail();
    assert.equal(state.reloads, 1);
  });

  it('a dropped download reloads at once when no caller retries, like the map fallback', async () => {
    const { state, paths } = await guarded(script);
    await paths.preloadError();
    assert.equal(state.reloads, 1);
  });

  // The module map keeps a parse or link error, so every import rejects with it.
  it('reloads for a chunk that keeps rejecting with one cached error', async (t) => {
    t.mock.timers.enable({ apis: ['Date'] });
    const { state, readChunkModule } = await guarded(script);
    const cached = failure();
    const load = () => assert.rejects(readChunkModule(Promise.reject(cached), { retries: true }));
    await load();
    await settle();
    t.mock.timers.tick(2_500);
    await load();
    assert.equal(state.reloads, 1);
  });

  it('a caller that does not retry still reloads for a dropped download', async () => {
    const { state, readChunkModule } = await guarded(script);
    await assert.rejects(readChunkModule(Promise.reject(failure())));
    assert.equal(state.reloads, 1);
  });

  it('keeps the page and the reload when the connection drops before the server answers', async () => {
    const { state, readChunkModule } = await guarded(async () => { setOnline(false); return gone(); });
    setOnline(true);
    await assert.rejects(readChunkModule(Promise.reject(failure())));
    assert.equal(state.reloads, 0);
    setOnline(true);
    state.respond = gone;
    await assert.rejects(readChunkModule(Promise.reject(failure())));
    assert.equal(state.reloads, 1);
  });

  it('keeps the page and the reload when the connection returns before the server answers', async () => {
    const { state, readChunkModule } = await guarded(async () => { setOnline(true); return gone(); });
    setOnline(false);
    await assert.rejects(readChunkModule(Promise.reject(failure())));
    assert.equal(state.reloads, 0);
  });

  it('gives up on a server that never answers', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    setWindow({ sessionStorage: fakeStorage(), localStorage: fakeStorage() });
    const { installChunkReloadGuard, readChunkModule } = await freshGuardModule();
    let reloads = 0;
    installChunkReloadGuard('build-A', {
      eventTarget: new EventTarget(),
      reload: () => { reloads += 1; },
      fetch: (_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }),
    });
    const done = assert.rejects(readChunkModule(Promise.reject(failure())));
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    t.mock.timers.tick(5_000);
    await done;
    assert.equal(reloads, 0);
  });

  it('asks the server once for many panels that fail together, and reloads once', async () => {
    const { state, readChunkModule } = await guarded(gone);
    await Promise.all(Array.from({ length: 8 }, () => assert.rejects(readChunkModule(Promise.reject(failure()), { retries: true }))));
    assert.deepEqual(state.asked, ['/assets/panels-economy-AbC12345.js']);
    assert.equal(state.reloads, 1);
  });
});

// The inline script in index.html clears the caches and reloads when the page's
// own files are gone. A lazy panel's stylesheet belongs to the guard above.
describe('index.html recovery from a stale entry graph', () => {
  function pageWith(link: object, onLine = true, { cachesReset = false, respond = async () => { throw new TypeError('Failed to fetch'); } }: {
    cachesReset?: boolean;
    respond?: () => Promise<Response>;
  } = {}) {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!).find((s) => s.includes('wm-sw-nuke'));
    assert.ok(script, 'the recovery script is in index.html');
    let onError: ((event: { target: object }) => void) | undefined;
    let recoveries = 0;
    let reloads = 0;
    const onReconnect = new Set<() => void>();
    const sessionStorage = fakeStorage();
    if (cachesReset) sessionStorage.setItem('wm-sw-nuke', '1');
    const navigator = { onLine, serviceWorker: { getRegistrations: () => { recoveries += 1; return new Promise(() => {}); } } };
    runInNewContext(script, {
      navigator,
      sessionStorage,
      fetch: respond,
      document: { querySelectorAll: () => [link] },
      location: { reload: () => { reloads += 1; } },
      window: {
        addEventListener: (type: string, listener: () => void) => {
          if (type === 'online') onReconnect.add(listener);
          else onError = listener;
        },
      },
    });
    return { fail: (target: object) => onError!({ target }), recoveries: () => recoveries, reloads: () => reloads, reconnect: () => onReconnect.forEach((run) => run()) };
  }
  const stylesheet = () => ({ tagName: 'LINK', rel: 'stylesheet', href: '/assets/main-AbC12345.css' });

  it('leaves a stylesheet added for a lazy panel to the guard', () => {
    const page = pageWith(stylesheet());
    page.fail(stylesheet());
    assert.equal(page.recoveries(), 0);
  });

  it("still recovers when the page's own stylesheet or script is gone", () => {
    const own = stylesheet();
    const styled = pageWith(own);
    styled.fail(own);
    assert.equal(styled.recoveries(), 1);
    const scripted = pageWith(own);
    scripted.fail({ tagName: 'SCRIPT', src: '/assets/main-AbC12345.js' });
    assert.equal(scripted.recoveries(), 1);
  });

  it('keeps the caches when a page file fails offline, and reloads once on reconnect', () => {
    const own = stylesheet();
    const page = pageWith(own, false);
    page.fail(own);
    page.fail({ tagName: 'SCRIPT', src: '/assets/main-AbC12345.js' });
    assert.equal(page.reloads(), 0);
    page.reconnect();
    assert.equal(page.reloads(), 1);
    assert.equal(page.recoveries(), 0);
  });

  it('reloads on reconnect in a tab that already reset its caches, and never resets them twice', () => {
    const own = stylesheet();
    const offline = pageWith(own, false, { cachesReset: true });
    offline.fail(own);
    offline.reconnect();
    assert.equal(offline.reloads(), 1);
    assert.equal(offline.recoveries(), 0);

    const online = pageWith(own, true, { cachesReset: true });
    online.fail(own);
    assert.equal(online.reloads(), 0);
    assert.equal(online.recoveries(), 0);
  });

  it('recovers at once when the server answers a browser that wrongly reports offline', async () => {
    const own = stylesheet();
    const reachable = pageWith(own, false, { respond: async () => new Response('') });
    reachable.fail(own);
    reachable.fail({ tagName: 'SCRIPT', src: '/assets/main-AbC12345.js' });
    await settle();
    assert.equal(reachable.recoveries(), 1);

    const failing = pageWith(own, false, { respond: async () => new Response('', { status: 503 }) });
    failing.fail(own);
    await settle();
    assert.equal(failing.recoveries(), 0);
  });

  it("does not reload on reconnect for a lazy panel's stylesheet", () => {
    const page = pageWith(stylesheet(), false);
    page.fail(stylesheet());
    page.reconnect();
    assert.equal(page.reloads(), 0);
  });
});

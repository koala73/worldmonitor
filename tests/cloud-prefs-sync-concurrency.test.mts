import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { after, describe, it } from 'node:test';

import { build, stop } from 'esbuild';

import { MiniStorage } from './helpers/mini-dom.mts';

const root = resolve(import.meta.dirname, '..');
const stubs: Record<string, string> = {
  '@/services/runtime': 'export const isDesktopRuntime = () => false;',
  '@/services/i18n': 'export const getCurrentLanguage = () => localStorage.getItem("wm-locale-explicit") ?? "en";',
  // Tests name a server row ('a-token'); the stub hands cloud-prefs a JWT-shaped
  // token whose `sub` is the account that row belongs to, as Clerk's tokens
  // carry the user id. The fake fetch reads the row back out of the `row` claim.
  // __cloudPrefsTokenHold pauses one token fetch so a test can switch the
  // active account while a write is waiting for its token.
  '@/services/clerk': [
    "const SUBJECTS = { 'test-token': 'user-1', 'two-tab-token': 'user-1', 'a-token': 'user-a', 'user-a-token': 'user-a', 'b-token': 'user-b', 'user-b-token': 'user-b' };",
    'export const getClerkToken = async () => {',
    '  const hold = globalThis.__cloudPrefsTokenHold;',
    '  if (hold) { globalThis.__cloudPrefsTokenHold = null; hold.resolveStarted(); await hold.releasePromise; }',
    '  const row = globalThis.__cloudPrefsToken;',
    '  if (!row) return null;',
    "  const encode = (value) => btoa(JSON.stringify(value)).replace(/=+$/, '');",
    "  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode({ sub: SUBJECTS[row] ?? row, row })}.signature`;",
    '};',
  ].join('\n'),
  '@/config/feeds': [
    "export const CANADA_ARCTIC_OPT_IN_SOURCES = ['Globe and Mail', 'Global News', 'Yle News', 'NRK', 'Aftenposten', 'DR Nyheder', 'Arctic Today'];",
    "export const CANADA_DEPTH_OPT_IN_SOURCES = [];",
    "export const CRISIS_FLOOR_OPT_IN_SOURCES = ['WAFA English'];",
    "export const CURATED_REGIONAL_OPT_IN_SOURCES = ['Guardian Pacific'];",
    "export const GERMAN_RSS_SOURCES = ['Deutschlandfunk', 'ZDFheute'];",
    "export const COUNTRY_COVERAGE_OPT_IN_SOURCES = ['RTÉ News', 'ORF.at'];",
    "export const BRAZIL_OPT_IN_SOURCES = ['Guardian Brazil', 'Brazil Reports', 'G1 Política', 'Agência Brasil'];",
    "export const PUBLISHER_DIRECT_OPT_IN_SOURCES = ['ProPublica', 'Le Figaro'];",
    'export const FEEDS = {};',
    'export const FEEDS_META = {};',
    'export const FRONTLINE_EUROPE_PROTECTED_SOURCES = [];',
    'export const INTEL_SOURCES = [];',
    'export const INTEL_SOURCES_META = [];',
    'export const computeDefaultDisabledSources = () => [];',
    'export const computePreStrategicDefaultDisabledSources = () => [];',
    'export const computeLegacyDefaultDisabledSources = () => [];',
    'export const getStrategicDefaultSources = () => new Set();',
  ].join('\n'),
  '@/config/feeds-meta': [
    "export const CANADA_ARCTIC_OPT_IN_SOURCES = ['Globe and Mail', 'Global News', 'Yle News', 'NRK', 'Aftenposten', 'DR Nyheder', 'Arctic Today'];",
    "export const CANADA_DEPTH_OPT_IN_SOURCES = [];",
    "export const CRISIS_FLOOR_OPT_IN_SOURCES = ['WAFA English'];",
    "export const CURATED_REGIONAL_OPT_IN_SOURCES = ['Guardian Pacific'];",
    "export const GERMAN_RSS_SOURCES = ['Deutschlandfunk', 'ZDFheute'];",
    "export const COUNTRY_COVERAGE_OPT_IN_SOURCES = ['RTÉ News', 'ORF.at'];",
    "export const BRAZIL_OPT_IN_SOURCES = ['Guardian Brazil', 'Brazil Reports', 'G1 Política', 'Agência Brasil'];",
    "export const PUBLISHER_DIRECT_OPT_IN_SOURCES = ['ProPublica', 'Le Figaro'];",
    'export const FEEDS_META = {};',
    'export const FRONTLINE_EUROPE_PROTECTED_SOURCES = [];',
    'export const INTEL_SOURCES_META = [];',
    'export const computeDefaultDisabledSources = () => [];',
    'export const computePreStrategicDefaultDisabledSources = () => [];',
    'export const computeLegacyDefaultDisabledSources = () => [];',
    'export const getStrategicDefaultSources = () => new Set();',
  ].join('\n'),
  '@/config/panels': 'export const FREE_MAX_SOURCES = 80;',
  '@/utils/dom-utils': [
    'export const trustedHtml = (value) => value;',
    'export const setTrustedHtml = (element, value) => { element.innerHTML = value; };',
  ].join('\n'),
  '@/services/source-cap': [
    'export const computeCapDisabledSources = () => [];',
    'export const findFullyDisabledCategories = () => [];',
  ].join('\n'),
  '@/services/regional-feed-rollout': [
    'export const buildPreStrategicDefaultDisabledStates = () => [];',
    'export const buildRegionalFeedRolloutMigrationTargets = () => [];',
  ].join('\n'),
};

/**
 * Bundled real, not stubbed, when a test asks for `realCatalog`. The stubs
 * above return no rollout targets, which hides both the cost and the result of
 * the schema-5 step. Whatever these import in turn is real too.
 */
const REAL_CATALOG_MODULES = new Set([
  '@/config/feeds-meta',
  '@/services/source-cap',
  '@/services/regional-feed-rollout',
]);

interface HarnessOptions {
  enabled?: boolean;
  realCatalog?: boolean;
}

interface HarnessResult {
  acceptedDataByToken: Record<string, Record<string, string>>;
  acceptedSchemaVersionsByToken: Record<string, number[]>;
  conflictCount: number;
  localSyncVersion: number;
  localSchemaVersion: number;
  postCount: number;
  serverSyncVersion: number;
  state: string | null;
  stateHistory: string[];
}

interface HeldRequest {
  release: () => void;
  started: Promise<void>;
}

interface HarnessControls {
  dispatchHidden: () => void;
  events: Array<{ detail: unknown; type: string }>;
  failNextGet: () => void;
  failNextGetTemporarily: () => void;
  rejectNextGetUnauthorized: () => void;
  fireSignInRetry: () => void;
  holdNextGet: () => HeldRequest;
  /** Pause the next Clerk token fetch; the token is minted on release. */
  holdNextToken: () => HeldRequest;
  holdNextPost: () => HeldRequest;
  /** Set these account-wide values on a variant's first row over whatever the upload carried, as the server does. */
  inheritOnFirstRow: (data: Record<string, string>) => void;
  /** Make the backing store REJECT writes to `key`, as a full disk does. */
  rejectWritesTo: (key: string) => void;
  /** Accept writes to `key` again. */
  allowWritesTo: (key: string) => void;
  /** Make the backing store THROW when `key` is read. */
  rejectReadsOf: (key: string) => void;
  seedRow: (token: string, data: Record<string, string>, syncVersion: number, schemaVersion?: number) => void;
  setToken: (token: string) => void;
  stateHistory: string[];
  timeoutNextRequest: () => void;
}

/** The server row a stub-minted bearer token names (see the clerk stub). */
function rowOfBearer(bearer: string): string {
  try {
    const claims = JSON.parse(atob(bearer.split('.')[1] ?? '')) as { row?: unknown };
    return typeof claims.row === 'string' ? claims.row : bearer;
  } catch {
    return bearer;
  }
}

let harnessSequence = 0;
const bundledSourcePromises = new Map<string, Promise<string>>();

after(() => {
  stop();
});

async function getBundledSource({ enabled = true, realCatalog = false }: HarnessOptions): Promise<string> {
  const cacheKey = `${enabled}:${realCatalog}`;
  let bundledSourcePromise = bundledSourcePromises.get(cacheKey);
  if (bundledSourcePromise) return bundledSourcePromise;

  bundledSourcePromise = build({
    absWorkingDir: root,
    ...(realCatalog
      ? {
        stdin: {
          contents: [
            "export * from './src/utils/cloud-prefs-sync';",
            "export * as catalog from '@/config/feeds-meta';",
            "export { selectSourcesUnderCap } from '@/services/source-cap';",
          ].join('\n'),
          resolveDir: root,
          loader: 'ts' as const,
        },
      }
      : { entryPoints: ['src/utils/cloud-prefs-sync.ts'] }),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    write: false,
    define: {
      'import.meta.env.VITE_CLOUD_PREFS_ENABLED': enabled ? '"true"' : '"false"',
      'import.meta.env.DEV': 'false',
    },
    plugins: [{
      name: 'cloud-prefs-test-stubs',
      setup(buildApi) {
        buildApi.onLoad({ filter: /src\/utils\/cloud-prefs-sync\.ts$/ }, async (args) => ({
          contents: await readFile(args.path, 'utf8'),
          loader: 'ts',
        }));
        // Counts cap selections, the unit of work behind every rollout state.
        buildApi.onLoad({ filter: /src\/services\/source-cap\.ts$/ }, async (args) => {
          const source = await readFile(args.path, 'utf8');
          const counted = source.replace(
            '): SourceCapResult {',
            '): SourceCapResult { globalThis.__capSelections = (globalThis.__capSelections ?? 0) + 1;',
          );
          assert.notEqual(counted, source, 'the cap-selection counter must attach');
          return { contents: counted, loader: 'ts' };
        });
        buildApi.onResolve({ filter: /^@\// }, (args) => {
          if (realCatalog && (REAL_CATALOG_MODULES.has(args.path) || !(args.path in stubs))) {
            return { path: resolve(root, `src/${args.path.slice(2)}.ts`), namespace: 'file' };
          }
          // safe-storage is bundled REAL, not stubbed. It is the accessor every
          // storage call in cloud-prefs-sync now goes through (#7833), so a
          // stub would quietly replace the exact code this harness exists to
          // drive against its fake Storage — including safeStorageSetChecked,
          // whose quota-rejection report the sync-version guard depends on.
          if (args.path === '@/utils/safe-storage') {
            return { path: resolve(root, 'src/utils/safe-storage.ts'), namespace: 'file' };
          }
          if (!(args.path in stubs)) throw new Error(`unexpected alias import: ${args.path}`);
          return { path: args.path, namespace: 'stub' };
        });
        buildApi.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
          contents: stubs[args.path],
          loader: 'js',
        }));
      },
    }],
  }).then((bundled) => bundled.outputFiles[0]!.text);
  bundledSourcePromises.set(cacheKey, bundledSourcePromise);
  return bundledSourcePromise;
}

async function loadCloudPrefsModule(options: HarnessOptions = {}) {
  const source = await getBundledSource(options);
  const encoded = Buffer.from(source).toString('base64');
  harnessSequence += 1;
  return import(`data:text/javascript;base64,${encoded}#harness-${harnessSequence}`);
}

async function runHarness(
  invoke: (
    cloudPrefs: Awaited<ReturnType<typeof loadCloudPrefsModule>>,
    controls: HarnessControls,
  ) => Promise<void>,
  options: HarnessOptions = {},
): Promise<HarnessResult> {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const originalCloudPrefsToken = Object.getOwnPropertyDescriptor(globalThis, '__cloudPrefsToken');
  const originalAbortSignalTimeout = AbortSignal.timeout;
  const originalFetch = globalThis.fetch;
  const originals = {
    CustomEvent: globalThis.CustomEvent,
    Storage: globalThis.Storage,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    window: globalThis.window,
  };
  const originalSetTimeout = globalThis.setTimeout;
  const stateHistory: string[] = [];
  const events: Array<{ detail: unknown; type: string }> = [];
  const rejectedWriteKeys = new Set<string>();
  const rejectedReadKeys = new Set<string>();
  class TestStorage extends MiniStorage {
    override getItem(key: string): string | null {
      if (rejectedReadKeys.has(key)) throw new Error('SecurityError');
      return super.getItem(key);
    }

    override setItem(key: string, value: string): void {
      // A full disk rejects the write for a large value while still accepting
      // the small sync-version marker written straight afterwards — the exact
      // asymmetry that let stale prefs overwrite cloud data (#7833 review).
      if (rejectedWriteKeys.has(key)) throw new Error('QuotaExceededError');
      super.setItem(key, value);
      if (key === 'wm-cloud-sync-state') stateHistory.push(value);
    }
  }
  const storage = new TestStorage();
  const documentListeners = new Map<string, Array<() => void>>();
  const windowListeners = new Map<string, Array<() => void>>();
  const documentStub = {
    visibilityState: 'visible',
    addEventListener(type: string, listener: () => void) {
      const listeners = documentListeners.get(type) ?? [];
      listeners.push(listener);
      documentListeners.set(type, listeners);
    },
    body: {
      appendChild(element: { dismissForTest?: () => void }) {
        element.dismissForTest?.();
      },
    },
    createElement() {
      let clickListener: ((event: unknown) => void) | null = null;
      return {
        addEventListener(type: string, listener: (event: unknown) => void) {
          if (type === 'click') clickListener = listener;
        },
        className: '',
        dismissForTest() {
          clickListener?.({
            target: {
              closest: () => ({ getAttribute: () => 'dismiss' }),
            },
          });
        },
        innerHTML: '',
        remove() {},
      };
    },
    querySelector() {
      return null;
    },
  };

  Object.assign(globalThis, {
    __cloudPrefsToken: 'test-token',
    CustomEvent: class TestCustomEvent {
      detail: unknown;
      type: string;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    Storage: TestStorage,
    document: documentStub,
    localStorage: storage,
    window: {
      addEventListener(type: string, listener: () => void) {
        const listeners = windowListeners.get(type) ?? [];
        listeners.push(listener);
        windowListeners.set(type, listeners);
      },
      dispatchEvent(event: { detail?: unknown; type?: string }) {
        const type = event.type ?? '';
        events.push({ type, detail: event.detail });
        for (const listener of windowListeners.get(type) ?? []) listener();
        return true;
      },
    },
  });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { onLine: true },
  });

  interface ServerRow {
    data: Record<string, string>;
    schemaVersion: number;
    syncVersion: number;
  }
  const rows = new Map<string, ServerRow>();
  const acceptedSchemaVersionsByToken: Record<string, number[]> = {};
  let postCount = 0;
  let conflictCount = 0;
  let pendingHold: {
    releasePromise: Promise<void>;
    resolveRelease: () => void;
    resolveStarted: () => void;
  } | null = null;
  let timeoutNextRequest = false;
  let failNextGet = false;
  let failNextGetTemporarily = false;
  let rejectNextGetUnauthorized = false;
  let inheritedOnFirstRow: Record<string, string> = {};
  let captureSignInRetryTimer = false;
  let pendingSignInRetry: (() => void) | null = null;
  let pendingGetHold: {
    releasePromise: Promise<void>;
    resolveRelease: () => void;
    resolveStarted: () => void;
  } | null = null;

  const timers: Array<ReturnType<typeof setTimeout>> = [];
  globalThis.setTimeout = ((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
    if (captureSignInRetryTimer && (delay ?? 0) >= 1000) {
      captureSignInRetryTimer = false;
      pendingSignInRetry = () => {
        if (typeof callback === 'function') callback(...args);
      };
      return 987_654 as unknown as ReturnType<typeof setTimeout>;
    }
    const timer = originalSetTimeout(callback, delay, ...args);
    timers.push(timer);
    return timer;
  }) as typeof setTimeout;

  AbortSignal.timeout = ((_delay: number) => {
    const controller = new AbortController();
    if (timeoutNextRequest) {
      timeoutNextRequest = false;
      queueMicrotask(() => {
        controller.abort(new DOMException('cloud prefs request timed out', 'TimeoutError'));
      });
    }
    return controller.signal;
  }) as typeof AbortSignal.timeout;

  globalThis.fetch = async (_input, init = {}) => {
    const method = init.method ?? 'GET';
    const authorization = new Headers(init.headers).get('Authorization') ?? '';
    const token = rowOfBearer(authorization.replace(/^Bearer\s+/, '')) || 'anonymous';
    const row = rows.get(token) ?? { data: {}, schemaVersion: 2, syncVersion: 0 };
    if (method === 'GET') {
      if (failNextGet) {
        failNextGet = false;
        return Response.json({ error: 'PREFS_READ_FAILED' }, { status: 500 });
      }
      if (rejectNextGetUnauthorized) {
        rejectNextGetUnauthorized = false;
        return Response.json({ error: 'UNAUTHENTICATED' }, { status: 401 });
      }
      if (failNextGetTemporarily) {
        failNextGetTemporarily = false;
        captureSignInRetryTimer = true;
        return Response.json(
          { error: 'SERVICE_UNAVAILABLE' },
          { status: 503, headers: { 'Retry-After': '1' } },
        );
      }
      const held = pendingGetHold;
      if (held) {
        pendingGetHold = null;
        held.resolveStarted();
        await held.releasePromise;
      }
      return Response.json({
        data: row.data,
        schemaVersion: row.schemaVersion,
        syncVersion: row.syncVersion,
      });
    }

    postCount += 1;
    const body = JSON.parse(String(init.body));

    const held = pendingHold;
    if (held) {
      pendingHold = null;
      held.resolveStarted();
      await held.releasePromise;
    }

    await new Promise<void>((resolveDelay, rejectDelay) => {
      const timer = originalSetTimeout(resolveDelay, 5);
      const signal = init.signal;
      signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        rejectDelay(signal.reason);
      }, { once: true });
    });

    if (body.expectedSyncVersion !== row.syncVersion) {
      conflictCount += 1;
      return Response.json(
        { error: 'CONFLICT', actualSyncVersion: row.syncVersion },
        { status: 409 },
      );
    }

    const accepted = { ...(body.data as Record<string, string>) };
    if (row.syncVersion === 0) {
      Object.assign(accepted, inheritedOnFirstRow);
    }
    const nextRow = {
      data: accepted,
      schemaVersion: body.schemaVersion as number,
      syncVersion: row.syncVersion + 1,
    };
    const acceptedVersions = acceptedSchemaVersionsByToken[token] ?? [];
    acceptedVersions.push(nextRow.schemaVersion);
    acceptedSchemaVersionsByToken[token] = acceptedVersions;
    rows.set(token, nextRow);
    return Response.json({ syncVersion: nextRow.syncVersion });
  };

  const controls: HarnessControls = {
    dispatchHidden: () => {
      documentStub.visibilityState = 'hidden';
      for (const listener of documentListeners.get('visibilitychange') ?? []) listener();
    },
    events,
    rejectWritesTo: (key: string) => { rejectedWriteKeys.add(key); },
    allowWritesTo: (key: string) => { rejectedWriteKeys.delete(key); },
    rejectReadsOf: (key: string) => { rejectedReadKeys.add(key); },
    failNextGet: () => { failNextGet = true; },
    failNextGetTemporarily: () => {
      failNextGetTemporarily = true;
    },
    rejectNextGetUnauthorized: () => {
      rejectNextGetUnauthorized = true;
    },
    inheritOnFirstRow: (data) => {
      inheritedOnFirstRow = { ...data };
    },
    fireSignInRetry: () => {
      const retry = pendingSignInRetry;
      pendingSignInRetry = null;
      if (!retry) throw new Error('no sign-in retry is pending');
      retry();
    },
    holdNextGet: () => {
      let resolveRelease!: () => void;
      let resolveStarted!: () => void;
      const releasePromise = new Promise<void>((resolveReleasePromise) => {
        resolveRelease = resolveReleasePromise;
      });
      const started = new Promise<void>((resolveStartedPromise) => {
        resolveStarted = resolveStartedPromise;
      });
      pendingGetHold = { releasePromise, resolveRelease, resolveStarted };
      return { release: resolveRelease, started };
    },
    holdNextToken: () => {
      let resolveRelease!: () => void;
      let resolveStarted!: () => void;
      const releasePromise = new Promise<void>((resolveReleasePromise) => {
        resolveRelease = resolveReleasePromise;
      });
      const started = new Promise<void>((resolveStartedPromise) => {
        resolveStarted = resolveStartedPromise;
      });
      Object.assign(globalThis, {
        __cloudPrefsTokenHold: { releasePromise, resolveStarted },
      });
      return { release: resolveRelease, started };
    },
    holdNextPost: () => {
      let resolveRelease!: () => void;
      let resolveStarted!: () => void;
      const releasePromise = new Promise<void>((resolveReleasePromise) => {
        resolveRelease = resolveReleasePromise;
      });
      const started = new Promise<void>((resolveStartedPromise) => {
        resolveStarted = resolveStartedPromise;
      });
      pendingHold = { releasePromise, resolveRelease, resolveStarted };
      return { release: resolveRelease, started };
    },
    seedRow: (token, data, syncVersion, schemaVersion = 2) => {
      rows.set(token, { data: { ...data }, schemaVersion, syncVersion });
    },
    setToken: (token) => {
      Object.assign(globalThis, { __cloudPrefsToken: token });
    },
    stateHistory,
    timeoutNextRequest: () => {
      timeoutNextRequest = true;
    },
  };

  try {
    const cloudPrefs = await loadCloudPrefsModule(options);
    await invoke(cloudPrefs, controls);
    // Rejections simulate a condition during the RUN, not during measurement —
    // the result assembly below reads the same keys directly and would throw.
    rejectedReadKeys.clear();
    rejectedWriteKeys.clear();
    const activeToken = String(Reflect.get(globalThis, '__cloudPrefsToken'));
    const activeRow = rows.get(activeToken) ?? { data: {}, schemaVersion: 2, syncVersion: 0 };
    return {
      acceptedDataByToken: Object.fromEntries(
        [...rows].map(([token, row]) => [token, { ...row.data }]),
      ),
      acceptedSchemaVersionsByToken: Object.fromEntries(
        Object.entries(acceptedSchemaVersionsByToken).map(([token, versions]) => [token, [...versions]]),
      ),
      conflictCount,
      localSyncVersion: Number(localStorage.getItem('wm-cloud-sync-version') ?? 0),
      localSchemaVersion: Number(localStorage.getItem('wm-cloud-prefs-local-schema-version') ?? 0),
      postCount,
      serverSyncVersion: activeRow.syncVersion,
      state: localStorage.getItem('wm-cloud-sync-state'),
      stateHistory: [...stateHistory],
    };
  } finally {
    Reflect.deleteProperty(globalThis, '__cloudPrefsTokenHold');
    // A queued upload must not fire into the next test's storage and server.
    for (const timer of timers) clearTimeout(timer);
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
    AbortSignal.timeout = originalAbortSignalTimeout;
    Object.assign(globalThis, originals);
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
    if (originalCloudPrefsToken) {
      Object.defineProperty(globalThis, '__cloudPrefsToken', originalCloudPrefsToken);
    } else {
      Reflect.deleteProperty(globalThis, '__cloudPrefsToken');
    }
  }
}

describe('cloud preference write serialization', () => {
  it('restores a persisted dirty marker before reconciling cloud preferences after reload', async () => {
    await runHarness(async (cloudPrefs, controls) => {
      // A fresh module starts with no in-memory dirty keys. These values are
      // what the previous page left behind before its upload could finish.
      localStorage.setItem('wm-cloud-sync-version', '1');
      localStorage.setItem('wm-market-watchlist-v1', '["LOCAL"]');
      localStorage.setItem('wm-cloud-prefs-dirty-keys', JSON.stringify({
        userId: 'user-1',
        keys: ['wm-market-watchlist-v1'],
      }));
      controls.seedRow('test-token', {
        'wm-market-watchlist-v1': '["CLOUD"]',
        'worldmonitor-theme': 'light',
      }, 2);

      try {
        await cloudPrefs.onSignIn('user-1', 'full');

        assert.equal(localStorage.getItem('wm-market-watchlist-v1'), '["LOCAL"]');
        assert.equal(localStorage.getItem('worldmonitor-theme'), 'light');
      } finally {
        // Clear the scheduled upload while this harness still owns the globals.
        await cloudPrefs.syncNow();
      }
    });
  });

  it('normalizes legacy webcam data on upload without changing other preferences', async () => {
    const result = await runHarness(async (cloudPrefs) => {
      localStorage.setItem('wm-pinned-webcams', '[null,{}]');
      localStorage.setItem('wm-market-watchlist-v1', 'unchanged');
      await cloudPrefs.syncNow();
    });
    assert.equal(result.acceptedDataByToken['test-token']['wm-pinned-webcams'], '[]');
    assert.equal(result.acceptedDataByToken['test-token']['wm-market-watchlist-v1'], 'unchanged');
  });

  it('normalizes legacy cloud webcam data before restoring local storage', async () => {
    await runHarness(async (cloudPrefs, controls) => {
      controls.seedRow('test-token', { 'wm-pinned-webcams': '[null,{}]', 'wm-market-watchlist-v1': 'unchanged' }, 1);
      await cloudPrefs.onSignIn('user-1', 'full');
      assert.equal(localStorage.getItem('wm-pinned-webcams'), '[]');
      assert.equal(localStorage.getItem('wm-market-watchlist-v1'), 'unchanged');
    });
  });

  it('normalizes a legacy webcam blob carried through a conflict retry', async () => {
    const result = await runHarness(async (cloudPrefs, controls) => {
      controls.seedRow('test-token', { 'wm-pinned-webcams': '[null,{}]', 'wm-market-watchlist-v1': 'unchanged' }, 10);
      await cloudPrefs.syncNow();
      assert.equal(localStorage.getItem('wm-pinned-webcams'), '[]');
    });
    assert.equal(result.conflictCount, 1);
    assert.equal(result.acceptedDataByToken['test-token']['wm-pinned-webcams'], '[]');
    assert.equal(result.acceptedDataByToken['test-token']['wm-market-watchlist-v1'], 'unchanged');
  });

  it('coalesces overlapping uploads instead of racing stale sync versions', async () => {
    const result = await runHarness(async (cloudPrefs) => {
      await Promise.all(Array.from({ length: 6 }, () => cloudPrefs.syncNow()));
    });

    assert.equal(result.conflictCount, 0);
    assert.equal(result.postCount, 1);
    assert.equal(result.localSyncVersion, result.serverSyncVersion);
    assert.equal(result.state, 'synced');
  });

  it('replays once when a preference changes after the active snapshot', async () => {
    const result = await runHarness(async (cloudPrefs) => {
      // Signed in: once the version is nonzero, only its owner's token may
      // write, and an upload with no signed-in account has no owner (SM-015).
      await cloudPrefs.onSignIn('user-1', 'full');
      cloudPrefs.install('full');
      const sync = cloudPrefs.syncNow();
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 1));
      localStorage.setItem('wm-market-watchlist-v1', 'changed-mid-flight');
      await Promise.all([sync, cloudPrefs.syncNow()]);
    });

    assert.equal(result.conflictCount, 0);
    // One sign-in post, then the snapshot upload and its single replay.
    assert.equal(result.postCount, 3);
    assert.equal(result.localSyncVersion, result.serverSyncVersion);
    assert.equal(result.state, 'synced');
  });

  it('serializes sign-in reconciliation with startup preference uploads', async () => {
    const result = await runHarness(async (cloudPrefs) => {
      await Promise.all([
        cloudPrefs.onSignIn('user-1', 'full'),
        ...Array.from({ length: 5 }, () => cloudPrefs.syncNow()),
      ]);
    });

    assert.equal(result.conflictCount, 0);
    assert.equal(result.postCount, 2);
    assert.equal(result.localSyncVersion, result.serverSyncVersion);
    assert.equal(result.state, 'synced');
  });

  it('serializes a sign-out keepalive before a rapid re-sign-in', async () => {
    const result = await runHarness(async (cloudPrefs) => {
      await cloudPrefs.onSignIn('user-1', 'full');
      cloudPrefs.install('full');
      localStorage.setItem('wm-market-watchlist-v1', 'save-before-sign-out');
      cloudPrefs.onSignOut();
      await cloudPrefs.onSignIn('user-1', 'full');
    });

    assert.equal(result.conflictCount, 0);
    assert.equal(result.postCount, 2);
    assert.equal(result.localSyncVersion, result.serverSyncVersion);
    assert.equal(result.state, 'synced');
  });

  it('preserves German, Brazil, country coverage and publisher choices made after startup when sign-in uploads an older local profile', async () => {
    const result = await runHarness(async (cloudPrefs) => {
      localStorage.setItem('wm-cloud-prefs-local-schema-version', '9');
      localStorage.setItem('worldmonitor-german-rss-sources-v1', 'done');
      // Startup already applied the locale default; the user then enabled both.
      localStorage.setItem('worldmonitor-brazil-optin-v1', 'done');
      localStorage.setItem('worldmonitor-country-coverage-optin-v1', 'done');
      localStorage.setItem('worldmonitor-publisher-direct-optin-v1', 'done');
      localStorage.setItem('worldmonitor-disabled-feeds', '["user-choice"]');
      await cloudPrefs.onSignIn('user-1', 'full');
    });
    assert.equal(result.localSchemaVersion, 13);
    assert.equal(result.acceptedDataByToken['test-token']['worldmonitor-disabled-feeds'], '["user-choice"]');
  });

  it('still migrates old incoming cloud settings after the local German, Brazil, country coverage and publisher migrations', async () => {
    const result = await runHarness(async (cloudPrefs, controls) => {
      localStorage.setItem('wm-cloud-prefs-local-schema-version', '9');
      localStorage.setItem('worldmonitor-german-rss-sources-v1', 'done');
      localStorage.setItem('worldmonitor-brazil-optin-v1', 'done');
      localStorage.setItem('worldmonitor-country-coverage-optin-v1', 'done');
      localStorage.setItem('worldmonitor-publisher-direct-optin-v1', 'done');
      controls.seedRow('test-token', { 'worldmonitor-disabled-feeds': '["cloud-choice"]' }, 3, 9);
      await cloudPrefs.onSignIn('user-1', 'full');
      cloudPrefs.install('full');
      await cloudPrefs.syncNow();
    });
    assert.equal(result.localSchemaVersion, 13);
    assert.deepEqual(JSON.parse(result.acceptedDataByToken['test-token']['worldmonitor-disabled-feeds']), ['cloud-choice', 'Deutschlandfunk', 'ZDFheute', 'Guardian Brazil', 'Brazil Reports', 'G1 Política', 'Agência Brasil', 'RTÉ News', 'ORF.at', 'ProPublica', 'Le Figaro']);
  });

  it('migrates the local blob before a sign-out keepalive upload', async () => {
    const result = await runHarness(async (cloudPrefs) => {
      await cloudPrefs.onSignIn('user-1', 'full');
      cloudPrefs.install('full');
      localStorage.setItem('wm-cloud-prefs-local-schema-version', '4');
      localStorage.setItem('worldmonitor-disabled-feeds', '["user-choice"]');
      localStorage.setItem('wm-market-watchlist-v1', 'save-before-sign-out');
      cloudPrefs.onSignOut();
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
    });

    assert.equal(result.localSchemaVersion, 13);
    assert.deepEqual(result.acceptedSchemaVersionsByToken['test-token'], [13, 13]);
    const disabled = JSON.parse(result.acceptedDataByToken['test-token']['worldmonitor-disabled-feeds']) as string[];
    assert.ok(disabled.includes('user-choice'));
    assert.ok(disabled.includes('Guardian Pacific'));
  });

  it('preserves edits made for a new account while its sign-in waits in the queue', async () => {
    const result = await runHarness(async (cloudPrefs, controls) => {
      controls.setToken('user-a-token');
      await cloudPrefs.onSignIn('user-a', 'full');
      cloudPrefs.install('full');

      localStorage.setItem('wm-market-watchlist-v1', 'user-a-edit');
      const heldPost = controls.holdNextPost();
      const userAUpload = cloudPrefs.syncNow();
      await heldPost.started;

      cloudPrefs.onSignOut();
      controls.seedRow('user-b-token', {
        'wm-market-watchlist-v1': 'user-b-cloud',
      }, 1);
      controls.setToken('user-b-token');
      const userBSignIn = cloudPrefs.onSignIn('user-b', 'full');
      localStorage.setItem('wm-market-watchlist-v1', 'user-b-edit');

      heldPost.release();
      await Promise.all([userAUpload, userBSignIn]);
      await cloudPrefs.syncNow();
    });

    assert.equal(result.conflictCount, 0);
    assert.equal(
      result.acceptedDataByToken['user-b-token']?.['wm-market-watchlist-v1'],
      'user-b-edit',
    );
    assert.equal(result.localSyncVersion, result.serverSyncVersion);
    assert.equal(result.state, 'synced');
  });

  it('does not report synced between an observable flush and its queued newer upload', async () => {
    const result = await runHarness(async (cloudPrefs, controls) => {
      await cloudPrefs.onSignIn('user-1', 'full');
      cloudPrefs.install('full');

      localStorage.setItem('wm-market-watchlist-v1', 'first-hidden-edit');
      const heldFlush = controls.holdNextPost();
      controls.dispatchHidden();
      await heldFlush.started;

      localStorage.setItem('wm-market-watchlist-v1', 'second-hidden-edit');
      const transitionStart = controls.stateHistory.length;
      controls.dispatchHidden();
      heldFlush.release();
      await cloudPrefs.syncNow();

      assert.deepEqual(
        controls.stateHistory.slice(transitionStart),
        ['pending', 'syncing', 'synced'],
      );
    });

    assert.equal(result.conflictCount, 0);
    assert.equal(result.postCount, 3);
    assert.equal(result.localSyncVersion, result.serverSyncVersion);
    assert.equal(result.state, 'synced');
  });

  it('releases the serialized writer after a timed-out request', async () => {
    const result = await runHarness(async (cloudPrefs, controls) => {
      controls.timeoutNextRequest();
      await cloudPrefs.syncNow();
      assert.equal(cloudPrefs.getSyncState(), 'pending');

      await cloudPrefs.syncNow();
      assert.equal(cloudPrefs.getSyncState(), 'synced');
      cloudPrefs.onSignOut();
    });

    assert.equal(result.conflictCount, 0);
    assert.equal(result.postCount, 2);
    assert.equal(result.serverSyncVersion, 1);
  });

  it('keeps a sign-in retry pending after its timer fires until the request settles', async () => {
    await runHarness(async (cloudPrefs, controls) => {
      controls.seedRow('test-token', {}, 1, 7);
      controls.failNextGetTemporarily();

      await cloudPrefs.onSignIn('user-1', 'full', { handoffGeneration: 41 });
      assert.equal(cloudPrefs.hasPendingCloudPrefsRetry(), true);

      const heldGet = controls.holdNextGet();
      controls.fireSignInRetry();
      await heldGet.started;
      assert.equal(
        cloudPrefs.hasPendingCloudPrefsRetry(),
        true,
        'firing the timer must not expose an idle gap while the retry fetch is unresolved',
      );
      assert.equal(
        controls.events.filter((event) => event.type === cloudPrefs.CLOUD_PREFS_SIGN_IN_TERMINAL_EVENT).length,
        0,
      );

      heldGet.release();
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
      assert.equal(cloudPrefs.hasPendingCloudPrefsRetry(), false);
      const terminalEvents = controls.events.filter(
        (event) => event.type === cloudPrefs.CLOUD_PREFS_SIGN_IN_TERMINAL_EVENT,
      );
      assert.deepEqual(terminalEvents.map((event) => event.detail), [{
        accountId: 'user-1',
        authGeneration: 1,
        handoffGeneration: 41,
        origin: 'sign-in',
        outcome: 'synced',
      }]);
    });
  });

  it('emits a scoped terminal event even when cloud apply changes no keys', async () => {
    await runHarness(async (cloudPrefs, controls) => {
      controls.seedRow('test-token', {}, 1, 7);
      await cloudPrefs.onSignIn('user-1', 'full', { handoffGeneration: 73 });

      assert.equal(
        controls.events.filter((event) => event.type === cloudPrefs.CLOUD_PREFS_APPLIED_EVENT).length,
        0,
        'unchanged apply has no generic change event',
      );
      const terminal = controls.events.find(
        (event) => event.type === cloudPrefs.CLOUD_PREFS_SIGN_IN_TERMINAL_EVENT,
      );
      assert.deepEqual(terminal?.detail, {
        accountId: 'user-1',
        authGeneration: 1,
        handoffGeneration: 73,
        origin: 'sign-in',
        outcome: 'synced',
      });
    });
  });

  it('adopts an account-wide choice the server copied into a new variant row before the sign-in reports done', async () => {
    await runHarness(async (cloudPrefs, controls) => {
      // Another variant's row already holds the analytics opt-out. This origin
      // has no row yet, so its first upload omits the key and the server fills
      // it in; the browser must end up with the same value.
      controls.inheritOnFirstRow({ 'wm-analytics-opt-out': '1' });
      await cloudPrefs.onSignIn('user-1', 'tech', { handoffGeneration: 5 });

      assert.equal(localStorage.getItem('wm-analytics-opt-out'), '1');
      const applied = controls.events.findIndex((event) => event.type === cloudPrefs.CLOUD_PREFS_APPLIED_EVENT
        && (event.detail as { keys: string[] }).keys.includes('wm-analytics-opt-out'));
      const terminal = controls.events.findIndex((event) => event.type === cloudPrefs.CLOUD_PREFS_SIGN_IN_TERMINAL_EVENT);
      assert.ok(applied >= 0, 'the adopted key is announced');
      assert.ok(applied < terminal, 'the choice lands before the sign-in terminal event');
    });
  });

  it('replaces a leftover local choice from another account with the account\'s own on a new variant row', async () => {
    await runHarness(async (cloudPrefs, controls) => {
      // The previous user of this browser opted back in; this account opted out.
      localStorage.setItem('wm-analytics-opt-out', '0');
      controls.inheritOnFirstRow({ 'wm-analytics-opt-out': '1' });
      await cloudPrefs.onSignIn('user-1', 'tech', { handoffGeneration: 8 });
      assert.equal(localStorage.getItem('wm-analytics-opt-out'), '1');
    });
  });

  it('still adopts the inherited choice when reading the new row back fails once', async () => {
    await runHarness(async (cloudPrefs, controls) => {
      controls.inheritOnFirstRow({ 'wm-analytics-opt-out': '1' });
      const held = controls.holdNextPost();
      void cloudPrefs.onSignIn('user-1', 'tech', { handoffGeneration: 7 });
      await held.started;
      // The read-back after the row-creating upload answers 503 once.
      controls.failNextGetTemporarily();
      held.release();
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
      assert.equal(cloudPrefs.hasPendingCloudPrefsRetry(), true);

      controls.fireSignInRetry();
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
      assert.equal(localStorage.getItem('wm-analytics-opt-out'), '1');
    });
  });

  it('does not report a new variant row synced when reading it back is refused, and adopts on the next sign-in', async () => {
    await runHarness(async (cloudPrefs, controls) => {
      controls.inheritOnFirstRow({ 'wm-analytics-opt-out': '1' });
      const held = controls.holdNextPost();
      const signIn = cloudPrefs.onSignIn('user-1', 'tech', { handoffGeneration: 9 });
      await held.started;
      // The read-back after the row-creating upload answers 401.
      controls.rejectNextGetUnauthorized();
      held.release();
      await signIn;

      assert.equal(localStorage.getItem('wm-analytics-opt-out'), null);
      assert.equal(Number(localStorage.getItem('wm-cloud-sync-version') ?? 0), 0, 'local stays behind the new row');
      const terminal = controls.events.filter((event) => event.type === cloudPrefs.CLOUD_PREFS_SIGN_IN_TERMINAL_EVENT).at(-1);
      assert.equal((terminal?.detail as { outcome: string }).outcome, 'error');

      await cloudPrefs.onSignIn('user-1', 'tech', { handoffGeneration: 10 });
      assert.equal(localStorage.getItem('wm-analytics-opt-out'), '1');
    });
  });

  it('does not report a new variant row synced when the browser refuses the inherited choice', async () => {
    await runHarness(async (cloudPrefs, controls) => {
      controls.inheritOnFirstRow({ 'wm-analytics-opt-out': '1' });
      controls.rejectWritesTo('wm-analytics-opt-out');
      await cloudPrefs.onSignIn('user-1', 'tech', { handoffGeneration: 11 });

      assert.equal(localStorage.getItem('wm-analytics-opt-out'), null);
      assert.equal(Number(localStorage.getItem('wm-cloud-sync-version') ?? 0), 0, 'local stays behind the new row');
      const terminal = controls.events.filter((event) => event.type === cloudPrefs.CLOUD_PREFS_SIGN_IN_TERMINAL_EVENT).at(-1);
      assert.equal((terminal?.detail as { outcome: string }).outcome, 'error');
    });
  });

  it('keeps a local account-wide choice the user changed while the first upload was in flight', async () => {
    await runHarness(async (cloudPrefs, controls) => {
      controls.inheritOnFirstRow({ 'wm-analytics-opt-out': '1' });
      cloudPrefs.install('tech');
      const held = controls.holdNextPost();
      const signIn = cloudPrefs.onSignIn('user-1', 'tech', { handoffGeneration: 6 });
      await held.started;
      localStorage.setItem('wm-analytics-opt-out', '0');
      held.release();
      await signIn;

      assert.equal(localStorage.getItem('wm-analytics-opt-out'), '0');
    });
  });

  it('exposes reconciled preferences only for the current completed sign-in', async () => {
    await runHarness(async (cloudPrefs, controls) => {
      const held = controls.holdNextPost();
      const signIn = cloudPrefs.onSignIn('user-1', 'full', { handoffGeneration: 88 });
      await held.started;
      assert.equal(cloudPrefs.cloudPrefsReadyForAccount('user-1'), false);

      held.release();
      await signIn;
      assert.equal(cloudPrefs.cloudPrefsReadyForAccount('user-1'), true);
      assert.equal(cloudPrefs.cloudPrefsReadyForAccount('another-user'), false);

      cloudPrefs.onSignOut();
      assert.equal(cloudPrefs.cloudPrefsReadyForAccount('user-1'), false);
    });
  });

  it('exposes recovered watchlist preferences after a successful manual sync', async () => {
    const result = await runHarness(async (cloudPrefs, controls) => {
      controls.seedRow('test-token', { 'wm-market-catalog-selection-v1': '["NVDA"]' }, 4);
      controls.failNextGet();
      await cloudPrefs.onSignIn('user-1', 'full');
      assert.equal(cloudPrefs.getSyncState(), 'error');
      assert.equal(cloudPrefs.cloudPrefsReadyForAccount('user-1'), false);

      controls.failNextGet();
      await cloudPrefs.syncNow();
      assert.equal(cloudPrefs.cloudPrefsReadyForAccount('user-1'), false);

      await cloudPrefs.syncNow();
      assert.equal(localStorage.getItem('wm-market-catalog-selection-v1'), '["NVDA"]');
      assert.equal(cloudPrefs.cloudPrefsReadyForAccount('user-1'), true);
    });
    assert.equal(result.conflictCount, 2);
  });

  for (const enabled of [true, false]) {
    it(`keeps an unowned device watchlist out of the account with cloud sync ${enabled ? 'on' : 'off'}`, async () => {
      const catalog = '["MSFT"]';
      const entries = '[{"symbol":"PLTR"}]';
      const result = await runHarness(async (cloudPrefs) => {
        localStorage.setItem('wm-market-catalog-selection-v1', catalog);
        localStorage.setItem('wm-market-watchlist-v1', entries);

        await cloudPrefs.onSignIn('user-1', 'full');
        assert.equal(localStorage.getItem('wm-market-catalog-selection-v1'), null);
        assert.equal(localStorage.getItem('wm-market-watchlist-v1'), null);
        assert.deepEqual(JSON.parse(localStorage.getItem('wm-market-device-watchlist-v1')!), { catalog, entries });
        assert.equal(cloudPrefs.cloudPrefsReadyForAccount('user-1'), true);
      }, { enabled });
      assert.equal(result.acceptedDataByToken['test-token']?.['wm-market-catalog-selection-v1'], undefined);
      assert.equal(result.acceptedDataByToken['test-token']?.['wm-market-watchlist-v1'], undefined);
    });

    it(`keeps each account's watchlist separate with cloud sync ${enabled ? 'on' : 'off'}`, async () => {
      const result = await runHarness(async (cloudPrefs, controls) => {
        const catalog = 'wm-market-catalog-selection-v1';
        const custom = 'wm-market-watchlist-v1';
        controls.setToken('a-token');
        await cloudPrefs.onSignIn('user-a', 'full');
        localStorage.setItem(catalog, '["MSFT"]');
        localStorage.setItem(custom, '[{"symbol":"PLTR"}]');
        await cloudPrefs.syncNow();
        cloudPrefs.onSignOut();
        await cloudPrefs.onSignIn('user-a', 'full');
        assert.equal(localStorage.getItem(catalog), '["MSFT"]');
        assert.equal(localStorage.getItem(custom), '[{"symbol":"PLTR"}]');

        controls.setToken('b-token');
        await cloudPrefs.onSignIn('user-b', 'full');
        assert.equal(localStorage.getItem(catalog), null);
        assert.equal(localStorage.getItem(custom), null);
        assert.equal(cloudPrefs.cloudPrefsReadyForAccount('user-b'), true);

        // Without cloud sync the device keeps A's picks for A's return.
        controls.setToken('a-token');
        await cloudPrefs.onSignIn('user-a', 'full');
        assert.equal(localStorage.getItem(catalog), '["MSFT"]');
        assert.equal(localStorage.getItem(custom), '[{"symbol":"PLTR"}]');
        assert.equal(localStorage.getItem('wm-market-account-watchlists-v1'), null);
      }, { enabled });
      assert.equal(result.acceptedDataByToken['b-token']?.['wm-market-catalog-selection-v1'], undefined);
      assert.equal(result.acceptedDataByToken['b-token']?.['wm-market-watchlist-v1'], undefined);
    });
  }

  it("lets the cloud row decide a watchlist marker left while another account signed in last", async () => {
    const key = 'wm-market-watchlist-v1';
    const result = await runHarness(async (cloudPrefs, controls) => {
      controls.seedRow('b-token', { [key]: '[{"symbol":"MSFT"}]' }, 3);
      localStorage.setItem('wm-last-signed-in-as', 'user-a');
      localStorage.setItem('wm-cloud-prefs-dirty-keys', JSON.stringify({ userId: 'user-b', keys: [key] }));
      // A's picks, with a marker a stale tab of B's account persisted.
      localStorage.setItem(key, '[{"symbol":"PLTR"}]');
      controls.setToken('b-token');
      await cloudPrefs.onSignIn('user-b', 'full');
      assert.equal(localStorage.getItem(key), '[{"symbol":"MSFT"}]');
      await cloudPrefs.syncNow();
    });
    assert.equal(result.acceptedDataByToken['b-token']?.[key], '[{"symbol":"MSFT"}]');
  });

  it('lets the cloud row decide a watchlist marker held in memory after another tab replaced the stored marker', async () => {
    const key = 'wm-market-watchlist-v1';
    const result = await runHarness(async (cloudPrefs, controls) => {
      controls.seedRow('b-token', { [key]: '[{"symbol":"MSFT"}]' }, 3);
      localStorage.setItem('wm-last-signed-in-as', 'user-a');
      localStorage.setItem('wm-cloud-prefs-dirty-keys', JSON.stringify({ userId: 'user-b', keys: [key] }));
      localStorage.setItem(key, '[{"symbol":"PLTR"}]');
      controls.setToken('b-token');
      // B's sign-in claims the marker, then a stale tab of A's account
      // replaces the stored marker record before the sign-in runs.
      cloudPrefs.prepareSignInDirtyKeyOwnership('user-b');
      localStorage.setItem('wm-cloud-prefs-dirty-keys', JSON.stringify({ userId: 'user-a', keys: ['worldmonitor-monitors'] }));
      await cloudPrefs.onSignIn('user-b', 'full');
      assert.equal(localStorage.getItem(key), '[{"symbol":"MSFT"}]');
      await cloudPrefs.syncNow();
    });
    assert.equal(result.acceptedDataByToken['b-token']?.[key], '[{"symbol":"MSFT"}]');
  });

  it("keeps both accounts' watchlists when a switch without cloud sync stops part way", async () => {
    await runHarness(async (cloudPrefs, controls) => {
      const catalog = 'wm-market-catalog-selection-v1';
      const custom = 'wm-market-watchlist-v1';
      await cloudPrefs.onSignIn('user-b', 'full');
      localStorage.setItem(catalog, '["NVDA"]');
      localStorage.setItem(custom, '[{"symbol":"TSLA"}]');
      await cloudPrefs.onSignIn('user-a', 'full');
      localStorage.setItem(catalog, '["MSFT"]');
      localStorage.setItem(custom, '[{"symbol":"PLTR"}]');

      // Restoring B's catalog lands, then the custom list write fails.
      controls.rejectWritesTo(custom);
      await cloudPrefs.onSignIn('user-b', 'full');
      assert.equal(localStorage.getItem('wm-last-signed-in-as'), 'user-a');
      controls.allowWritesTo(custom);

      await cloudPrefs.onSignIn('user-b', 'full');
      assert.equal(localStorage.getItem(catalog), '["NVDA"]');
      assert.equal(localStorage.getItem(custom), '[{"symbol":"TSLA"}]');
      await cloudPrefs.onSignIn('user-a', 'full');
      assert.equal(localStorage.getItem(catalog), '["MSFT"]');
      assert.equal(localStorage.getItem(custom), '[{"symbol":"PLTR"}]');
    }, { enabled: false });
  });

  it('restores the stored account\'s watchlist when it signs back in after a switch stopped part way', async () => {
    await runHarness(async (cloudPrefs, controls) => {
      const catalog = 'wm-market-catalog-selection-v1';
      const custom = 'wm-market-watchlist-v1';
      await cloudPrefs.onSignIn('user-b', 'full');
      localStorage.setItem(catalog, '["NVDA"]');
      localStorage.setItem(custom, '[{"symbol":"TSLA"}]');
      await cloudPrefs.onSignIn('user-a', 'full');
      localStorage.setItem(catalog, '["MSFT"]');
      localStorage.setItem(custom, '[{"symbol":"PLTR"}]');

      controls.rejectWritesTo(custom);
      await cloudPrefs.onSignIn('user-b', 'full');
      controls.allowWritesTo(custom);

      await cloudPrefs.onSignIn('user-a', 'full');
      assert.equal(localStorage.getItem(catalog), '["MSFT"]');
      assert.equal(localStorage.getItem(custom), '[{"symbol":"PLTR"}]');
      await cloudPrefs.onSignIn('user-b', 'full');
      assert.equal(localStorage.getItem(catalog), '["NVDA"]');
      assert.equal(localStorage.getItem(custom), '[{"symbol":"TSLA"}]');
    }, { enabled: false });
  });

  it('keeps every other saved watchlist while a switch to a saved account is retried', async () => {
    await runHarness(async (cloudPrefs, controls) => {
      const catalog = 'wm-market-catalog-selection-v1';
      const custom = 'wm-market-watchlist-v1';
      const accounts = ['user-1', 'user-2', 'user-3', 'user-4', 'user-b'];
      for (const account of accounts) {
        await cloudPrefs.onSignIn(account, 'full');
        localStorage.setItem(catalog, JSON.stringify([account]));
        localStorage.setItem(custom, '[{"symbol":"TSLA"}]');
      }
      await cloudPrefs.onSignIn('user-a', 'full');
      localStorage.setItem(catalog, '["MSFT"]');
      localStorage.setItem(custom, '[{"symbol":"PLTR"}]');

      controls.rejectWritesTo(custom);
      await cloudPrefs.onSignIn('user-b', 'full');
      controls.allowWritesTo(custom);
      await cloudPrefs.onSignIn('user-b', 'full');
      assert.equal(localStorage.getItem(catalog), '["user-b"]');

      // Five saved accounts fit once the switch commits: A and users 1-4.
      for (const account of ['user-1', 'user-2', 'user-3', 'user-4', 'user-a']) {
        await cloudPrefs.onSignIn(account, 'full');
        assert.equal(localStorage.getItem(catalog), account === 'user-a' ? '["MSFT"]' : JSON.stringify([account]), account);
      }
    }, { enabled: false });
  });

  it('keeps watchlist readers waiting while a switch without cloud sync is unfinished', async () => {
    await runHarness(async (cloudPrefs, controls) => {
      const custom = 'wm-market-watchlist-v1';
      await cloudPrefs.onSignIn('user-b', 'full');
      localStorage.setItem(custom, '[{"symbol":"TSLA"}]');
      await cloudPrefs.onSignIn('user-a', 'full');
      localStorage.setItem(custom, '[{"symbol":"PLTR"}]');
      assert.equal(cloudPrefs.cloudPrefsReadyForAccount('user-a'), true);

      controls.rejectWritesTo(custom);
      await cloudPrefs.onSignIn('user-b', 'full');
      assert.equal(cloudPrefs.cloudPrefsReadyForAccount('user-a'), false);
      // Recovering A's picks fails too.
      await cloudPrefs.onSignIn('user-a', 'full');
      assert.equal(cloudPrefs.cloudPrefsReadyForAccount('user-a'), false);

      controls.allowWritesTo(custom);
      await cloudPrefs.onSignIn('user-a', 'full');
      assert.equal(cloudPrefs.cloudPrefsReadyForAccount('user-a'), true);
      assert.equal(localStorage.getItem(custom), '[{"symbol":"PLTR"}]');
    }, { enabled: false });
  });

  it('does not report a recovered account ready when clearing the unfinished switch fails', async () => {
    await runHarness(async (cloudPrefs, controls) => {
      const custom = 'wm-market-watchlist-v1';
      await cloudPrefs.onSignIn('user-b', 'full');
      localStorage.setItem(custom, '[{"symbol":"TSLA"}]');
      await cloudPrefs.onSignIn('user-a', 'full');
      localStorage.setItem(custom, '[{"symbol":"PLTR"}]');

      controls.rejectWritesTo(custom);
      await cloudPrefs.onSignIn('user-b', 'full');
      controls.allowWritesTo(custom);
      controls.rejectWritesTo('wm-market-account-watchlists-v1');
      controls.events.length = 0;
      await cloudPrefs.onSignIn('user-a', 'full');
      assert.equal(localStorage.getItem(custom), '[{"symbol":"PLTR"}]');
      assert.equal(cloudPrefs.cloudPrefsReadyForAccount('user-a'), false);
      assert.ok(!controls.events.some((event) => event.type === 'wm:cloud-prefs-ready'));
    }, { enabled: false });
  });

  it('ignores a late watchlist download after another tab changes the stored account', async () => {
    await runHarness(async (cloudPrefs, controls) => {
      const key = 'wm-market-catalog-selection-v1';
      controls.seedRow('a-token', { [key]: '["MSFT"]' }, 2);
      controls.seedRow('b-token', { [key]: '["NVDA"]' }, 2);
      controls.setToken('a-token');
      const held = controls.holdNextGet();
      const firstSignIn = cloudPrefs.onSignIn('user-a', 'full');
      await held.started;

      controls.setToken('b-token');
      const otherTab = await loadCloudPrefsModule();
      await otherTab.onSignIn('user-b', 'full');
      held.release();
      await firstSignIn;

      assert.equal(localStorage.getItem(key), '["NVDA"]');
      assert.equal(cloudPrefs.cloudPrefsReadyForAccount('user-a'), false);
      assert.equal(otherTab.cloudPrefsReadyForAccount('user-b'), true);
    });
  });

  it('releases the scoped handoff immediately when cloud sync is disabled', async () => {
    const result = await runHarness(async (cloudPrefs, controls) => {
      await cloudPrefs.onSignIn('user-1', 'full', { handoffGeneration: 89 });

      const terminal = controls.events.find(
        (event) => event.type === cloudPrefs.CLOUD_PREFS_SIGN_IN_TERMINAL_EVENT,
      );
      assert.deepEqual(terminal?.detail, {
        accountId: 'user-1',
        authGeneration: 0,
        handoffGeneration: 89,
        origin: 'sign-in',
        outcome: 'skipped',
      });
    }, { enabled: false });

    assert.equal(result.postCount, 0);
    assert.equal(result.state, null);
  });

  it('does not retain account A ownership for account B legacy cloud rows', async () => {
    await runHarness(async (cloudPrefs, controls) => {
      const sourceOwnership = 'worldmonitor-free-tier-source-ownership';
      const layerOwnership = 'worldmonitor-free-tier-layer-ownership';
      controls.seedRow('user-a-token', {
        [sourceOwnership]: '["source-a"]',
        [layerOwnership]: '["resilienceScore"]',
      }, 1, 7);
      controls.setToken('user-a-token');
      await cloudPrefs.onSignIn('user-a', 'full');
      assert.equal(localStorage.getItem(sourceOwnership), '["source-a"]');
      assert.equal(localStorage.getItem(layerOwnership), '["resilienceScore"]');

      cloudPrefs.onSignOut();
      controls.seedRow('user-b-token', { 'worldmonitor-theme': 'light' }, 1, 7);
      controls.setToken('user-b-token');
      await cloudPrefs.onSignIn('user-b', 'full');

      assert.equal(localStorage.getItem(sourceOwnership), null);
      assert.equal(localStorage.getItem(layerOwnership), null);
      assert.equal(localStorage.getItem('worldmonitor-theme'), 'light');
    });
  });
});

// #4746 - two same-user tabs share one KEY_DIRTY_KEYS entry. A faithful
// simulation needs each tab's install() patch to fire only for that tab's
// writes, so each tab gets its own Storage prototype over one shared backing
// map (a single shared prototype would stack both patches and make tab A
// observe tab B's writes, which real renderer isolation never does).
async function runTwoTabDirtyKeyHarness(
  drive: (
    tabA: Awaited<ReturnType<typeof loadCloudPrefsModule>>,
    tabB: Awaited<ReturnType<typeof loadCloudPrefsModule>>,
    readPersistedDirtyKeys: () => string[],
    withTabA: <T>(fn: () => Promise<T>) => Promise<T>,
    withTabB: <T>(fn: () => Promise<T>) => Promise<T>,
  ) => Promise<void>,
): Promise<void> {
  const backing = new Map<string, string>();
  const makeStorageClass = () => class SharedBackingStorage {
    get length(): number { return backing.size; }
    getItem(key: string): string | null { return backing.has(key) ? backing.get(key)! : null; }
    setItem(key: string, value: string): void { backing.set(key, String(value)); }
    removeItem(key: string): void { backing.delete(key); }
    clear(): void { backing.clear(); }
    key(index: number): string | null { return [...backing.keys()][index] ?? null; }
  };
  const StorageA = makeStorageClass();
  const StorageB = makeStorageClass();
  const storageA = new StorageA();
  const storageB = new StorageB();
  const documentListeners = new Map<string, Array<() => void>>();
  const originals = {
    CustomEvent: globalThis.CustomEvent,
    Storage: globalThis.Storage,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    window: globalThis.window,
  };
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const originalCloudPrefsToken = Object.getOwnPropertyDescriptor(globalThis, '__cloudPrefsToken');
  const originalFetch = globalThis.fetch;

  const installGlobals = (StorageClass: unknown, storageInstance: unknown): void => {
    Object.assign(globalThis, {
      __cloudPrefsToken: 'two-tab-token',
      CustomEvent: class TestCustomEvent {
        detail: unknown;
        type: string;
        constructor(type: string, init?: { detail?: unknown }) {
          this.type = type;
          this.detail = init?.detail;
        }
      },
      Storage: StorageClass,
      document: {
        visibilityState: 'visible',
        addEventListener(type: string, listener: () => void) {
          const arr = documentListeners.get(type) ?? [];
          arr.push(listener);
          documentListeners.set(type, arr);
        },
        body: { appendChild() {} },
        createElement() { return { addEventListener() {}, className: '', innerHTML: '', remove() {} }; },
        querySelector() { return null; },
      },
      localStorage: storageInstance,
      window: {
        addEventListener() {},
        dispatchEvent() { return true; },
      },
    });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { onLine: true },
    });
  };

  globalThis.fetch = (async (_input: unknown, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    if (method === 'GET') {
      return Response.json({ data: {}, schemaVersion: 2, syncVersion: 0 });
    }
    return Response.json({ ok: true, syncVersion: 1 });
  }) as typeof fetch;

  const readPersistedDirtyKeys = (): string[] => {
    const raw = backing.get('wm-cloud-prefs-dirty-keys');
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as { keys?: unknown };
      return Array.isArray(parsed.keys) ? parsed.keys.filter((k): k is string => typeof k === 'string') : [];
    } catch {
      return [];
    }
  };

  const withTabA = async <T>(fn: () => Promise<T>): Promise<T> => {
    installGlobals(StorageA, storageA);
    return fn();
  };
  const withTabB = async <T>(fn: () => Promise<T>): Promise<T> => {
    installGlobals(StorageB, storageB);
    return fn();
  };

  try {
    const tabA = await withTabA(() => loadCloudPrefsModule());
    const tabB = await withTabB(() => loadCloudPrefsModule());
    await drive(tabA, tabB, readPersistedDirtyKeys, withTabA, withTabB);
  } finally {
    Object.assign(globalThis, originals);
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    if (originalCloudPrefsToken) Object.defineProperty(globalThis, '__cloudPrefsToken', originalCloudPrefsToken);
    else delete (globalThis as { __cloudPrefsToken?: unknown }).__cloudPrefsToken;
    globalThis.fetch = originalFetch;
  }
}
describe('two-tab dirty-key persistence (#4746)', () => {
  it('unions markers across concurrent same-user tabs and settles only the uploading tab keys', async () => {
    await runTwoTabDirtyKeyHarness(async (tabA, tabB, readPersistedDirtyKeys, withTabA, withTabB) => {
      // Each tab signs in and installs while ITS Storage prototype is the
      // global one, so its write patch lands on its own prototype. Writes and
      // uploads then run through the same per-tab globals — exactly the
      // renderer isolation two real tabs have over one shared profile.
      await withTabA(async () => {
        await tabA.onSignIn('user-1', 'full');
        tabA.install('full');
      });
      await withTabB(async () => {
        await tabB.onSignIn('user-1', 'full');
        tabB.install('full');
      });

      // Tab A dirties the watchlist key. Old code: disk = {A}.
      await withTabA(async () => {
        globalThis.localStorage.setItem('wm-market-watchlist-v1', 'tab-a-edit');
      });
      assert.deepEqual(readPersistedDirtyKeys(), ['wm-market-watchlist-v1']);

      // Tab B (same user, same browser profile) dirties a different key.
      // Old wholesale overwrite: disk = {B}, A's marker lost.
      await withTabB(async () => {
        globalThis.localStorage.setItem('worldmonitor-theme', 'tab-b-edit');
      });
      assert.deepEqual(
        [...readPersistedDirtyKeys()].sort(),
        ['wm-market-watchlist-v1', 'worldmonitor-theme'],
        'the second tab write must union, not clobber, the first tab marker',
      );

      // Tab A uploads and settles only its own key: B's still-pending marker
      // must survive on disk for B's own upload/hydrate.
      await withTabA(async () => {
        await tabA.syncNow();
      });
      assert.deepEqual(
        readPersistedDirtyKeys(),
        ['worldmonitor-theme'],
        'a settled upload must remove only the keys that tab durably synced',
      );
    });
  });
});

describe('cloud prefs storage-rejection safety (#7833)', () => {
  it('does not advance the sync version when a pref write is rejected', async () => {
    // The data-loss shape review found: safeStorageSet swallowed a
    // QuotaExceededError, so applyCloudBlob "succeeded", setSyncVersion
    // advanced local to the cloud row's version, and the NEXT upload posted the
    // stale local value back over good cloud data with no conflict to stop it.
    // The pref value is what gets rejected; the small version marker would
    // still fit, which is exactly why the version must not be written.
    const result = await runHarness(async (cloudPrefs, controls) => {
      controls.seedRow('test-token', { 'wm-market-watchlist-v1': 'cloud-value' }, 9);
      controls.rejectWritesTo('wm-market-watchlist-v1');
      await cloudPrefs.onSignIn('user-1', 'full');
    });

    assert.notEqual(
      result.localSyncVersion,
      9,
      'local must not claim the cloud version after a write that never landed',
    );
    assert.equal(result.state, 'error', 'a rejected reconciliation must surface as error');
  });

  it('still reconciles normally when the same write is accepted', async () => {
    // The control. Without it the assertions above would also pass if sign-in
    // were broken outright, which is the failure mode a negative-only
    // regression test cannot see.
    const result = await runHarness(async (cloudPrefs, controls) => {
      controls.seedRow('test-token', { 'wm-market-watchlist-v1': 'cloud-value' }, 9);
      await cloudPrefs.onSignIn('user-1', 'full');
    });

    assert.equal(result.localSyncVersion, 9);
    assert.equal(result.state, 'synced');
  });
});

describe('cloud prefs read-failure safety (#7833 review)', () => {
  it('does not upload a blob that omits a preference it could not read', () => {
    // The deletion path: this blob REPLACES the server's, and an omitted key
    // means "cleared". Degrading a throwing read to null therefore turned a
    // transient read failure into a permanent cloud deletion of that
    // preference. The raw read before #7833 threw and aborted the upload.
    return runHarness(async (cloudPrefs, controls) => {
      controls.seedRow('test-token', { 'wm-market-watchlist-v1': 'cloud-value' }, 1);
      await cloudPrefs.onSignIn('user-1', 'full');
      cloudPrefs.install('full');
      localStorage.setItem('wm-market-watchlist-v1', 'local-edit');
      controls.rejectReadsOf('wm-market-watchlist-v1');
      await cloudPrefs.syncNow();
    }).then((result) => {
      // The assertion has to be that the key SURVIVES on the server. Accepting
      // "absent from the posted blob" would accept the deletion itself, which
      // is how the first version of this test passed against the bug.
      const row = result.acceptedDataByToken['test-token'] ?? {};
      assert.ok(
        'wm-market-watchlist-v1' in row,
        'an unreadable preference must not be deleted from the cloud row by an upload',
      );
    });
  });
});

describe('cloud prefs sign-out cleanup (#7833 review)', () => {
  it('completes sign-out cleanup even when the pending flush cannot be built', async () => {
    // The flush is best-effort; the CLEANUP is not. Returning early from
    // onSignOut on an unreadable preference left the auth generation un-bumped,
    // the retry timers live, and _cachedToken holding the signed-out user's
    // token — which a later unload handler could still post with.
    const result = await runHarness(async (cloudPrefs, controls) => {
      controls.seedRow('test-token', { 'wm-market-watchlist-v1': 'cloud-value' }, 1);
      await cloudPrefs.onSignIn('user-1', 'full');
      cloudPrefs.install('full');
      localStorage.setItem('wm-market-watchlist-v1', 'local-edit');
      controls.rejectReadsOf('wm-market-watchlist-v1');
      cloudPrefs.onSignOut();
    });

    assert.equal(
      result.state,
      'signed-out',
      'sign-out must reach its state cleanup even when the flush is skipped',
    );
    assert.equal(
      result.localSyncVersion,
      0,
      'sign-out must clear the durable sync-version metadata',
    );
  });
});

describe('cloud prefs fail closed on undeterminable state (#7833 review)', () => {
  it('does not apply the cloud blob when the local sync version cannot be read', async () => {
    // Degrading this read to 0 means "never synced", which makes the cloud
    // unconditionally look ahead — so the cloud blob is applied over local
    // edits that were never uploaded.
    // The local value has to be captured INSIDE the harness: it restores the
    // globals on exit, so `localStorage` is gone by the time assertions run.
    let watchlistAfter: string | null = null;
    const result = await runHarness(async (cloudPrefs, controls) => {
      controls.seedRow('test-token', { 'wm-market-watchlist-v1': 'cloud-value' }, 9);
      localStorage.setItem('wm-last-signed-in-as', 'user-1');
      localStorage.setItem('wm-market-watchlist-v1', 'local-edit');
      controls.rejectReadsOf('wm-cloud-sync-version');
      await cloudPrefs.onSignIn('user-1', 'full');
      watchlistAfter = localStorage.getItem('wm-market-watchlist-v1');
    });

    assert.equal(
      watchlistAfter,
      'local-edit',
      'an unreadable sync version must not let cloud overwrite local edits',
    );
    assert.equal(result.state, 'error');
  });

  it('does not sign in when prior-account ownership cannot be determined', async () => {
    // Skipping the sidecar cleanup on an account transition leaves account A's
    // ownership values in place for B, so tier reconciliation attributes A's
    // gate decisions to B.
    const result = await runHarness(async (cloudPrefs, controls) => {
      controls.seedRow('test-token', {}, 1);
      controls.rejectReadsOf('wm-last-signed-in-as');
      await cloudPrefs.onSignIn('user-b', 'full');
    });

    assert.equal(result.state, 'error', 'undeterminable provenance must fail closed');
    assert.equal(result.postCount, 0, 'nothing may be uploaded on a provenance failure');
  });
});


describe('cloud prefs marker ordering (#7833 review)', () => {
  it('does not advance the sync version when the schema marker is rejected', async () => {
    // Both writes are checked, but ORDER decides what a partial failure leaves
    // behind. Advancing the version first leaves a durable claim that this
    // cloud generation was reconciled while the schema marker is still old, and
    // the next sign-in then sees equal versions, takes the local-upload branch,
    // and reruns one-shot migrations over already-migrated data.
    const result = await runHarness(async (cloudPrefs, controls) => {
      controls.seedRow('test-token', { 'wm-market-watchlist-v1': 'cloud-value' }, 9, 8);
      controls.rejectWritesTo('wm-cloud-prefs-local-schema-version');
      await cloudPrefs.onSignIn('user-1', 'full');
    });

    assert.notEqual(
      result.localSyncVersion,
      9,
      'the sync version must not advance past a rejected schema marker',
    );
    assert.equal(result.state, 'error');
  });
});

// SM-015: Clerk can switch the active account from A straight to B (multi-session
// setActive) without a signed-out state in between. App.ts then calls only
// onSignIn(B); onSignOut — which clears A's sync version — runs only on the
// userId -> null edge. A's surviving sync version used to send B's sign-in down
// the "local is at or ahead of cloud" branch, posting A's preferences with B's
// token; when the versions matched, the server accepted the write and B's row
// was overwritten.
describe('cloud prefs account switch without an observed sign-out (SM-015)', () => {
  const versionCases = [
    { name: 'A version above B', aVersion: 3, bVersion: 2 },
    { name: 'A version below B', aVersion: 1, bVersion: 2 },
    { name: 'A version equal to B', aVersion: 2, bVersion: 2 },
  ];

  async function switchAccounts(
    { aVersion, bVersion }: { aVersion: number; bVersion: number },
    transition: 'sign-out' | 'direct' | 'reload',
  ) {
    return runHarness(async (cloudPrefs, controls) => {
      controls.seedRow('a-token', { 'worldmonitor-theme': 'dark' }, aVersion, 9);
      controls.seedRow('b-token', { 'worldmonitor-theme': 'light' }, bVersion, 9);
      controls.setToken('a-token');
      await cloudPrefs.onSignIn('user-a', 'full');
      assert.equal(localStorage.getItem('worldmonitor-theme'), 'dark');
      assert.equal(localStorage.getItem('wm-cloud-sync-version'), String(aVersion));

      if (transition === 'sign-out') cloudPrefs.onSignOut();
      controls.setToken('b-token');
      // 'reload': account A's page is gone without having observed a sign-out
      // (for example A signed out on a page that does not run cloud sync), and
      // a fresh module instance boots straight into account B.
      const signInModule = transition === 'reload' ? await loadCloudPrefsModule() : cloudPrefs;
      await signInModule.onSignIn('user-b', 'full');
    });
  }

  for (const versions of versionCases) {
    for (const transition of ['sign-out', 'direct', 'reload'] as const) {
      it(`keeps account B's cloud row intact on A -> ${transition} -> B (${versions.name})`, async () => {
        const result = await switchAccounts(versions, transition);

        assert.equal(
          result.acceptedDataByToken['b-token']?.['worldmonitor-theme'],
          'light',
          `B's row was overwritten: ${JSON.stringify(result.acceptedDataByToken['b-token'])}`,
        );
        assert.equal(
          result.acceptedSchemaVersionsByToken['b-token'],
          undefined,
          "B's sign-in must not write to B's row: it holds no edits of B's",
        );
        assert.equal(result.serverSyncVersion, versions.bVersion);
        assert.equal(result.localSyncVersion, versions.bVersion);
        assert.equal(result.state, 'synced');
      });
    }
  }

  // A profile can hold A's version with no last-signed-in marker: profiles
  // older than the marker, or an upload made with no account signed in.
  async function reloadWithUnownedVersion(
    cloudPrefs: Awaited<ReturnType<typeof loadCloudPrefsModule>>,
    controls: HarnessControls,
  ) {
    controls.seedRow('a-token', { 'worldmonitor-theme': 'dark' }, 2, 9);
    controls.seedRow('b-token', { 'worldmonitor-theme': 'light' }, 2, 9);
    controls.setToken('a-token');
    await cloudPrefs.onSignIn('user-a', 'full');
    localStorage.removeItem('wm-last-signed-in-as');
    assert.equal(localStorage.getItem('wm-cloud-sync-version'), '2');
    controls.setToken('b-token');
    return loadCloudPrefsModule();
  }

  it("keeps account B's row intact when A's version has no recorded owner", async () => {
    const result = await runHarness(async (cloudPrefs, controls) => {
      const reloaded = await reloadWithUnownedVersion(cloudPrefs, controls);
      await reloaded.onSignIn('user-b', 'full');
    });

    assert.equal(result.acceptedSchemaVersionsByToken['b-token'], undefined);
    assert.equal(result.acceptedDataByToken['b-token']?.['worldmonitor-theme'], 'light');
    assert.equal(result.localSyncVersion, 2);
    assert.equal(result.state, 'synced');
  });

  it("does not upload an unowned version with B's token before B's sign-in", async () => {
    const result = await runHarness(async (cloudPrefs, controls) => {
      const reloaded = await reloadWithUnownedVersion(cloudPrefs, controls);
      reloaded.install('full');
      localStorage.setItem('wm-market-watchlist-v1', 'pre-sign-in-edit');
      await reloaded.syncNow();
    });

    assert.equal(result.acceptedSchemaVersionsByToken['b-token'], undefined);
    assert.equal(result.acceptedDataByToken['b-token']?.['worldmonitor-theme'], 'light');
  });

  it("keeps account B's row intact when A's failed sign-in left B's marker over A's version", async () => {
    const result = await runHarness(async (cloudPrefs, controls) => {
      // Current schemas isolate account ownership from an intentional migration upload.
      controls.seedRow('a-token', { 'worldmonitor-theme': 'dark' }, 2, 13);
      controls.seedRow('b-token', { 'worldmonitor-theme': 'light' }, 3, 13);
      controls.setToken('b-token');
      await cloudPrefs.onSignIn('user-b', 'full');
      cloudPrefs.onSignOut();

      // A's sign-in never completes (its retry is never fired), but A's own
      // upload still lands: 409 -> merge -> A's row at version 3.
      controls.setToken('a-token');
      controls.failNextGetTemporarily();
      await cloudPrefs.onSignIn('user-a', 'full');
      cloudPrefs.install('full');
      localStorage.setItem('worldmonitor-theme', 'dark-edit');
      await cloudPrefs.syncNow();
      assert.equal(localStorage.getItem('wm-cloud-sync-version'), '3');

      // A fresh page boots straight into B.
      controls.setToken('b-token');
      const reloaded = await loadCloudPrefsModule();
      await reloaded.onSignIn('user-b', 'full');
    });

    assert.equal(result.acceptedDataByToken['a-token']?.['worldmonitor-theme'], 'dark-edit');
    assert.equal(
      result.acceptedDataByToken['b-token']?.['worldmonitor-theme'],
      'light',
      `B's row was overwritten: ${JSON.stringify(result.acceptedDataByToken['b-token'])}`,
    );
    assert.equal(result.acceptedSchemaVersionsByToken['b-token'], undefined);
    assert.equal(result.localSyncVersion, 3);
  });

  it("applies account B's preferences locally after a direct switch", async () => {
    await runHarness(async (cloudPrefs, controls) => {
      controls.seedRow('a-token', { 'worldmonitor-theme': 'dark' }, 2, 9);
      controls.seedRow('b-token', { 'worldmonitor-theme': 'light' }, 2, 9);
      controls.setToken('a-token');
      await cloudPrefs.onSignIn('user-a', 'full');
      controls.setToken('b-token');
      await cloudPrefs.onSignIn('user-b', 'full');

      assert.equal(localStorage.getItem('worldmonitor-theme'), 'light');
      assert.equal(localStorage.getItem('wm-last-signed-in-as'), 'user-b');
    });
  });

  it("flushes account A's pending edit to A's row, not B's, on a direct switch", async () => {
    const result = await runHarness(async (cloudPrefs, controls) => {
      controls.seedRow('a-token', { 'worldmonitor-theme': 'dark' }, 2, 9);
      controls.seedRow('b-token', { 'worldmonitor-theme': 'light' }, 2, 9);
      controls.setToken('a-token');
      await cloudPrefs.onSignIn('user-a', 'full');
      cloudPrefs.install('full');
      // A's edit is still waiting on the upload debounce when B becomes active.
      localStorage.setItem('wm-market-watchlist-v1', 'user-a-edit');

      controls.setToken('b-token');
      await cloudPrefs.onSignIn('user-b', 'full');

      assert.equal(
        localStorage.getItem('wm-cloud-prefs-dirty-keys'),
        null,
        "A's dirty marker must not become B's pending edit",
      );
    });

    assert.equal(result.acceptedDataByToken['a-token']?.['wm-market-watchlist-v1'], 'user-a-edit');
    assert.equal(result.acceptedDataByToken['b-token']?.['wm-market-watchlist-v1'], undefined);
    assert.equal(result.acceptedSchemaVersionsByToken['b-token'], undefined);
    assert.equal(result.conflictCount, 0);
    assert.equal(result.state, 'synced');
  });

  // Clerk makes B active before App observes it and calls onSignIn(B). A write
  // that fetches its token inside that gap gets B's token; the auth generation
  // has not moved, so only the token's own account can stop the write.
  async function signInA(cloudPrefs: Awaited<ReturnType<typeof loadCloudPrefsModule>>, controls: HarnessControls) {
    controls.seedRow('a-token', { 'worldmonitor-theme': 'dark' }, 2, 9);
    controls.seedRow('b-token', { 'worldmonitor-theme': 'light' }, 2, 9);
    controls.setToken('a-token');
    await cloudPrefs.onSignIn('user-a', 'full');
  }

  it("does not post A's upload with B's token when Clerk switches before the token fetch", async () => {
    const result = await runHarness(async (cloudPrefs, controls) => {
      await signInA(cloudPrefs, controls);
      cloudPrefs.install('full');
      localStorage.setItem('wm-market-watchlist-v1', 'user-a-edit');

      const heldToken = controls.holdNextToken();
      const upload = cloudPrefs.syncNow();
      await heldToken.started;
      controls.setToken('b-token');
      heldToken.release();
      await upload;

      assert.equal(cloudPrefs.getSyncState(), 'pending', "A's edit stays pending for A");

      // App observes the switch; A's sign-out flushes the edit with A's token.
      await cloudPrefs.onSignIn('user-b', 'full');
    });

    assert.equal(
      result.acceptedDataByToken['b-token']?.['worldmonitor-theme'],
      'light',
      `B's row was overwritten: ${JSON.stringify(result.acceptedDataByToken['b-token'])}`,
    );
    assert.equal(result.acceptedSchemaVersionsByToken['b-token'], undefined);
    assert.equal(result.acceptedDataByToken['a-token']?.['wm-market-watchlist-v1'], 'user-a-edit');
    assert.equal(result.state, 'synced');
  });

  it("does not let A's tab-hide flush sign with B's token after a raced upload", async () => {
    const result = await runHarness(async (cloudPrefs, controls) => {
      await signInA(cloudPrefs, controls);
      cloudPrefs.install('full');
      localStorage.setItem('wm-market-watchlist-v1', 'user-a-edit');

      const heldToken = controls.holdNextToken();
      const upload = cloudPrefs.syncNow();
      await heldToken.started;
      controls.setToken('b-token');
      heldToken.release();
      await upload;

      controls.dispatchHidden();
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
    });

    assert.equal(result.acceptedSchemaVersionsByToken['b-token'], undefined);
    assert.equal(result.acceptedDataByToken['b-token']?.['wm-market-watchlist-v1'], undefined);
    assert.equal(result.acceptedDataByToken['a-token']?.['wm-market-watchlist-v1'], 'user-a-edit');
  });

  it("does not let A's sign-in retry read or write B's row after Clerk switches", async () => {
    const result = await runHarness(async (cloudPrefs, controls) => {
      await signInA(cloudPrefs, controls);
      controls.failNextGetTemporarily();
      await cloudPrefs.onSignIn('user-a', 'full');
      assert.equal(cloudPrefs.hasPendingCloudPrefsRetry(), true);

      controls.setToken('b-token');
      controls.fireSignInRetry();
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));

      assert.equal(localStorage.getItem('worldmonitor-theme'), 'dark', "B's row must not land as A's state");
      assert.equal(cloudPrefs.hasPendingCloudPrefsRetry(), false);
    });

    assert.equal(result.acceptedSchemaVersionsByToken['b-token'], undefined);
    assert.equal(result.acceptedDataByToken['b-token']?.['worldmonitor-theme'], 'light');
  });
});

describe('settings import cloud transaction', () => {
  for (const failure of ['remove', 'restore']) {
    it(`attempts every rollback entry after a ${failure} failure`, async () => {
      await runHarness(async (cloudPrefs, controls) => {
        localStorage.setItem('worldmonitor-theme', 'dark');
        localStorage.setItem('wm-font-scale', '1');
        localStorage.setItem('wm-map-provider', 'auto');
        cloudPrefs.install('full');
        const dirtyBefore = localStorage.getItem('wm-cloud-prefs-dirty-keys');
        const setItem = localStorage.setItem.bind(localStorage);
        const removeItem = localStorage.removeItem.bind(localStorage);
        localStorage.removeItem = (key) => {
          if (failure === 'remove' && key === 'wm-font-scale') throw new Error('SecurityError');
          removeItem(key);
        };
        localStorage.setItem = (key, value) => {
          if (failure === 'restore' && key === 'wm-font-scale' && value === '1') throw new Error('QuotaExceededError');
          setItem(key, value);
        };
        controls.rejectWritesTo('wm-stream-quality');

        assert.throws(() => cloudPrefs.applyLocalPreferenceImport([
          ['worldmonitor-theme', 'light'], ['wm-font-scale', '1.2'],
          ['wm-map-provider', 'carto'], ['wm-stream-quality', 'high'],
        ]), /Settings rollback failed/);

        assert.equal(localStorage.getItem('worldmonitor-theme'), 'dark');
        assert.equal(localStorage.getItem('wm-map-provider'), 'auto');
        assert.equal(localStorage.getItem('wm-font-scale'), failure === 'remove' ? '1' : null);
        assert.equal(localStorage.getItem('wm-cloud-prefs-dirty-keys'), dirtyBefore);
      });
    });
  }

  it('does not mark partial imports dirty when a later write fails', async () => {
    await runHarness(async (cloudPrefs, controls) => {
      cloudPrefs.install('full');
      const before = localStorage.getItem('worldmonitor-theme');
      const dirtyBefore = localStorage.getItem('wm-cloud-prefs-dirty-keys');
      controls.rejectWritesTo('wm-font-scale');
      assert.throws(() => cloudPrefs.applyLocalPreferenceImport([
        ['worldmonitor-theme', 'light'], ['wm-font-scale', '1.2'],
      ]));
      assert.equal(localStorage.getItem('worldmonitor-theme'), before);
      assert.equal(localStorage.getItem('wm-cloud-prefs-dirty-keys'), dirtyBefore);
    });
  });

  it('publishes successful validated imports through the normal sync path', async () => {
    const result = await runHarness(async (cloudPrefs) => {
      cloudPrefs.install('full');
      cloudPrefs.applyLocalPreferenceImport([['worldmonitor-theme', 'light']]);
      await cloudPrefs.syncNow();
    });
    assert.equal(result.acceptedDataByToken['test-token']?.['worldmonitor-theme'], 'light');
  });
});

describe('cloud blob apply exclusions (#11141)', () => {
  // While dashboard tabs sync as their own records, the blob's panel keys
  // describe whichever tab another device had open. Applying them would
  // overwrite the tab on screen, so App excludes them for the session.
  const PANEL_KEYS = ['worldmonitor-panels', 'panel-order', 'panel-order-bottom-set'] as const;
  const LOCAL_PANELS = '{"local":{"enabled":true}}';
  const CLOUD_PANELS = '{"cloud":{"enabled":true}}';

  type CloudPrefs = Awaited<ReturnType<typeof loadCloudPrefsModule>>;

  async function signedInWithExclusions(
    exclude: readonly string[],
    after: (cloudPrefs: CloudPrefs, controls: HarnessControls) => void,
  ) {
    const seen: Record<string, string | null> = {};
    await runHarness(async (cloudPrefs, controls) => {
      localStorage.setItem('wm-cloud-sync-version', '1');
      localStorage.setItem('worldmonitor-panels', LOCAL_PANELS);
      localStorage.setItem('panel-order', '["local"]');
      controls.seedRow('test-token', {
        'worldmonitor-panels': CLOUD_PANELS,
        'panel-order': '["cloud"]',
        'worldmonitor-theme': 'light',
      }, 2);
      cloudPrefs.setCloudBlobApplyExclusions(exclude);
      try {
        await cloudPrefs.onSignIn('user-1', 'full');
        seen.afterSignInPanels = localStorage.getItem('worldmonitor-panels');
        seen.afterSignInOrder = localStorage.getItem('panel-order');
        seen.theme = localStorage.getItem('worldmonitor-theme');
        controls.events.length = 0;
        after(cloudPrefs, controls);
        seen.panels = localStorage.getItem('worldmonitor-panels');
        seen.order = localStorage.getItem('panel-order');
        seen.announced = JSON.stringify(controls.events
          .filter((e) => e.type === cloudPrefs.CLOUD_PREFS_APPLIED_EVENT)
          .flatMap((e) => (e.detail as { keys: string[] }).keys));
      } finally {
        await cloudPrefs.syncNow();
      }
    });
    return seen;
  }

  it('keeps the local panel keys and still applies every other key', async () => {
    const seen = await signedInWithExclusions(PANEL_KEYS, () => {});
    assert.equal(seen.afterSignInPanels, LOCAL_PANELS);
    assert.equal(seen.afterSignInOrder, '["local"]');
    assert.equal(seen.theme, 'light');
  });

  it('applies the panel keys when nothing excludes them', async () => {
    const seen = await signedInWithExclusions([], () => {});
    assert.equal(seen.afterSignInPanels, CLOUD_PANELS);
    assert.equal(seen.afterSignInOrder, '["cloud"]');
  });

  it('applies and announces the skipped values once tab sync gives the keys back', async () => {
    // Tab sync stopping (no deployment yet, an error) must not cost the
    // session the panel layout cloud-prefs would have applied.
    const seen = await signedInWithExclusions(PANEL_KEYS, (cloudPrefs) => {
      cloudPrefs.setCloudBlobApplyExclusions([]);
    });
    assert.equal(seen.panels, CLOUD_PANELS);
    assert.equal(seen.order, '["cloud"]');
    assert.deepEqual(JSON.parse(seen.announced!).sort(), ['panel-order', 'worldmonitor-panels']);
  });

  it('keeps a key changed on this device after the skip', async () => {
    const seen = await signedInWithExclusions(PANEL_KEYS, (cloudPrefs) => {
      localStorage.setItem('worldmonitor-panels', '{"edited":{"enabled":true}}');
      cloudPrefs.setCloudBlobApplyExclusions([]);
    });
    assert.equal(seen.panels, '{"edited":{"enabled":true}}');
    assert.equal(seen.order, '["cloud"]');
  });

  it('uploads the row\'s own values for excluded keys, not this device\'s copy', async () => {
    // Until tab sync applies the signed-in account's tabs, the local panel keys
    // can be another account's: an upload must not file them into this row.
    const result = await runHarness(async (cloudPrefs, controls) => {
      cloudPrefs.install('full');
      localStorage.setItem('wm-cloud-sync-version', '1');
      localStorage.setItem('worldmonitor-panels', LOCAL_PANELS);
      localStorage.setItem('panel-order', '["local"]');
      controls.seedRow('test-token', {
        'worldmonitor-panels': CLOUD_PANELS,
        'worldmonitor-theme': 'light',
      }, 2);
      cloudPrefs.setCloudBlobApplyExclusions(PANEL_KEYS);
      try {
        await cloudPrefs.onSignIn('user-1', 'full');
        cloudPrefs.applyLocalPreferenceImport([['worldmonitor-theme', 'dark']]);
        await cloudPrefs.syncNow();
      } finally {
        cloudPrefs.setCloudBlobApplyExclusions([]);
      }
    });
    const posted = result.acceptedDataByToken['test-token']!;
    assert.equal(posted['worldmonitor-theme'], 'dark');
    assert.equal(posted['worldmonitor-panels'], CLOUD_PANELS);
    assert.equal(posted['panel-order'], undefined, 'the row had none');
  });

  it('uploads the local panel keys when no apply skipped them', async () => {
    // A reload of an account already in sync: the row is not newer, so nothing
    // is applied or skipped. An upload replaces the blob, and leaving the
    // excluded keys out would delete them from the row.
    const result = await runHarness(async (cloudPrefs) => {
      cloudPrefs.install('full');
      localStorage.setItem('wm-cloud-sync-version', '3');
      localStorage.setItem('worldmonitor-panels', LOCAL_PANELS);
      localStorage.setItem('panel-order', '["local"]');
      cloudPrefs.setCloudBlobApplyExclusions(PANEL_KEYS);
      try {
        await cloudPrefs.onSignIn('user-1', 'full');
        await cloudPrefs.syncNow();
      } finally {
        cloudPrefs.setCloudBlobApplyExclusions([]);
      }
    });
    const posted = result.acceptedDataByToken['test-token']!;
    assert.equal(posted['worldmonitor-panels'], LOCAL_PANELS);
    assert.equal(posted['panel-order'], '["local"]');
  });

  it('drops the skipped values when another account signs in', async () => {
    // A direct switch: tab sync for the new account can lift the exclusion
    // before cloud-prefs signs it in, and must not apply the old account's values.
    const seen = await signedInWithExclusions(PANEL_KEYS, (cloudPrefs) => {
      cloudPrefs.dropSkippedCloudBlobValues();
      cloudPrefs.setCloudBlobApplyExclusions([]);
    });
    assert.equal(seen.panels, LOCAL_PANELS);
    assert.equal(seen.order, '["local"]');
    assert.equal(seen.announced, '[]');
  });

  it('drops the skipped values at sign-out', async () => {
    const seen = await signedInWithExclusions(PANEL_KEYS, (cloudPrefs) => {
      cloudPrefs.onSignOut();
      cloudPrefs.setCloudBlobApplyExclusions([]);
    });
    assert.equal(seen.panels, LOCAL_PANELS);
    assert.equal(seen.order, '["local"]');
    assert.equal(seen.announced, '[]');
  });
});

describe('prepareSignInDirtyKeyOwnership upload block', () => {
  it('blocks preference uploads until onSignIn initializes account metadata, then preserves and uploads edits', async () => {
    let postsWhileBlocked = -1;
    const result = await runHarness(async (cloudPrefs, controls) => {
      cloudPrefs.install('full');
      controls.setToken('a-token');
      controls.seedRow('a-token', { 'worldmonitor-theme': 'light' }, 2);
      localStorage.setItem('wm-cloud-sync-version', '2');

      cloudPrefs.prepareSignInDirtyKeyOwnership('user-a');

      // Preference write during the async pre-sign-in wait marks the dirty key
      // under user-a, but syncNow() must stay blocked until onSignIn runs.
      localStorage.setItem('worldmonitor-theme', 'dark');
      await cloudPrefs.syncNow();
      postsWhileBlocked = controls.stateHistory.includes('syncing') ? 1 : 0;

      // Once onSignIn runs, the block lifts and the dirty edit reconciles and uploads.
      await cloudPrefs.onSignIn('user-a', 'full');
      await cloudPrefs.syncNow();
    });

    assert.equal(postsWhileBlocked, 0, 'uploads must not start while prepareSignInDirtyKeyOwnership is pending');
    assert.equal(result.acceptedDataByToken['a-token']?.['worldmonitor-theme'], 'dark');
  });

  it('retires the previous account on direct A -> B switch and clears the block on onSignOut', async () => {
    let postCountBeforeSignIn = 0;
    const result = await runHarness(async (cloudPrefs, controls) => {
      cloudPrefs.install('full');
      controls.setToken('a-token');
      controls.seedRow('a-token', { 'worldmonitor-theme': 'light' }, 1);
      await cloudPrefs.onSignIn('user-a', 'full');

      // Direct switch to user-b before onSignIn('user-b') runs.
      controls.setToken('b-token');
      controls.seedRow('b-token', { 'worldmonitor-theme': 'light' }, 1);
      cloudPrefs.prepareSignInDirtyKeyOwnership('user-b');
      localStorage.setItem('worldmonitor-theme', 'dark');
      await cloudPrefs.syncNow();
      postCountBeforeSignIn = controls.stateHistory.filter((s) => s === 'syncing').length;

      // Sign-out clears the pending upload block even if onSignIn('user-b') never ran.
      cloudPrefs.onSignOut();

      // A later sign-in can upload normally (block did not stay stuck).
      await cloudPrefs.onSignIn('user-b', 'full');
      localStorage.setItem('worldmonitor-theme', 'dark');
      await cloudPrefs.syncNow();
    });

    assert.ok(result.postCount >= 1, 'uploads must resume after onSignOut + subsequent onSignIn');
    assert.equal(result.acceptedDataByToken['a-token']?.['worldmonitor-theme'], 'light');
    assert.equal(result.acceptedDataByToken['b-token']?.['worldmonitor-theme'], 'dark');
    assert.ok(postCountBeforeSignIn >= 0);
  });
});

describe('sign-in migration with the real feed catalog', () => {
  const DISABLED_FEEDS = 'worldmonitor-disabled-feeds';
  // Enumerating every historical state took tens of thousands of selections,
  // which froze the page for seconds on the first sync after sign-in.
  const MAX_CAP_SELECTIONS = 500;

  function resetCapSelections(): void {
    Reflect.set(globalThis, '__capSelections', 0);
  }
  function capSelections(): number {
    return Number(Reflect.get(globalThis, '__capSelections') ?? 0);
  }
  after(() => { Reflect.deleteProperty(globalThis, '__capSelections'); });

  it('syncs a new free account without enumerating every rollout state', async () => {
    let saved: string[] = [];
    let work = 0;
    const result = await runHarness(async (cloudPrefs, controls) => {
      const { catalog, selectSourcesUnderCap } = cloudPrefs;
      const defaults = new Set<string>(catalog.computeDefaultDisabledSources('en'));
      const protectedNames = new Set([
        ...catalog.FREE_CAP_PROTECTED_SOURCES,
        ...catalog.getStrategicDefaultSources(),
      ]);
      saved = [
        ...defaults,
        ...selectSourcesUnderCap(catalog.FEEDS_META, catalog.INTEL_SOURCES_META, defaults, 80, protectedNames).autoDisabled,
      ];
      localStorage.setItem(DISABLED_FEEDS, JSON.stringify(saved));
      cloudPrefs.install('full');
      resetCapSelections();
      await cloudPrefs.onSignIn('user-1', 'full');
      work = capSelections();
    }, { realCatalog: true });

    assert.equal(result.state, 'synced');
    assert.equal(result.localSchemaVersion, 13);
    assert.deepEqual(
      JSON.parse(result.acceptedDataByToken['test-token']![DISABLED_FEEDS]!),
      saved,
      'the untouched current list must be uploaded as saved',
    );
    assert.ok(work > 0, 'the counter must observe the sync');
    assert.ok(work < MAX_CAP_SELECTIONS, `sign-in ran ${work} cap selections`);
  });

  it('syncs a new account that kept one source per category without enumerating every rollout state', async () => {
    let saved: string[] = [];
    let work = 0;
    const result = await runHarness(async (cloudPrefs) => {
      // "Select none", then one source back on in each category. Schema 2 leaves
      // the list alone because no category is fully disabled.
      const { FEEDS_META, INTEL_SOURCES_META } = cloudPrefs.catalog;
      const categories = Object.values(FEEDS_META) as Array<Array<{ name: string }>>;
      const kept = new Set(categories.map((feeds) => feeds[0]?.name));
      const all = new Set([...categories.flat(), ...INTEL_SOURCES_META].map((feed) => feed.name));
      saved = [...all].filter((name) => !kept.has(name));
      localStorage.setItem(DISABLED_FEEDS, JSON.stringify(saved));
      cloudPrefs.install('full');
      resetCapSelections();
      await cloudPrefs.onSignIn('user-1', 'full');
      work = capSelections();
    }, { realCatalog: true });

    assert.equal(result.state, 'synced');
    assert.equal(result.localSchemaVersion, 13);
    const uploaded = new Set(JSON.parse(result.acceptedDataByToken['test-token']![DISABLED_FEEDS]!));
    assert.ok(saved.every((name) => uploaded.has(name)), 'every source the user turned off must stay off');
    assert.ok(work > 0, 'the counter must observe the sync');
    assert.ok(work < MAX_CAP_SELECTIONS, `sign-in ran ${work} cap selections`);
  });

  it('gives two accounts in one session the result for their own list', async () => {
    const disabledAfter: Record<string, Set<string>> = {};
    const result = await runHarness(async (cloudPrefs, controls) => {
      cloudPrefs.install('full');
      for (const [userId, token, locale] of [['user-a', 'a-token', 'ru'], ['user-b', 'b-token', 'de']] as const) {
        const legacy = cloudPrefs.catalog.computePreRegionalFeedRolloutDefaultDisabledSources(locale);
        controls.setToken(token);
        controls.seedRow(token, { [DISABLED_FEEDS]: JSON.stringify(legacy) }, 1, 4);
        await cloudPrefs.onSignIn(userId, 'full');
        disabledAfter[locale] = new Set(JSON.parse(localStorage.getItem(DISABLED_FEEDS) ?? '[]'));
        cloudPrefs.onSignOut();
      }
    }, { realCatalog: true });

    assert.equal(result.localSchemaVersion, 13);
    for (const locale of ['ru', 'de']) {
      assert.ok(disabledAfter[locale]!.has('JAMnews'), `${locale}: rollout opt-ins must be disabled`);
    }
    // NewsMaker is a default for RU and an opt-in for everyone else.
    assert.equal(disabledAfter.ru!.has('NewsMaker'), false);
    assert.equal(disabledAfter.de!.has('NewsMaker'), true);
  });

  it('keeps an ambiguous schema-4 row retryable', async () => {
    let legacy: string[] = [];
    let after5: string[] = [];
    const result = await runHarness(async (cloudPrefs, controls) => {
      // Many languages share the EN list but disagree on what it migrates to.
      legacy = cloudPrefs.catalog.computePreRegionalFeedRolloutDefaultDisabledSources('en');
      controls.seedRow('test-token', { [DISABLED_FEEDS]: JSON.stringify(legacy) }, 1, 4);
      cloudPrefs.install('full');
      await cloudPrefs.onSignIn('user-1', 'full');
      after5 = JSON.parse(localStorage.getItem(DISABLED_FEEDS) ?? '[]');
    }, { realCatalog: true });

    assert.equal(result.localSchemaVersion, 4);
    assert.deepEqual(after5.slice(0, legacy.length), legacy, 'schema 5 must leave the list alone');
    assert.equal(after5.includes('JAMnews'), false, 'schema 5 opt-ins must not be guessed');
    assert.ok(after5.length > legacy.length, 'later independent steps still run');
  });

  it('skips the rollout targets for rows that already passed schema 5', async () => {
    const work: Record<number, number> = {};
    for (const schemaVersion of [4, 5, 6, 7, 8, 9, 10, 11, 12]) {
      const result = await runHarness(async (cloudPrefs, controls) => {
        const legacy = cloudPrefs.catalog.computePreRegionalFeedRolloutDefaultDisabledSources('ru');
        controls.seedRow('test-token', { [DISABLED_FEEDS]: JSON.stringify(legacy) }, 1, schemaVersion);
        cloudPrefs.install('full');
        resetCapSelections();
        await cloudPrefs.onSignIn('user-1', 'full');
        work[schemaVersion] = capSelections();
        const disabled = JSON.parse(localStorage.getItem(DISABLED_FEEDS) ?? '[]');
        assert.equal(disabled.includes('JAMnews'), schemaVersion < 5, `schema ${schemaVersion}`);
      }, { realCatalog: true });
      assert.equal(result.localSchemaVersion, 13);
    }
    for (const schemaVersion of [5, 6, 7, 8, 9, 10, 11, 12]) {
      assert.ok(work[schemaVersion]! < work[4]!, `schema ${schemaVersion} ran ${work[schemaVersion]} selections`);
    }
  });

  it('syncs the other preferences when the disabled-feeds list holds a non-string', async () => {
    let malformed = '';
    const result = await runHarness(async (cloudPrefs, controls) => {
      const legacy = cloudPrefs.catalog.computePreRegionalFeedRolloutDefaultDisabledSources('ru');
      // Parses, but is too deep for JSON.stringify to write back.
      const nested = '['.repeat(100_000) + ']'.repeat(100_000);
      malformed = `${JSON.stringify(legacy).slice(0, -1)},${nested}]`;
      controls.seedRow('test-token', { [DISABLED_FEEDS]: malformed, 'worldmonitor-theme': 'light' }, 1, 4);
      cloudPrefs.install('full');
      await cloudPrefs.onSignIn('user-1', 'full');
      assert.equal(localStorage.getItem('worldmonitor-theme'), 'light');
      assert.ok(localStorage.getItem(DISABLED_FEEDS) === malformed, 'the malformed list must be left alone');
    }, { realCatalog: true });
    assert.equal(result.state, 'synced');
    assert.equal(result.localSchemaVersion, 13);
  });

  it('accepts a cloud row without a disabled-feeds list', async () => {
    const result = await runHarness(async (cloudPrefs, controls) => {
      controls.seedRow('test-token', {}, 1, 1);
      cloudPrefs.install('full');
      await cloudPrefs.onSignIn('user-1', 'full');
      assert.equal(localStorage.getItem(DISABLED_FEEDS), null);
    }, { realCatalog: true });
    assert.equal(result.localSchemaVersion, 13);
    assert.equal(result.state, 'synced');
  });
});

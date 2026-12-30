/**
 * #5911 — `startCheckout()` on desktop must open Dodo's hosted checkout in the
 * OS browser and must ask Dodo to return the buyer to a WEB origin.
 *
 * Two separate defects, both invisible to the existing web-path suites:
 *
 *   1. `window.location.assign(hostedCheckoutUrl)` replaced the entire Tauri
 *      WebView with Dodo's page — no tab, no back button — and ran 3DS/fraud
 *      inside an embedded WebView, the exact nesting #4449 moved away from.
 *   2. The return URL was built from `window.location.origin`, which on
 *      desktop is `tauri://localhost`. A buyer who paid was redirected to a
 *      route no browser can open, so the `?wm_checkout=return` reconciliation
 *      never ran anywhere.
 *
 * Drives the REAL `startCheckout` through the same esbuild stub harness the
 * other checkout suites use (`checkout-unparsable-success-body.test.mts`), so
 * the real hosted-URL guard, the real return-URL builders and the real
 * `external-navigation` + `tauri-bridge` modules are all exercised. Only the
 * runtime detector is stubbed, so a case states its runtime rather than
 * inferring one from a synthesised window.
 */

import assert from 'node:assert/strict';
import { deriveActivationAccountKey } from '../shared/activation-account-key';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { build, type Plugin } from 'esbuild';

interface TauriInvocation {
  command: string;
  payload?: Record<string, unknown>;
}

interface HarnessState {
  desktop: boolean;
  /** Simulates the native opener refusing / hanging past its timeout. */
  invokeRejects: boolean;
  /** null models a signed-out desktop user (first launch, before sign-in). */
  currentUser: { id: string; email: string } | null;
  responseStatus: number;
  /** Bodies POSTed to /api/create-checkout. */
  requestBodies: Array<Record<string, unknown>>;
  attempt?: { returnId?: string; buyerKey?: string };
  invocations: TauriInvocation[];
  /** WebView navigations — must stay empty on desktop. */
  assignedUrls: string[];
  openedWindows: string[];
  toasts: string[];
  errorToasts: string[];
  responseBody: string;
  productLoad: Promise<void>;
  onProductLoad: () => void;
  authPending?: boolean;
  hydrationFailed?: boolean;
  onAuthState: (state: { user: { id: string } | null }) => void;
  signInCalls: number;
  /** How the app's Clerk load settles before the opener reads the session. */
  initClerk: () => Promise<void>;
  pageShowListeners: Set<(event: { persisted: boolean }) => void>;
}

declare global {
  // eslint-disable-next-line no-var
  var __desktopCheckoutHarness: HarnessState;
}

const HOSTED_CHECKOUT_URL = 'https://checkout.dodopayments.com/buy/sess_123';
// The desktop opener looks up the signed-in account before a /pro launch, so
// that IPC call lands a few ticks after the caller returns.
async function settleOpens(): Promise<void> {
  for (let i = 0; i < 200; i++) await new Promise((resolve) => setImmediate(resolve));
}

// The account digest runs on the libuv threadpool, so a loaded runner can
// take longer than any fixed number of event-loop ticks.
async function waitForInvocations(count: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (globalThis.__desktopCheckoutHarness.invocations.length < count && Date.now() < deadline) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const USER_1_ACCOUNT = createHash('sha256').update('wm-desktop-checkout:user_1').digest('hex').slice(0, 16);

class MemoryStorage {
  private readonly store = new Map<string, string>();
  getItem(key: string): string | null {
    return this.store.has(key) ? (this.store.get(key) as string) : null;
  }
  setItem(key: string, value: string): void {
    this.store.set(key, String(value));
  }
  removeItem(key: string): void {
    this.store.delete(key);
  }
  clear(): void {
    this.store.clear();
  }
}

/**
 * Minimal `document` double: the desktop branch renders the "return to app"
 * toast, which the web path never reached, so the shared harness never needed
 * one. Only what `utils/toast.ts` touches is modelled.
 */
function installDocument(): void {
  const body = {
    appendChild: (el: { textContent: string }) => {
      globalThis.__desktopCheckoutHarness.toasts.push(el.textContent);
    },
  };
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      body,
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null,
      createElement: () => ({
        className: '',
        textContent: '',
        style: {},
        classList: { add: () => {}, remove: () => {} },
        setAttribute: () => {},
        remove: () => {},
      }),
    },
  });
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    configurable: true,
    value: (fn: () => void) => {
      fn();
      return 1;
    },
  });
}

function resetHarness(
  desktop: boolean,
  overrides: Partial<Pick<HarnessState, 'invokeRejects' | 'currentUser' | 'responseStatus' | 'responseBody' | 'initClerk'>> = {},
): void {
  globalThis.__desktopCheckoutHarness = {
    desktop,
    invokeRejects: false,
    currentUser: { id: 'user_1', email: 'buyer@example.com' },
    responseStatus: 200,
    requestBodies: [],
    invocations: [],
    assignedUrls: [],
    openedWindows: [],
    toasts: [],
    errorToasts: [],
    responseBody: JSON.stringify({ checkout_url: HOSTED_CHECKOUT_URL }),
    productLoad: Promise.resolve(),
    onProductLoad: () => {},
    onAuthState: () => {},
    signInCalls: 0,
    initClerk: async () => {},
    pageShowListeners: new Set(),
    ...overrides,
  };

  const windowListeners = new Map<string, Set<(event: unknown) => void>>();
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: new MemoryStorage() });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: new MemoryStorage() });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      addEventListener: (type: string, fn: (event: { persisted: boolean }) => void) => {
        if (type === 'pageshow') globalThis.__desktopCheckoutHarness.pageShowListeners.add(fn);
        let set = windowListeners.get(type);
        if (!set) { set = new Set(); windowListeners.set(type, set); }
        set.add(fn as (event: unknown) => void);
      },
      removeEventListener: (type: string, fn: (event: { persisted: boolean }) => void) => {
        if (type === 'pageshow') globalThis.__desktopCheckoutHarness.pageShowListeners.delete(fn);
        windowListeners.get(type)?.delete(fn as (event: unknown) => void);
      },
      dispatchEvent: (event: { type: string }) => {
        for (const fn of windowListeners.get(event.type) ?? []) fn(event);
        return true;
      },
      setInterval: () => 1,
      clearInterval: () => {},
      // The WebView origin a shipped Tauri build actually reports. On web the
      // suite uses the real dashboard origin.
      location: {
        // A VARIANT host on the web side on purpose: if it were
        // worldmonitor.app, the web return-origin assertion below would pass
        // even if resolveCheckoutReturnOrigin always returned the canonical
        // origin — the exact property the desktop case exists to prove.
        href: desktop ? 'tauri://localhost/index.html' : 'https://tech.worldmonitor.app/dashboard',
        origin: desktop ? 'tauri://localhost' : 'https://tech.worldmonitor.app',
        pathname: desktop ? '/index.html' : '/dashboard',
        search: '',
        hash: '',
        assign: (url: string) => {
          globalThis.__desktopCheckoutHarness.assignedUrls.push(url);
        },
      },
      open: (url: string) => {
        globalThis.__desktopCheckoutHarness.openedWindows.push(url);
        // A non-null handle models Tauri's window.open succeeding — i.e. the
        // fallback opened ANOTHER WEBVIEW, not the OS browser.
        return {} as unknown;
      },
      history: { replaceState: () => {} },
      __TAURI_INTERNALS__: {
        invoke: async (command: string, payload?: Record<string, unknown>) => {
          const harness = globalThis.__desktopCheckoutHarness;
          harness.invocations.push({ command, payload });
          if (harness.invokeRejects) throw new Error('open_url refused');
        },
      },
    },
  });
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async (_url: string, init?: { body?: string }) => {
      const harness = globalThis.__desktopCheckoutHarness;
      harness.requestBodies.push(JSON.parse(init?.body ?? '{}'));
      return {
        ok: harness.responseStatus >= 200 && harness.responseStatus < 300,
        status: harness.responseStatus,
        text: async () => harness.responseBody,
        json: async () => JSON.parse(harness.responseBody),
        headers: { get: () => null },
      };
    },
  });
  installDocument();
}

const stubSources: Record<string, string> = {
  '@/bootstrap/sentry-defer': `
    export function enqueueSentryCall(fn) {
      fn({ addBreadcrumb: () => {}, captureMessage: () => {}, captureException: () => {} });
    }
  `,
  // The one behavioural knob: which runtime the case is asserting. The real
  // detector has its own coverage in tests/desktop-external-handoff.test.mts,
  // which drives it from a synthesised Tauri window.
  './desktop-runtime': `
    export const isDesktopRuntime = () => globalThis.__desktopCheckoutHarness.desktop;
  `,
  './billing': `
    export const openBillingPortal = async () => {};
    export const prereserveBillingPortalTab = () => null;
    export const requestProBusinessUpgrade = async () => { throw new Error('stub'); };
    export const requestProAnnualSwitch = async () => { throw new Error('stub'); };
    export const requestApiStarterSwitch = async () => { throw new Error('stub'); };
  `,
  './clerk': `
    export const getCurrentClerkUser = () => globalThis.__desktopCheckoutHarness.currentUser;
    export const getClerkToken = async () => 'tok_test';
    export const openSignIn = () => { globalThis.__desktopCheckoutHarness.signInCalls++; };
    export const initClerk = () => globalThis.__desktopCheckoutHarness.initClerk();
    export const isClerkAuthEnabled = () => true;
    export const isClerkReady = () => !globalThis.__desktopCheckoutHarness.hydrationFailed;
    export const getClerkHydrationError = () => null;
  `,
  './analytics': `
    export const trackCheckoutHandoff = () => {};
    export const isAnalyticsHeldForAccountRestore = () => false;
    export const trackCheckoutStart = (_productId, _authed, surface, _attribution, context) => (
      context ?? { eventSurface: surface, origin: { kind: 'dashboard' } }
    );
    export const trackCheckoutUnavailable = () => {};
    export const trackCheckoutEntitlementTimeout = () => {};
  `,
  './auth-state': `
    export const getAuthState = () => ({ user: globalThis.__desktopCheckoutHarness.currentUser, isPending: false });
    export const subscribeAuthState = (listener) => {
      const h = globalThis.__desktopCheckoutHarness;
      h.onAuthState = listener;
      listener({ user: h.currentUser, isPending: h.authPending });
      return () => {};
    };
  `,
  '@/config/products': `
    globalThis.__desktopCheckoutHarness.onProductLoad();
    await globalThis.__desktopCheckoutHarness.productLoad;
    export * from './src/config/products.ts';
  `,
  './checkout-attempt': `
    export const saveCheckoutAttempt = (attempt) => { globalThis.__desktopCheckoutHarness.attempt = attempt; };
    export const loadCheckoutAttempt = () => null;
    export { clearCheckoutAttempt } from './src/services/checkout-attempt.ts';
  `,
  './checkout-error-toast': `
    export const showCheckoutErrorToast = (m) => globalThis.__desktopCheckoutHarness.errorToasts.push(m);
  `,
  './entitlements': `
    export const isEntitled = () => false;
    export const onEntitlementChange = () => () => {};
    export const getEntitlementState = () => null;
    export const getEntitlementVerificationStatus = () => 'pending';
  `,
  './checkout-banner-state': `
    export const CLASSIC_AUTO_DISMISS_MS = 5000;
    export const EXTENDED_UNLOCK_TIMEOUT_MS = 30000;
    export const ENTITLEMENT_POLL_MS = 1000;
    export const LATE_ACTIVATION_GRACE_MS = 300000;
    export const CLERK_HYDRATION_RETRY_DELAYS_MS = [2000, 5000];
    export const SIGN_IN_REQUIRED_SETTLE_MS = 2000;
    export const maskEmail = (email) => email ?? null;
    export const setCheckoutActivationPending = () => {};
  `,
  './checkout-duplicate-dialog': `
    export const showDuplicateSubscriptionDialog = () => {};
  `,
  './checkout-pending-dialog': `
    export const showCheckoutPendingDialog = () => {};
  `,
  './checkout-plan-names': `
    export const resolvePlanDisplayName = () => 'Pro';
  `,
};

const harnessPlugin: Plugin = {
  name: 'desktop-checkout-harness',
  setup(buildApi) {
    buildApi.onResolve({ filter: /.*/ }, (args) =>
      Object.hasOwn(stubSources, args.path) ? { path: args.path, namespace: 'dch-stub' } : null,
    );
    buildApi.onLoad({ filter: /.*/, namespace: 'dch-stub' }, (args) => ({
      contents: stubSources[args.path],
      loader: 'js',
      // Lets a stub re-export the real module it partially replaces.
      resolveDir: process.cwd(),
    }));
  },
};

async function loadCheckoutModule(): Promise<{
  startCheckout: (productId: string, options?: { referralCode: string }) => Promise<boolean>;
  resumePendingCheckout: () => Promise<boolean>;
  canResumeCheckoutAfterReload: () => boolean;
  initCheckoutWatchers: () => void;
  capturePendingCheckoutIntentFromUrl: () => unknown;
  DESKTOP_CHECKOUT_HANDOFF_MESSAGE: string;
}> {
  const result = await build({
    absWorkingDir: process.cwd(),
    stdin: {
      contents:
        `export { canResumeCheckoutAfterReload } from './src/services/checkout-boot-state.ts';
         export { startCheckout, resumePendingCheckout, initCheckoutWatchers, capturePendingCheckoutIntentFromUrl, DESKTOP_CHECKOUT_HANDOFF_MESSAGE } from './src/services/checkout.ts';`,
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
    define: { 'import.meta.env.VITE_DODO_ENVIRONMENT': '"test_mode"' },
    plugins: [harnessPlugin],
  });
  const dataUrl = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
  return await import(`${dataUrl}#${Date.now()}-${Math.random()}`);
}

// A successful web redirect holds the checkout guard until the page leaves or
// a 15 s timer fires. Return the buyer from the back-forward cache after each
// test so that timer never outlives it.
afterEach(() => {
  const listeners = globalThis.__desktopCheckoutHarness?.pageShowListeners;
  for (const fn of [...(listeners ?? [])]) fn({ persisted: true });
});

const PENDING_CHECKOUT_KEY = 'wm-pending-checkout';
const PRODUCT_ID = 'pdt_0Nbtt71uObulf7fGXhQup';

function pendingIntent(productId = PRODUCT_ID) {
  return { productId, savedByUserId: 'user_1', savedAt: Date.now() };
}

async function deferredResume() {
  resetHarness(false);
  const h = globalThis.__desktopCheckoutHarness;
  const load = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  h.productLoad = load.promise;
  h.onProductLoad = started.resolve;
  const checkout = await loadCheckoutModule();
  checkout.initCheckoutWatchers();
  sessionStorage.setItem(PENDING_CHECKOUT_KEY, JSON.stringify(pendingIntent()));
  const result = checkout.resumePendingCheckout();
  await started.promise;
  return { h, checkout, load, result };
}

describe('pending checkout resume', () => {
  for (const outcome of ['signed in', 'signed out', 'new selection']) {
    it(`waits for session restoration before clearing checkout (${outcome})`, async () => {
      resetHarness(false, { currentUser: null });
      const h = globalThis.__desktopCheckoutHarness;
      h.authPending = true;
      const checkout = await loadCheckoutModule();
      const saved = JSON.stringify({ ...pendingIntent(), savedByUserId: null, discountCode: 'original' });
      sessionStorage.setItem(PENDING_CHECKOUT_KEY, saved);
      checkout.initCheckoutWatchers();
      assert.equal(sessionStorage.getItem(PENDING_CHECKOUT_KEY), saved);
      h.hydrationFailed = true;
      h.onAuthState({ user: null });
      assert.equal(sessionStorage.getItem(PENDING_CHECKOUT_KEY), saved);
      h.hydrationFailed = false;
      if (outcome === 'new selection') {
        window.location.href = `https://tech.worldmonitor.app/dashboard?checkoutProduct=${PRODUCT_ID}&checkoutDiscount=new`;
        checkout.capturePendingCheckoutIntentFromUrl();
      }
      h.currentUser = outcome === 'signed in' ? { id: 'user_1', email: 'buyer@example.com' } : null;
      h.onAuthState({ user: h.currentUser });
      if (outcome === 'signed in') {
        assert.equal(await checkout.resumePendingCheckout(), true);
        assert.equal(h.requestBodies[0]?.productId, PRODUCT_ID);
      } else if (outcome === 'new selection') {
        assert.equal(JSON.parse(sessionStorage.getItem(PENDING_CHECKOUT_KEY)!).discountCode, 'new');
      } else {
        assert.equal(sessionStorage.getItem(PENDING_CHECKOUT_KEY), null);
      }
    });
  }

  it('binds an anonymous handoff before a catalog failure can leave it for another buyer', async () => {
    resetHarness(false, { currentUser: null });
    const h = globalThis.__desktopCheckoutHarness;
    const checkout = await loadCheckoutModule();
    window.location.href = `https://tech.worldmonitor.app/dashboard?checkoutProduct=${PRODUCT_ID}&checkoutReferral=partner123`;
    checkout.capturePendingCheckoutIntentFromUrl();
    h.currentUser = { id: 'user_1', email: 'buyer@example.com' };
    const load = Promise.withResolvers<void>();
    h.productLoad = load.promise;
    h.onProductLoad = () => load.reject(new Error('offline'));
    assert.equal(await checkout.resumePendingCheckout(), false);
    h.productLoad = Promise.resolve();
    h.currentUser = { id: 'user_2', email: 'second@example.com' };
    const returning = await loadCheckoutModule();
    returning.initCheckoutWatchers();
    assert.equal(await returning.resumePendingCheckout(), false);
    assert.equal(h.requestBodies.length, 0);
  });

  it('does not replay a stale selection on manual reload after a failed replacement', async () => {
    resetHarness(false);
    const checkout = await loadCheckoutModule();
    sessionStorage.setItem(PENDING_CHECKOUT_KEY, JSON.stringify(pendingIntent()));
    const write = sessionStorage.setItem.bind(sessionStorage);
    const remove = sessionStorage.removeItem.bind(sessionStorage);
    sessionStorage.setItem = sessionStorage.removeItem = () => { throw new Error('blocked'); };
    window.location.href = `https://tech.worldmonitor.app/dashboard?checkoutProduct=${PRODUCT_ID}&checkoutDiscount=new`;
    checkout.capturePendingCheckoutIntentFromUrl();
    sessionStorage.setItem = write;
    sessionStorage.removeItem = remove;
    Object.defineProperty(window, 'performance', { value: { getEntriesByType: () => [{ type: 'reload' }] } });
    const refreshed = await loadCheckoutModule();
    assert.equal(await refreshed.resumePendingCheckout(), false);
    assert.equal(sessionStorage.getItem(PENDING_CHECKOUT_KEY), null);
    window.location.href = `https://tech.worldmonitor.app/dashboard?checkoutProduct=${PRODUCT_ID}&checkoutDiscount=fresh`;
    refreshed.capturePendingCheckoutIntentFromUrl();
    assert.equal(await refreshed.resumePendingCheckout(), true);
    assert.equal(globalThis.__desktopCheckoutHarness.requestBodies[0]?.discountCode, 'fresh');
  });

  it('purges a reload-stale selection during canResumeCheckoutAfterReload before hosted recovery can resurrect it', async () => {
    for (const blockedRemoval of [false, true]) {
      resetHarness(false, { currentUser: null });
      sessionStorage.setItem(PENDING_CHECKOUT_KEY, JSON.stringify({ ...pendingIntent(), savedByUserId: null }));
      const remove = sessionStorage.removeItem.bind(sessionStorage);
      if (blockedRemoval) {
        sessionStorage.removeItem = () => { throw new DOMException('Blocked', 'SecurityError'); };
      }
      Object.defineProperty(window, 'performance', {
        configurable: true,
        value: { getEntriesByType: () => [{ type: 'reload' }] },
      });
      const refreshed = await loadCheckoutModule();
      assert.equal(refreshed.canResumeCheckoutAfterReload(), !blockedRemoval);
      if (blockedRemoval) {
        sessionStorage.removeItem = remove;
        assert.equal(refreshed.canResumeCheckoutAfterReload(), true);
      }
      assert.equal(sessionStorage.getItem(PENDING_CHECKOUT_KEY), null);
      // Returning from hosted sign-in arrives as a normal navigation; the purged intent must not resurrect.
      Object.defineProperty(window, 'performance', {
        configurable: true,
        value: { getEntriesByType: () => [{ type: 'navigate' }] },
      });
      globalThis.__desktopCheckoutHarness.currentUser = { id: 'user_2', email: 'second@example.com' };
      const returned = await loadCheckoutModule();
      assert.equal(await returned.resumePendingCheckout(), false);
      assert.equal(globalThis.__desktopCheckoutHarness.requestBodies.length, 0);
    }
  });

  it('fails closed in canResumeCheckoutAfterReload when sessionStorage reads throw', async () => {
    resetHarness(false, { currentUser: null });
    sessionStorage.setItem(PENDING_CHECKOUT_KEY, JSON.stringify({ ...pendingIntent(), savedByUserId: null }));
    const get = sessionStorage.getItem.bind(sessionStorage);
    sessionStorage.getItem = () => { throw new DOMException('Blocked', 'SecurityError'); };
    const checkout = await loadCheckoutModule();
    assert.equal(checkout.canResumeCheckoutAfterReload(), false);
    sessionStorage.getItem = get;
    assert.equal(checkout.canResumeCheckoutAfterReload(), true);
  });

  it('does not wedge canResumeCheckoutAfterReload when sessionStorage is null or removeItem throws on an absent key', async () => {
    resetHarness(false, { currentUser: null });
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: null });
    const noStorage = await loadCheckoutModule();
    assert.equal(noStorage.canResumeCheckoutAfterReload(), true);
    noStorage.initCheckoutWatchers();
    assert.equal(noStorage.canResumeCheckoutAfterReload(), true);

    resetHarness(false, { currentUser: null });
    sessionStorage.removeItem = () => { throw new DOMException('Blocked', 'SecurityError'); };
    const writeBlocked = await loadCheckoutModule();
    writeBlocked.initCheckoutWatchers();
    assert.equal(writeBlocked.canResumeCheckoutAfterReload(), true);
  });

  it('retires an older referral while preserving a fresh handoff at sign-out', async () => {
    resetHarness(false, { currentUser: null });
    const h = globalThis.__desktopCheckoutHarness;
    h.authPending = true;
    localStorage.setItem('wm-referral-capture', JSON.stringify({ code: 'partner123', capturedAt: Date.now() }));
    const checkout = await loadCheckoutModule();
    checkout.initCheckoutWatchers();
    window.location.href = `https://tech.worldmonitor.app/dashboard?checkoutProduct=${PRODUCT_ID}`;
    checkout.capturePendingCheckoutIntentFromUrl();
    h.onAuthState({ user: null });
    h.currentUser = { id: 'user_2', email: 'second@example.com' };
    h.onAuthState({ user: h.currentUser });
    assert.equal(await checkout.resumePendingCheckout(), true);
    assert.equal(h.requestBodies[0]?.referralCode, undefined);
  });

  for (const blockedRemoval of [false, true]) {
    it(`resumes only the latest selection after a failed write (removal blocked: ${blockedRemoval})`, async () => {
      resetHarness(false, { currentUser: null });
      const h = globalThis.__desktopCheckoutHarness;
      h.authPending = true;
      const checkout = await loadCheckoutModule();
      sessionStorage.setItem(PENDING_CHECKOUT_KEY, JSON.stringify({ ...pendingIntent(), savedByUserId: null, discountCode: 'old' }));
      checkout.initCheckoutWatchers();
      const write = sessionStorage.setItem.bind(sessionStorage);
      sessionStorage.setItem = (key, value) => {
        if (key === PENDING_CHECKOUT_KEY) throw new DOMException('Full', 'QuotaExceededError');
        write(key, value);
      };
      const remove = sessionStorage.removeItem.bind(sessionStorage);
      if (blockedRemoval) sessionStorage.removeItem = () => { throw new DOMException('Blocked', 'SecurityError'); };
      window.location.href = `https://tech.worldmonitor.app/dashboard?checkoutProduct=${PRODUCT_ID}&checkoutDiscount=new`;
      checkout.capturePendingCheckoutIntentFromUrl();
      if (!blockedRemoval) assert.equal(sessionStorage.getItem(PENDING_CHECKOUT_KEY), null);
      assert.equal(checkout.canResumeCheckoutAfterReload(), false);
      h.onAuthState({ user: null });
      h.currentUser = { id: 'user_1', email: 'buyer@example.com' };
      h.onAuthState({ user: h.currentUser });
      assert.equal(await checkout.resumePendingCheckout(), true);
      assert.equal(h.requestBodies[0]?.discountCode, 'new');
      assert.equal(checkout.canResumeCheckoutAfterReload(), !blockedRemoval);
      sessionStorage.removeItem = remove;
      assert.equal(checkout.canResumeCheckoutAfterReload(), true);
      assert.equal(sessionStorage.getItem(PENDING_CHECKOUT_KEY), null);
      assert.equal(await checkout.resumePendingCheckout(), false);
    });
  }

  for (const status of [500, 429, 409, 401]) {
    it(`does not restart an attempted checkout on refresh after HTTP ${status}`, async () => {
      resetHarness(false, { responseStatus: status, responseBody: status === 409 ? '{"error":"PAYMENT_IN_PROGRESS"}' : '{}' });
      const h = globalThis.__desktopCheckoutHarness;
      const checkout = await loadCheckoutModule();
      const intent = { ...pendingIntent(), savedAt: Date.now() - 60_000 };
      sessionStorage.setItem(PENDING_CHECKOUT_KEY, JSON.stringify(intent));
      assert.equal(await checkout.resumePendingCheckout(), false);
      assert.equal(h.requestBodies.length, 1);
      if (status === 401) {
        // One retry after reauthentication, without renewing the selection.
        assert.equal(JSON.parse(sessionStorage.getItem(PENDING_CHECKOUT_KEY)!).savedAt, intent.savedAt);
        const afterAuth = await loadCheckoutModule();
        assert.equal(await afterAuth.resumePendingCheckout(), false);
        assert.equal(h.requestBodies.length, 2);
      }
      const refreshed = await loadCheckoutModule();
      refreshed.initCheckoutWatchers();
      assert.equal(await refreshed.resumePendingCheckout(), false);
      assert.equal(h.requestBodies.length, status === 401 ? 2 : 1);
      assert.equal(sessionStorage.getItem(PENDING_CHECKOUT_KEY), null);
    });
  }

  for (const sameBuyer of [true, false]) {
    it(`binds a 401 checkout retry to the original buyer after reload (same buyer: ${sameBuyer})`, async () => {
      resetHarness(false);
      const h = globalThis.__desktopCheckoutHarness;
      const first = await loadCheckoutModule();
      h.responseStatus = 401;
      localStorage.setItem('wm-referral-capture', JSON.stringify({ code: 'partner123', capturedAt: Date.now() }));
      assert.equal(await first.startCheckout(PRODUCT_ID, { referralCode: 'partner123' }), false);
      assert.equal(h.signInCalls, 1);
      const buyer = h.currentUser;
      h.responseStatus = 200;
      h.currentUser = null;
      h.authPending = true;
      const returning = await loadCheckoutModule();
      returning.initCheckoutWatchers();
      h.currentUser = sameBuyer ? buyer : { id: 'user_2', email: 'second@example.com' };
      h.authPending = false;
      h.onAuthState({ user: h.currentUser });
      assert.equal(await returning.resumePendingCheckout(), sameBuyer);
      assert.equal(h.requestBodies.length, sameBuyer ? 2 : 1);
      if (sameBuyer) {
        assert.equal(h.requestBodies[1]?.referralCode, 'partner123');
      } else {
        await returning.startCheckout(PRODUCT_ID);
        assert.equal(h.requestBodies.length, 2);
        assert.equal(h.requestBodies[1]?.referralCode, undefined);
      }
      assert.equal(sessionStorage.getItem(PENDING_CHECKOUT_KEY), null);
    });
  }

  for (const sameBuyer of [true, false]) {
    it(`preserves a buyer-bound 401 reauthRetry across passive session expiry while retiring referral (same buyer: ${sameBuyer})`, async () => {
      resetHarness(false);
      const h = globalThis.__desktopCheckoutHarness;
      const checkout = await loadCheckoutModule();
      checkout.initCheckoutWatchers();
      h.responseStatus = 401;
      localStorage.setItem('wm-referral-capture', JSON.stringify({ code: 'partner123', capturedAt: Date.now() }));
      assert.equal(await checkout.startCheckout(PRODUCT_ID), false);
      assert.equal(h.signInCalls, 1);
      const buyer = h.currentUser;
      // Passive Clerk session expiry emits user: null while modal recovery is in progress.
      h.currentUser = null;
      h.onAuthState({ user: null });
      // Browser-wide referral is retired immediately on session end, while the buyer-bound reauth intent survives.
      assert.equal(localStorage.getItem('wm-referral-capture'), null);
      assert.notEqual(sessionStorage.getItem(PENDING_CHECKOUT_KEY), null);
      // Re-authentication completes in-tab.
      h.responseStatus = 200;
      h.currentUser = sameBuyer ? buyer : { id: 'user_2', email: 'second@example.com' };
      h.onAuthState({ user: h.currentUser });
      assert.equal(await checkout.resumePendingCheckout(), sameBuyer);
      assert.equal(h.requestBodies.length, sameBuyer ? 2 : 1);
      if (sameBuyer) {
        assert.equal(h.requestBodies[1]?.referralCode, 'partner123');
      } else {
        await checkout.startCheckout(PRODUCT_ID);
        assert.equal(h.requestBodies.length, 2);
        assert.equal(h.requestBodies[1]?.referralCode, undefined);
      }
      assert.equal(sessionStorage.getItem(PENDING_CHECKOUT_KEY), null);
    });
  }

  it('clears a 401 reauthRetry intent on explicit sign-out, direct user switch, or unowned savedByUserId', async () => {
    // 1. Explicit sign-out clears even a same-buyer reauthRetry intent.
    resetHarness(false);
    let h = globalThis.__desktopCheckoutHarness;
    let checkout = await loadCheckoutModule();
    checkout.initCheckoutWatchers();
    h.responseStatus = 401;
    assert.equal(await checkout.startCheckout(PRODUCT_ID), false);
    assert.notEqual(sessionStorage.getItem(PENDING_CHECKOUT_KEY), null);
    window.dispatchEvent({ type: 'wm:explicit-sign-out' } as Event);
    assert.equal(sessionStorage.getItem(PENDING_CHECKOUT_KEY), null);

    // 2. Direct user_1 -> user_2 switch clears a reauthRetry intent immediately.
    resetHarness(false);
    h = globalThis.__desktopCheckoutHarness;
    checkout = await loadCheckoutModule();
    checkout.initCheckoutWatchers();
    h.responseStatus = 401;
    assert.equal(await checkout.startCheckout(PRODUCT_ID), false);
    assert.notEqual(sessionStorage.getItem(PENDING_CHECKOUT_KEY), null);
    h.currentUser = { id: 'user_2', email: 'second@example.com' };
    h.onAuthState({ user: h.currentUser });
    assert.equal(sessionStorage.getItem(PENDING_CHECKOUT_KEY), null);

    // 3. user_1 -> null clears a reauthRetry intent owned by another/null user.
    resetHarness(false);
    h = globalThis.__desktopCheckoutHarness;
    checkout = await loadCheckoutModule();
    checkout.initCheckoutWatchers();
    sessionStorage.setItem(PENDING_CHECKOUT_KEY, JSON.stringify({ ...pendingIntent(), reauthRetry: true, savedByUserId: 'user_2' }));
    h.currentUser = null;
    h.onAuthState({ user: null });
    assert.equal(sessionStorage.getItem(PENDING_CHECKOUT_KEY), null);
  });

  it('still saves 401 reauthRetry when passive user -> null fires before the 401 returns, but aborts on explicit sign-out', async () => {
    for (const explicitSignOut of [false, true]) {
      resetHarness(false);
      const h = globalThis.__desktopCheckoutHarness;
      const checkout = await loadCheckoutModule();
      checkout.initCheckoutWatchers();
      h.responseStatus = 401;
      const originalFetch = globalThis.fetch;
      let releaseFetch!: () => void;
      const fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });
      globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
        await fetchGate;
        return originalFetch(...args);
      }) as typeof fetch;
      try {
        const pending = checkout.startCheckout(PRODUCT_ID);
        await new Promise((resolve) => setImmediate(resolve));
        if (explicitSignOut) {
          window.dispatchEvent({ type: 'wm:explicit-sign-out' } as Event);
        }
        h.currentUser = null;
        h.onAuthState({ user: null });
        releaseFetch();
        assert.equal(await pending, false);
        assert.equal(h.signInCalls, explicitSignOut ? 0 : 1);
        assert.equal(sessionStorage.getItem(PENDING_CHECKOUT_KEY) !== null, !explicitSignOut);
      } finally {
        globalThis.fetch = originalFetch;
      }
    }
  });

  it('resumes a current catalog product and clears the intent on success', async () => {
    const { h, load, result } = await deferredResume();
    load.resolve();
    assert.equal(await result, true);
    assert.equal(h.requestBodies[0]?.productId, PRODUCT_ID);
    assert.equal(sessionStorage.getItem(PENDING_CHECKOUT_KEY), null);
  });

  it('drops a plan key and explains recovery without starting checkout', async () => {
    resetHarness(false);
    sessionStorage.setItem(PENDING_CHECKOUT_KEY, JSON.stringify(pendingIntent('pro_monthly')));
    const checkout = await loadCheckoutModule();
    assert.equal(await checkout.resumePendingCheckout(), false);
    assert.equal(globalThis.__desktopCheckoutHarness.requestBodies.length, 0);
    assert.deepEqual(globalThis.__desktopCheckoutHarness.errorToasts, [
      "That product isn't available. Please refresh and try again.",
    ]);
    assert.equal(sessionStorage.getItem(PENDING_CHECKOUT_KEY), null);
  });

  for (const nextUser of [null, { id: 'user_2', email: 'second@example.com' }]) {
    it(`aborts when the account changes to ${nextUser?.id ?? 'signed out'} during product loading`, async () => {
      const { h, load, result } = await deferredResume();
      h.currentUser = nextUser;
      h.onAuthState({ user: nextUser });
      load.resolve();
      assert.equal(await result, false);
      assert.equal(h.requestBodies.length, 0);
      assert.equal(h.signInCalls, 0);
      assert.equal(sessionStorage.getItem(PENDING_CHECKOUT_KEY), null);
    });
  }

  it('does not revive a checkout after sign-out and sign-in to the same account', async () => {
    const { h, load, result } = await deferredResume();
    const user = h.currentUser;
    h.currentUser = null;
    h.onAuthState({ user: null });
    h.currentUser = user;
    h.onAuthState({ user });
    load.resolve();
    assert.equal(await result, false);
    assert.equal(h.requestBodies.length, 0);
    assert.equal(sessionStorage.getItem(PENDING_CHECKOUT_KEY), null);
  });

  it('leaves a replacement intent intact while the previous product is loading', async () => {
    const { h, checkout, load, result } = await deferredResume();
    window.location.href = `https://tech.worldmonitor.app/dashboard?checkoutProduct=${PRODUCT_ID}&checkoutDiscount=new-discount`;
    checkout.capturePendingCheckoutIntentFromUrl();
    const replacement = sessionStorage.getItem(PENDING_CHECKOUT_KEY);
    load.resolve();
    assert.equal(await result, false);
    assert.equal(h.requestBodies.length, 0);
    assert.equal(sessionStorage.getItem(PENDING_CHECKOUT_KEY), replacement);
  });

  it('reports a failed products load and keeps the intent for retry', async () => {
    const { h, load, result } = await deferredResume();
    const saved = sessionStorage.getItem(PENDING_CHECKOUT_KEY);
    load.reject(new TypeError('Failed to fetch dynamically imported module'));
    assert.equal(await result, false);
    assert.equal(h.requestBodies.length, 0);
    assert.equal(h.errorToasts.length, 1);
    assert.match(h.errorToasts[0]!, /temporarily unavailable/i);
    assert.equal(sessionStorage.getItem(PENDING_CHECKOUT_KEY), saved);
  });

  it('does not show a product-load error for an intent canceled by sign-out', async () => {
    const { h, load, result } = await deferredResume();
    h.currentUser = null;
    h.onAuthState({ user: null });
    load.reject(new TypeError('Failed to fetch dynamically imported module'));
    assert.equal(await result, false);
    assert.deepEqual(h.errorToasts, []);
    assert.equal(sessionStorage.getItem(PENDING_CHECKOUT_KEY), null);
  });
});

describe('startCheckout on desktop (#5911)', () => {
  it('opens the hosted checkout in the OS browser instead of replacing the app', async () => {
    resetHarness(true);
    const checkout = await loadCheckoutModule();

    assert.equal(await checkout.startCheckout('pro_monthly'), true);

    assert.deepEqual(globalThis.__desktopCheckoutHarness.invocations, [
      { command: 'open_url', payload: { url: HOSTED_CHECKOUT_URL } },
    ]);
    // The reported bug, stated as a negative: the WebView must not navigate.
    assert.deepEqual(globalThis.__desktopCheckoutHarness.assignedUrls, []);
    assert.deepEqual(globalThis.__desktopCheckoutHarness.openedWindows, []);
  });

  it('asks Dodo to return the buyer to the web dashboard, not to tauri://localhost', async () => {
    resetHarness(true);
    const checkout = await loadCheckoutModule();

    await checkout.startCheckout('pro_monthly');

    const [body] = globalThis.__desktopCheckoutHarness.requestBodies;
    assert.equal(body?.returnUrl, 'https://worldmonitor.app/dashboard?wm_checkout=return&wm_src=desktop');
  });

  it('reports a checkout error instead of claiming success when nothing opened', async () => {
    // The bug this guards: openExternalUrl used to swallow the failure and
    // resolve, so the caller toasted "check your browser" and returned true
    // for a paid-for session that never opened anywhere.
    resetHarness(true, { invokeRejects: true });
    const checkout = await loadCheckoutModule();

    assert.equal(await checkout.startCheckout('pro_monthly'), false);
    // The /pro fallback launch lands after the account digest; wait for it so
    // it cannot leak into the next test's harness.
    await waitForInvocations(2);

    const harness = globalThis.__desktopCheckoutHarness;
    assert.equal(harness.invocations.length, 2);
    assert.deepEqual(harness.toasts, [], 'must not announce a handoff that did not happen');
    assert.equal(harness.errorToasts.length, 1, 'the failure must reach the user');
    // Still no WebView navigation — the failure path must not reintroduce it.
    assert.deepEqual(harness.assignedUrls, []);
  });

  it('keeps the signed-out redirect out of the WebView', async () => {
    await settleOpens();
    // The branch a desktop user takes before signing in. It routes through
    // runNoUserPath's injected navigate, which was left on
    // window.location.assign by the first cut of this fix.
    resetHarness(true, { currentUser: null });
    const checkout = await loadCheckoutModule();

    assert.equal(await checkout.startCheckout('pro_monthly'), false);
    await waitForInvocations(1);

    const harness = globalThis.__desktopCheckoutHarness;
    assert.deepEqual(harness.assignedUrls, [], 'the app must not be replaced by /pro');
    assert.deepEqual(harness.invocations, [
      {
        command: 'open_url',
        payload: { url: 'https://worldmonitor.app/pro?wm_checkout_handoff=desktop' },
      },
    ]);
  });

  it('asks /pro to confirm the account when the app session failed to load', async () => {
    await settleOpens();
    resetHarness(true, { currentUser: null, initClerk: async () => { throw new Error('clerk down'); } });
    const checkout = await loadCheckoutModule();

    assert.equal(await checkout.startCheckout('pro_monthly'), false);
    await waitForInvocations(1);

    assert.deepEqual(globalThis.__desktopCheckoutHarness.invocations, [
      {
        command: 'open_url',
        payload: { url: 'https://worldmonitor.app/pro?wm_checkout_handoff=desktop&wm_checkout_account=unknown' },
      },
    ]);
  });

  it('asks /pro to confirm the account when the app session is still loading', async () => {
    await settleOpens();
    resetHarness(true, { currentUser: null, initClerk: () => new Promise(() => {}) });
    const checkout = await loadCheckoutModule();
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      assert.equal(await checkout.startCheckout('pro_monthly'), false);
      await settleOpens();
      assert.deepEqual(globalThis.__desktopCheckoutHarness.invocations, [], 'waits for the session first');
      mock.timers.tick(3_000);
      await waitForInvocations(1);
    } finally {
      mock.timers.reset();
    }

    assert.deepEqual(globalThis.__desktopCheckoutHarness.invocations, [
      {
        command: 'open_url',
        payload: { url: 'https://worldmonitor.app/pro?wm_checkout_handoff=desktop&wm_checkout_account=unknown' },
      },
    ]);
  });

  it('keeps the checkout-error pricing fallback out of the WebView', async () => {
    await settleOpens();
    // renderCheckoutErrorSurface's fallbackToPricingPage arm — the other
    // window.location.assign that survived the first cut.
    resetHarness(true, { responseStatus: 500, responseBody: '{"error":"boom"}' });
    const checkout = await loadCheckoutModule();

    assert.equal(await checkout.startCheckout('pro_monthly'), false);
    await waitForInvocations(1);

    const harness = globalThis.__desktopCheckoutHarness;
    assert.deepEqual(harness.assignedUrls, []);
    // #10342: a signed-in app names its account so /pro can catch a
    // checkout on a different browser session.
    assert.deepEqual(harness.invocations, [
      {
        command: 'open_url',
        payload: { url: `https://worldmonitor.app/pro?wm_checkout_handoff=desktop&wm_checkout_account=${USER_1_ACCOUNT}` },
      },
    ]);
  });

  it('does not open a checkout WebView when the native browser launch fails', async () => {
    await settleOpens();
    // Checkout must not open a WebView and then invite a duplicate retry.
    resetHarness(true, { invokeRejects: true });
    const checkout = await loadCheckoutModule();

    assert.equal(await checkout.startCheckout('pro_monthly'), false);

    await waitForInvocations(2);
    const harness = globalThis.__desktopCheckoutHarness;
    assert.equal(harness.invocations.length, 2, 'hosted checkout and default pricing fallback both attempted native launch');
    assert.deepEqual(harness.openedWindows, [], 'hosted checkout requires a native browser');
    assert.deepEqual(harness.toasts, [], 'must not claim a successful native launch');
    assert.equal(harness.errorToasts.length, 1);
  });

  it('tells the buyer where checkout went and that nothing redirects back', async () => {
    // Without this the click is indistinguishable from a dead button: the app
    // window is unchanged and the browser may open behind a fullscreen app.
    resetHarness(true);
    const checkout = await loadCheckoutModule();

    await checkout.startCheckout('pro_monthly');

    assert.deepEqual(globalThis.__desktopCheckoutHarness.toasts, [
      checkout.DESKTOP_CHECKOUT_HANDOFF_MESSAGE,
    ]);
  });

});

describe('startCheckout on web is unchanged (#5911 regression guard)', () => {
  // A web redirect arms the guard-release timer; keep it off the real clock.
  beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
  afterEach(() => mock.timers.reset());

  it('still navigates the top window and never touches the native bridge', async () => {
    resetHarness(false);
    const checkout = await loadCheckoutModule();

    assert.equal(await checkout.startCheckout('pro_monthly'), true);

    assert.deepEqual(globalThis.__desktopCheckoutHarness.assignedUrls, [HOSTED_CHECKOUT_URL]);
    assert.deepEqual(globalThis.__desktopCheckoutHarness.invocations, []);
    assert.deepEqual(globalThis.__desktopCheckoutHarness.toasts, []);
  });

  it('keeps returning the buyer to the origin they started from', async () => {
    resetHarness(false);
    const checkout = await loadCheckoutModule();

    await checkout.startCheckout('pro_monthly');

    const [body] = globalThis.__desktopCheckoutHarness.requestBodies;
    // The variant host, NOT the canonical origin — this is what proves the
    // desktop swap is conditional rather than unconditional.
    const attempt = globalThis.__desktopCheckoutHarness.attempt;
    assert.equal(attempt?.buyerKey, deriveActivationAccountKey('user_1'));
    assert.ok(attempt.returnId);
    assert.equal(body?.returnUrl, `https://tech.worldmonitor.app/dashboard?wm_checkout=return&wm_checkout_attempt=${attempt.returnId}`);
  });
});

// `location.assign` only starts navigation: the dashboard stays clickable
// until Dodo's page loads. Releasing the guard on return let a second click
// create a second Dodo session (same-account pairs 1-3 s apart in
// checkoutSessionEvents).
describe('startCheckout on web holds the guard through the redirect', () => {
  beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
  afterEach(() => mock.timers.reset());

  function firePageShow(persisted: boolean): void {
    for (const fn of [...globalThis.__desktopCheckoutHarness.pageShowListeners]) fn({ persisted });
  }

  it('refuses a second checkout while the redirect is in progress', async () => {
    resetHarness(false);
    const checkout = await loadCheckoutModule();

    assert.equal(await checkout.startCheckout('pro_monthly'), true);
    assert.equal(await checkout.startCheckout('pro_monthly'), false);
    assert.equal(await checkout.startCheckout('api_starter'), false);

    assert.equal(globalThis.__desktopCheckoutHarness.requestBodies.length, 1);
    assert.deepEqual(globalThis.__desktopCheckoutHarness.assignedUrls, [HOSTED_CHECKOUT_URL]);
  });

  it('re-enables checkout when the buyer comes back through the back-forward cache', async () => {
    resetHarness(false);
    const checkout = await loadCheckoutModule();

    assert.equal(await checkout.startCheckout('pro_monthly'), true);
    firePageShow(false);
    assert.equal(await checkout.startCheckout('pro_monthly'), false, 'a non-restored pageshow is not a return');
    firePageShow(true);
    assert.equal(await checkout.startCheckout('pro_monthly'), true);
    assert.equal(globalThis.__desktopCheckoutHarness.requestBodies.length, 2);
  });

  it('releases checkout when the redirect never leaves the page', async () => {
    resetHarness(false);
    const checkout = await loadCheckoutModule();

    assert.equal(await checkout.startCheckout('pro_monthly'), true);
    mock.timers.tick(14_999);
    assert.equal(await checkout.startCheckout('pro_monthly'), false);
    mock.timers.tick(1);
    assert.equal(await checkout.startCheckout('pro_monthly'), true);
    assert.equal(globalThis.__desktopCheckoutHarness.requestBodies.length, 2);
  });

  it('does not hold the guard after a desktop handoff, which leaves the app open', async () => {
    resetHarness(true);
    const checkout = await loadCheckoutModule();

    assert.equal(await checkout.startCheckout('pro_monthly'), true);
    assert.equal(await checkout.startCheckout('pro_monthly'), true);
    assert.equal(globalThis.__desktopCheckoutHarness.invocations.length, 2);
  });
});

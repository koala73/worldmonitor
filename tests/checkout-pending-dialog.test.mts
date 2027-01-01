/**
 * #4438 — pending-payment dialog wiring in startCheckout.
 *
 * Drives the real src/services/checkout.ts through esbuild (mirroring
 * checkout-overlay-lifecycle.test.mts), stubbing the heavy deps but using the
 * REAL checkout-errors taxonomy so the PAYMENT_IN_PROGRESS 409 -> payment_in_progress
 * mapping (U3) is exercised end to end. The dialog itself is stubbed — its DOM
 * rendering mirrors the sibling checkout-duplicate-dialog.ts, which is likewise
 * stubbed in the overlay test (the project tests dialog WIRING here, DOM by parity).
 *
 * Asserts the three U4 acceptance scenarios:
 *   - a PAYMENT_IN_PROGRESS block shows the dialog and does NOT navigate
 *   - "Start new checkout" (onConfirm) re-invokes with bypassPendingGuard:true and navigates
 *   - "Cancel" (onDismiss) is inert — no navigation, no second request
 */

import assert from 'node:assert/strict';
import { deriveActivationAccountKey } from '../shared/activation-account-key';
import { afterEach, describe, it } from 'node:test';
// A successful web redirect holds the checkout guard until the page leaves
// or a 15 s timer fires. Return the buyer from the back-forward cache after
// each test so that timer never outlives it.
type PageShowListener = (event: { persisted: boolean }) => void;
const pageShowListeners = new Set<PageShowListener>();
afterEach(() => {
  for (const fn of [...pageShowListeners]) fn({ persisted: true });
  pageShowListeners.clear();
});

import { build, type Plugin } from 'esbuild';
import { DODO_PRODUCTS } from '../src/config/products.generated';

interface PendingDialogOptions {
  planDisplayName: string;
  onConfirm: () => void;
  onDismiss: () => void;
}

interface HarnessState {
  fetchBodies: Array<Record<string, unknown>>;
  assignedUrls: string[];
  handoffs: string[];
  outcomes: string[];
  dialogCalls: PendingDialogOptions[];
  clearAttemptReasons: string[];
  entitlementTimeoutCount: number;
  existingPro?: boolean;
  userId?: string;
  notifyAuth?: () => void;
  activationPending?: boolean;
  openSignInCalls: number;
  sentryMessages: Array<{ message: string; options: Record<string, unknown> }>;
  signedIn: boolean;
  clerkReady: boolean;
  clerkHydrationError: { name: string; message: string } | null;
}

declare global {
  // eslint-disable-next-line no-var
  var __pendingDialogHarness: HarnessState;
}

const PENDING_BODY = JSON.stringify({
  error: 'PAYMENT_IN_PROGRESS',
  message: 'A Pro Monthly payment is already in progress for this account',
  pendingPayment: { planKey: 'pro_monthly', displayName: 'Pro Monthly', occurredAt: 1 },
});

const BYPASS_URL = 'https://checkout.dodopayments.com/session/cks_bypass0000000000000000';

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

function installBrowserGlobals(): void {
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: new MemoryStorage(),
  });
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: new MemoryStorage(),
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      addEventListener: (type: string, fn: PageShowListener) => {
        if (type === 'pageshow') pageShowListeners.add(fn);
      },
      removeEventListener: (type: string, fn: PageShowListener) => {
        if (type === 'pageshow') pageShowListeners.delete(fn);
      },
      setInterval: () => 1,
      clearInterval: () => {},
      location: {
        href: 'https://worldmonitor.app/dashboard',
        origin: 'https://worldmonitor.app',
        pathname: '/dashboard',
        search: '',
        hash: '',
        assign: (url: string) => {
          globalThis.__pendingDialogHarness.assignedUrls.push(url);
        },
      },
      history: { replaceState: () => {} },
    },
  });
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async (_input: string, init?: RequestInit) => {
      const body = typeof init?.body === 'string'
        ? JSON.parse(init.body)
        : (init?.body as Record<string, unknown>);
      globalThis.__pendingDialogHarness.fetchBodies.push(body);
      // With the override flag the backend skips the pending guard -> 200 + url.
      if (body && body.bypassPendingGuard === true) {
        // Both json() and text() are modelled: a real Response exposes both,
        // and the success path reads text() so a non-JSON 200 cannot throw an
        // engine-specific DOMException (WORLDMONITOR-XV).
        return {
          ok: true,
          status: 200,
          json: async () => ({ checkout_url: BYPASS_URL }),
          text: async () => JSON.stringify({ checkout_url: BYPASS_URL }),
          headers: { get: () => null },
        };
      }
      // Otherwise the guard fires: a 409 PAYMENT_IN_PROGRESS block.
      return {
        ok: false,
        status: 409,
        text: async () => PENDING_BODY,
        headers: { get: () => null },
      };
    },
  });
}

function resetHarness(): void {
  globalThis.__pendingDialogHarness = {
    fetchBodies: [],
    assignedUrls: [],
    handoffs: [],
    outcomes: [],
    dialogCalls: [],
    clearAttemptReasons: [],
    entitlementTimeoutCount: 0,
    openSignInCalls: 0,
    sentryMessages: [],
    signedIn: true,
    clerkReady: true,
    clerkHydrationError: null,
  };
  installBrowserGlobals();
}

const stubSources: Record<string, string> = {
  '@/bootstrap/sentry-defer': `
    export function enqueueSentryCall(fn) {
      fn({
        addBreadcrumb: () => {},
        captureMessage: (message, options) => {
          globalThis.__pendingDialogHarness.sentryMessages.push({ message, options });
        },
        captureException: () => {},
      });
    }
  `,
  './billing': `
    export const openBillingPortal = async () => {};
    export const prereserveBillingPortalTab = () => null;
    export const requestProBusinessUpgrade = async () => { throw new Error('stub'); };
    export const requestProAnnualSwitch = async () => { throw new Error('stub'); };
    export const requestApiStarterSwitch = async () => { throw new Error('stub'); };
  `,
  './clerk': `
    export const getCurrentClerkUser = () => (
      globalThis.__pendingDialogHarness.signedIn
        ? { id: globalThis.__pendingDialogHarness.userId ?? 'user_1', email: 'pro@example.com' }
        : null
    );
    export const getClerkToken = async () => 'tok_test';
    export const openSignIn = () => {
      globalThis.__pendingDialogHarness.openSignInCalls += 1;
    };
    export const initClerk = async () => {
      if (!globalThis.__pendingDialogHarness.clerkReady) {
        throw new Error(globalThis.__pendingDialogHarness.clerkHydrationError?.message ?? 'clerk failed');
      }
    };
    export const isClerkAuthEnabled = () => true;
    export const isClerkReady = () => globalThis.__pendingDialogHarness.clerkReady;
    export const getClerkHydrationError = () => globalThis.__pendingDialogHarness.clerkHydrationError;
  `,
  // Funnel analytics (#4931): checkout.ts fires trackCheckoutStart on entry.
  // Stubbed so the real analytics module (which imports billing/clerk exports
  // these stubs don't provide) stays out of the bundle; the facade's own
  // behavior is covered by tests/secondary-startup.test.mts.
  './analytics': `
    export const track = event => globalThis.__pendingDialogHarness.outcomes.push(event);
    export const trackCheckoutHandoff = (id) => globalThis.__pendingDialogHarness.handoffs.push(id);
    export const trackCheckoutStart = () => {};
    export const trackCheckoutUnavailable = () => globalThis.__pendingDialogHarness.outcomes.push('checkout-unavailable');
    export const trackCheckoutEntitlementTimeout = () => {
      globalThis.__pendingDialogHarness.entitlementTimeoutCount =
        (globalThis.__pendingDialogHarness.entitlementTimeoutCount ?? 0) + 1;
    };
  `,
  // #5911 pulled the desktop detector into checkout.ts (desktop routes
  // checkout to the OS browser). Stubbed so these web-path suites STATE their
  // runtime rather than inferring it from a synthesised window.
  './desktop-runtime': `
    export const isDesktopRuntime = () => false;
  `,
  './auth-state': `
    export const getAuthState = () => ({
      user: globalThis.__pendingDialogHarness.signedIn
        ? { id: globalThis.__pendingDialogHarness.userId ?? 'user_1', email: 'pro@example.com', name: 'Pro', role: 'free' }
        : null,
      isPending: false,
    });
    export const subscribeAuthState = (listener) => {
      const harness = globalThis.__pendingDialogHarness;
      harness.notifyAuth = () => listener(getAuthState());
      return () => { harness.notifyAuth = undefined; };
    };
  `,
  './checkout-attempt': `
    export const saveCheckoutAttempt = () => {};
    export const loadCheckoutAttempt = () => null;
    export const clearCheckoutAttempt = (reason) => {
      globalThis.__pendingDialogHarness.clearAttemptReasons.push(reason);
    };
  `,
  './checkout-error-toast': `
    export const showCheckoutErrorToast = () => {};
  `,
  './checkout-no-user-policy': `
    // Mirrors the real module's inline-signin sequencing (persist BEFORE
    // sign-in); the ordering itself is owned by
    // tests/checkout-no-user-policy.test.mts against the real function.
    export const runNoUserPath = (_fallbackToPricingPage, handlers) => {
      handlers.persistIntent();
      handlers.persistAttempt();
      handlers.openSignIn();
    };
  `,
  './checkout-sentry-policy': `
    export const shouldSkipSentryForAction = () => false;
    export const CHECKOUT_REPORT_KIND = 'checkout_request_failed';
    export const buildCheckoutReportTags = (input) => ({
      component: 'dodo-checkout',
      action: input.action,
      code: input.code,
      kind: CHECKOUT_REPORT_KIND,
    });
    export const buildCheckoutReportFingerprint = (input) => ['checkout-error', input.surface, input.action, input.code];
  `,
  './entitlements': `
    export const isEntitled = () => Boolean(globalThis.__pendingDialogHarness.existingPro);
    export const onEntitlementChange = () => () => {};
    export const getEntitlementState = () => globalThis.__pendingDialogHarness.existingPro
      ? { planKey: 'pro_monthly', features: { desktopKeyAccess: true, apiAccess: false } }
      : null;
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
    export const setCheckoutActivationPending = (pending) => { globalThis.__pendingDialogHarness.activationPending = pending; };
  `,
  './referral-capture': `
    export const loadActiveReferral = () => null;
    // Re-exported real, never faked: startCheckout gates its outgoing
    // referral on this, so a stub that always returns true would make any
    // referral assertion in this harness vacuous (#6493).
    export { isAffiliateCode, clearReferralOnAttribution } from './src/services/referral-capture.ts';
  `,
  './checkout-duplicate-dialog': `
    export const showDuplicateSubscriptionDialog = () => {};
  `,
  './checkout-pending-dialog': `
    export const showCheckoutPendingDialog = (options) => {
      globalThis.__pendingDialogHarness.dialogCalls.push(options);
    };
  `,
  './checkout-plan-names': `
    export const resolvePlanDisplayName = () => 'Pro Monthly';
  `,
};

const pendingDialogPlugin: Plugin = {
  name: 'pending-dialog-harness',
  setup(buildApi) {
    buildApi.onResolve({ filter: /.*/ }, (args) => {
      if (Object.hasOwn(stubSources, args.path)) {
        return { path: args.path, namespace: 'pending-stub' };
      }
      return null;
    });
    buildApi.onLoad({ filter: /.*/, namespace: 'pending-stub' }, (args) => ({
      contents: stubSources[args.path],
      loader: 'js',
      // Lets a stub re-export the real module it partially replaces.
      resolveDir: process.cwd(),
    }));
  },
};

async function loadCheckoutModule(): Promise<{
  startCheckout: (
    productId: string,
    options?: { discountCode?: string; referralCode?: string; bypassPendingGuard?: boolean },
    behavior?: { fallbackToPricingPage?: boolean },
  ) => Promise<boolean>;
  showCheckoutSuccess: typeof import('../src/services/checkout').showCheckoutSuccess;
}> {
  const result = await build({
    absWorkingDir: process.cwd(),
    stdin: {
      contents: `export { startCheckout, showCheckoutSuccess } from './src/services/checkout.ts';`,
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
    define: { 'import.meta.env.VITE_DODO_ENVIRONMENT': '"test_mode"' },
    plugins: [pendingDialogPlugin],
  });
  const code = result.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
  return await import(`${dataUrl}#${Date.now()}-${Math.random()}`);
}

// Let the fire-and-forget onConfirm re-call settle.
const flush = () => new Promise((r) => setTimeout(r, 25));

describe('checkout pending-payment dialog wiring (#4438)', () => {
  for (const [error, outcome] of [
    ['ACTIVE_SUBSCRIPTION_EXISTS', 'checkout-active-subscription'],
    ['UNKNOWN_CONFLICT', 'checkout-unavailable'],
  ] as const) {
    it(`reports only ${outcome} for a 409 with ${error}`, async () => {
      resetHarness();
      globalThis.fetch = async () => Response.json({ error }, { status: 409 });
      const checkout = await loadCheckoutModule();
      await checkout.startCheckout('prod_monthly');
      assert.deepEqual(globalThis.__pendingDialogHarness.outcomes, [outcome]);
    });
  }

  it('shows the dialog and does NOT navigate on a PAYMENT_IN_PROGRESS block', async () => {
    resetHarness();
    const checkout = await loadCheckoutModule();

    const opened = await checkout.startCheckout('prod_monthly');
    const harness = globalThis.__pendingDialogHarness;

    assert.deepEqual(harness.handoffs, []);
    assert.deepEqual(harness.outcomes, ['checkout-payment-pending']);
    assert.equal(opened, false, 'a blocked checkout does not open');
    assert.equal(harness.assignedUrls.length, 0, 'must not navigate while a payment is pending');
    assert.equal(harness.dialogCalls.length, 1, 'the pending dialog is shown exactly once');
    assert.equal(harness.dialogCalls[0].planDisplayName, 'Pro Monthly');
    // Attempt is preserved (recoverable) — not cleared like the duplicate-sub path.
    assert.equal(harness.clearAttemptReasons.length, 0, 'the checkout attempt is preserved for retry');
  });

  it('re-invokes checkout with bypassPendingGuard and navigates on confirm', async () => {
    resetHarness();
    const checkout = await loadCheckoutModule();

    await checkout.startCheckout('prod_monthly');
    const harness = globalThis.__pendingDialogHarness;
    assert.equal(harness.dialogCalls.length, 1);

    harness.dialogCalls[0].onConfirm();
    await flush();

    assert.equal(harness.fetchBodies.length, 2, 'confirm issues a second checkout request');
    assert.equal(harness.fetchBodies[1].bypassPendingGuard, true, 'the retry carries the override flag');
    assert.deepEqual(harness.handoffs, ['prod_monthly']);
    assert.deepEqual(harness.assignedUrls, [BYPASS_URL], 'the override navigates to the hosted checkout');
  });

  it('is inert on cancel — no navigation, no second request', async () => {
    resetHarness();
    const checkout = await loadCheckoutModule();

    await checkout.startCheckout('prod_monthly');
    const harness = globalThis.__pendingDialogHarness;

    harness.dialogCalls[0].onDismiss();
    await flush();

    assert.equal(harness.fetchBodies.length, 1, 'cancel does not issue another request');
    assert.equal(harness.assignedUrls.length, 0, 'cancel does not navigate');
  });

  for (const scenario of ['free', 'Pro', 'account switch', 'sign-out', 'delayed activation']) it(`handles activation while awaiting access (${scenario})`, async () => {
    resetHarness();
    const harness = globalThis.__pendingDialogHarness;
    harness.existingPro = scenario === 'Pro';
    const changingAccount = scenario === 'account switch' || scenario === 'sign-out';
    const checkout = await loadCheckoutModule();

    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    const prevRaf = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const win = globalThis.window as unknown as Record<string, unknown>;
    const prevSetTimeout = win.setTimeout;
    const prevClearTimeout = win.clearTimeout;
    win.setTimeout = (fn: () => void, ms: number) => {
      timers.push({ fn, ms });
      return timers.length;
    };
    win.clearTimeout = () => {};
    let removed = false;
    const makeEl = () => ({
      id: '',
      className: '',
      textContent: '',
      innerHTML: '',
      type: '',
      style: {} as Record<string, string>,
      setAttribute: () => {},
      addEventListener: () => {},
      appendChild: () => {},
      remove: () => { removed = true; },
    });
    const mounted: ReturnType<typeof makeEl>[] = [];
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: {
        getElementById: () => null,
        createElement: () => makeEl(),
        body: { appendChild: (el: ReturnType<typeof makeEl>) => mounted.push(el) },
      },
    });
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      configurable: true,
      writable: true,
      value: (cb: () => void) => { cb(); return 1; },
    });

    try {
      checkout.showCheckoutSuccess({
        waitForEntitlement: true,
        buyerKey: deriveActivationAccountKey('user_1')!,
        productId: changingAccount || scenario === 'delayed activation' ? DODO_PRODUCTS.PRO_MONTHLY : DODO_PRODUCTS.API_STARTER_MONTHLY,
        email: 'pro@example.com',
      });
      const timeoutTimer = timers.find((t) => t.ms === 30_000);
      assert.ok(timeoutTimer, '30s entitlement timeout timer must be registered');
      if (scenario === 'delayed activation') {
        harness.existingPro = true;
        const before = timers.length;
        timeoutTimer.fn(); // The final access check succeeds, but the tab stays open.
        const banner = mounted[0]!;
        assert.equal(banner.textContent, 'Premium activated.');
        assert.equal(harness.activationPending, false);
        assert.equal(harness.entitlementTimeoutCount, 0);
        const dismiss = timers.slice(before).find(t => t.ms === 5000);
        assert.ok(dismiss, 'confirmed access should dismiss the banner even without a reload');
        dismiss.fn();
        assert.equal(banner.style.opacity, '0');
        return;
      }
      if (changingAccount) {
        harness.signedIn = scenario === 'account switch';
        harness.userId = 'user_2';
        harness.existingPro = true;
        harness.notifyAuth!();
        assert.equal(removed, true);
        assert.equal(harness.activationPending, false);
        assert.equal(harness.notifyAuth, undefined);
        timeoutTimer.fn();
        assert.equal(harness.entitlementTimeoutCount, 0);
        return;
      }
      timeoutTimer.fn();
      assert.equal(globalThis.__pendingDialogHarness.entitlementTimeoutCount, 1);
      const report = globalThis.__pendingDialogHarness.sentryMessages.at(-1);
      assert.equal(report?.message, 'Checkout entitlement-activation timeout');
      assert.equal((report?.options.tags as Record<string, string>)?.timeout_reason, 'entitlement_pending');
    } finally {
      win.setTimeout = prevSetTimeout;
      win.clearTimeout = prevClearTimeout;
      if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
      else Reflect.deleteProperty(globalThis, 'document');
      if (prevRaf) Object.defineProperty(globalThis, 'requestAnimationFrame', prevRaf);
      else Reflect.deleteProperty(globalThis, 'requestAnimationFrame');
    }
  });

  it('1HT: renders sign-in-required CTA and diagnostic Sentry payload when Clerk confirms signed out', async () => {
    resetHarness();
    globalThis.__pendingDialogHarness.signedIn = false;
    globalThis.__pendingDialogHarness.clerkReady = true;
    const checkout = await loadCheckoutModule();

    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    const prevRaf = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
    const timers: Array<{ id: number; fn: () => void; ms: number; cleared: boolean }> = [];
    const win = globalThis.window as unknown as Record<string, unknown>;
    const prevSetTimeout = win.setTimeout;
    const prevClearTimeout = win.clearTimeout;
    win.setTimeout = (fn: () => void, ms: number) => {
      const id = timers.length + 1;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    };
    win.clearTimeout = (id: number) => {
      const t = timers.find((item) => item.id === id);
      if (t) t.cleared = true;
    };
    type MockEl = {
      tag: string;
      id: string;
      textContent: string;
      innerHTML: string;
      type: string;
      style: Record<string, string>;
      attrs: Record<string, string>;
      children: MockEl[];
      listeners: Record<string, () => void>;
      setAttribute: (k: string, v: string) => void;
      addEventListener: (ev: string, fn: () => void) => void;
      appendChild: (child: MockEl) => void;
      remove: () => void;
    };
    let banner: MockEl | null = null;
    const makeEl = (tag: string): MockEl => {
      const el: MockEl = {
        tag,
        id: '',
        textContent: '',
        innerHTML: '',
        type: '',
        style: {},
        attrs: {},
        children: [],
        listeners: {},
        setAttribute: (k, v) => { el.attrs[k] = v; },
        addEventListener: (ev, fn) => { el.listeners[ev] = fn; },
        appendChild: (child) => { el.children.push(child); },
        remove: () => {},
      };
      return el;
    };
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: {
        getElementById: () => null,
        createElement: (tag: string) => makeEl(tag),
        body: { appendChild: (el: MockEl) => { banner = el; } },
      },
    });
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      configurable: true,
      writable: true,
      value: (cb: () => void) => { cb(); return 1; },
    });

    try {
      checkout.showCheckoutSuccess({
        waitForEntitlement: true,
        returnTrigger: 'provider-status',
        hadCheckoutAttempt: false,
      });
      const settleTimer = timers.find((t) => t.ms === 2_000 && !t.cleared);
      assert.ok(settleTimer, '2s sign-in-required settle timer must be scheduled');
      settleTimer.fn();

      assert.equal(banner?.attrs['data-entitlement-state'], 'sign-in-required');
      const signInBtn = banner?.children.find((c) => c.tag === 'button' && c.textContent === 'Sign in');
      assert.ok(signInBtn, 'Sign in CTA button must be rendered');
      signInBtn.listeners.click?.();
      assert.equal(globalThis.__pendingDialogHarness.openSignInCalls, 1);

      const report = globalThis.__pendingDialogHarness.sentryMessages.at(-1);
      assert.equal((report?.options.tags as Record<string, string>)?.timeout_reason, 'signed_out_after_checkout');
      assert.equal((report?.options.tags as Record<string, string>)?.return_trigger, 'provider-status');
      assert.equal((report?.options.tags as Record<string, string>)?.had_checkout_attempt, 'false');
      assert.deepEqual(report?.options.fingerprint, ['dodo-checkout', 'entitlement-timeout', 'signed_out_after_checkout']);
    } finally {
      win.setTimeout = prevSetTimeout;
      win.clearTimeout = prevClearTimeout;
      if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
      else Reflect.deleteProperty(globalThis, 'document');
      if (prevRaf) Object.defineProperty(globalThis, 'requestAnimationFrame', prevRaf);
      else Reflect.deleteProperty(globalThis, 'requestAnimationFrame');
    }
  });
});

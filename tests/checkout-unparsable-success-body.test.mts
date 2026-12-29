/**
 * End-to-end regression for WORLDMONITOR-XV: POST /api/create-checkout
 * answered HTTP 200 with a body that was not valid JSON.
 *
 * The old success path ran a bare `await resp.json()`, so the parse threw a
 * raw browser DOMException (Safari: `SyntaxError: The string did not match
 * the expected pattern.`, code 12). That exception skipped the deliberately
 * built contract-violation reporter and landed in the generic catch, which
 * meant the event was tagged `action: exception`, carried NO upstream
 * snapshot, and was phrased differently by every browser engine — so one
 * bug fragmented across a Sentry fingerprint per engine and nothing
 * recorded what the 200 body actually was.
 *
 * Drives the REAL startCheckout through an esbuild stub harness (mirroring
 * tests/checkout-overlay-lifecycle.test.mts) with the REAL checkout-errors
 * and checkout-sentry-policy modules bundled in, so parsing, redaction and
 * the emit policy are all genuinely exercised rather than stubbed.
 */

import assert from 'node:assert/strict';
import { deriveActivationAccountKey } from '../shared/activation-account-key.ts';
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

interface CapturedReport {
  message: string;
  level?: string;
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
}

interface HarnessState {
  reports: CapturedReport[];
  assignedUrls: string[];
  checkoutEffects: string[];
  toastMessages: string[];
  fetchCalls: number;
  currentUser: { id: string; email: string } | null;
  /** Body + headers the stub fetch should answer the create-checkout POST with. */
  responseBody: string;
  responseHeaders: Record<string, string>;
  responseStatus: number;
  /** When set, text() rejects — models a stream that dies mid-read. */
  failBodyRead?: boolean;
}

declare global {
  // eslint-disable-next-line no-var
  var __xvHarness: HarnessState;
}

class MemoryStorage {
  private readonly store = new Map<string, string>();
  constructor(private readonly onSet?: (key: string) => void) {}
  getItem(key: string): string | null {
    return this.store.has(key) ? (this.store.get(key) as string) : null;
  }
  setItem(key: string, value: string): void {
    this.store.set(key, String(value));
    this.onSet?.(key);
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
    value: new MemoryStorage((key) => globalThis.__xvHarness.checkoutEffects.push(`session:${key}`)),
  });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: new MemoryStorage() });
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
          globalThis.__xvHarness.assignedUrls.push(url);
          globalThis.__xvHarness.checkoutEffects.push(`navigate:${url}`);
        },
      },
      history: { replaceState: () => {} },
    },
  });
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async () => {
      const harness = globalThis.__xvHarness;
      harness.fetchCalls += 1;
      // A faithful Response double: real ones always expose text(), and
      // text() never rejects on a malformed payload — only json() does.
      // That asymmetry is the whole point of the fix.
      return {
        ok: harness.responseStatus >= 200 && harness.responseStatus < 300,
        status: harness.responseStatus,
        text: async () => {
          if (harness.failBodyRead) throw new TypeError('network error');
          return harness.responseBody;
        },
        json: async () => JSON.parse(harness.responseBody),
        headers: { get: (name: string) => harness.responseHeaders[name.toLowerCase()] ?? null },
      };
    },
  });
}

function resetHarness(
  responseBody: string,
  responseHeaders: Record<string, string> = {},
  currentUser: HarnessState['currentUser'] = { id: 'user_1', email: 'pro@example.com' },
  responseStatus = 200,
): void {
  globalThis.__xvHarness = {
    reports: [],
    assignedUrls: [],
    checkoutEffects: [],
    toastMessages: [],
    fetchCalls: 0,
    currentUser,
    responseBody,
    responseHeaders,
    responseStatus,
  };
  installBrowserGlobals();
}

const stubSources: Record<string, string> = {
  // Records the full Sentry payload so the test can assert on tags + extra.
  '@/bootstrap/sentry-defer': `
    export function enqueueSentryCall(fn) {
      fn({
        addBreadcrumb: () => {},
        captureMessage: (message, payload) => globalThis.__xvHarness.reports.push({ message, ...payload }),
        captureException: (err, payload) => globalThis.__xvHarness.reports.push({ message: String(err && err.message || err), ...payload }),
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
    export const getCurrentClerkUser = () => globalThis.__xvHarness.currentUser;
    export const getClerkToken = async () => 'tok_test';
    export const openSignIn = () => globalThis.__xvHarness.checkoutEffects.push('openSignIn');
    export const initClerk = async () => {};
    export const isClerkAuthEnabled = () => true;
    export const isClerkReady = () => true;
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
  // #5911 pulled the desktop detector into checkout.ts (desktop routes
  // checkout to the OS browser). Stubbed so these web-path suites STATE their
  // runtime rather than inferring it from a synthesised window.
  './desktop-runtime': `
    export const isDesktopRuntime = () => false;
  `,
  './auth-state': `
    export const getAuthState = () => ({ user: globalThis.__xvHarness.currentUser, isPending: false });
    export const subscribeAuthState = () => () => {};
  `,
  './checkout-error-toast': `
    export const showCheckoutErrorToast = (message) => globalThis.__xvHarness.toastMessages.push(message);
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
    export const showCheckoutPendingDialog = () => {};
  `,
  './checkout-plan-names': `
    export const resolvePlanDisplayName = () => 'Pro';
  `,
};

const harnessPlugin: Plugin = {
  name: 'xv-harness',
  setup(buildApi) {
    buildApi.onResolve({ filter: /.*/ }, (args) =>
      Object.hasOwn(stubSources, args.path) ? { path: args.path, namespace: 'xv-stub' } : null,
    );
    buildApi.onLoad({ filter: /.*/, namespace: 'xv-stub' }, (args) => ({
      contents: stubSources[args.path],
      loader: 'js',
      // Lets a stub re-export the real module it partially replaces.
      resolveDir: process.cwd(),
    }));
  },
};

type CheckoutArgs = Parameters<typeof import('../src/services/checkout.ts').startCheckout>;
async function loadCheckoutModule(): Promise<{
  startCheckout(productId: string, options?: CheckoutArgs[1], behavior?: CheckoutArgs[2]): Promise<boolean>;
}> {
  const result = await build({
    absWorkingDir: process.cwd(),
    stdin: {
      contents: `export { startCheckout } from './src/services/checkout.ts';`,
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

function soleReport(): CapturedReport {
  const { reports } = globalThis.__xvHarness;
  assert.equal(reports.length, 1, `expected exactly one Sentry report, got ${reports.length}`);
  return reports[0];
}

describe('signed-out checkout production wiring', () => {
  it('redirects without persisting checkout state on the default path', async () => {
    resetHarness('', {}, null);
    const checkout = await loadCheckoutModule();

    assert.equal(await checkout.startCheckout('prod_monthly'), false);
    assert.deepEqual(globalThis.__xvHarness.checkoutEffects, [
      'navigate:https://worldmonitor.app/pro',
    ]);
  });

  it('persists intent and attempt before opening inline sign-in', async () => {
    resetHarness('', {}, null);
    const checkout = await loadCheckoutModule();
    const onAttemptSaved = () => globalThis.__xvHarness.checkoutEffects.push('notifyRetry');

    assert.equal(
      await checkout.startCheckout(
        'prod_monthly',
        undefined,
        { fallbackToPricingPage: false, onAttemptSaved },
      ),
      false,
    );
    assert.deepEqual(globalThis.__xvHarness.checkoutEffects, [
      'session:wm-pending-checkout',
      'session:wm-last-checkout-attempt',
      'notifyRetry',
      'openSignIn',
    ]);
  });
});

it('keeps the original payment return and retry target when the second checkout is blocked', async () => {
  resetHarness(JSON.stringify({ error: 'PAYMENT_IN_PROGRESS', pendingPayment: { planKey: 'pro_monthly' } }), {}, undefined, 409);
  const checkout = await loadCheckoutModule();
  const key = 'wm-last-checkout-attempt';
  const original = {
    version: 2, productId: 'prod_monthly', returnId: 'original', buyerKey: deriveActivationAccountKey('user_1'),
    startedAt: Date.now() - 1000, context: { eventSurface: 'dashboard', origin: { kind: 'dashboard' } },
  };
  sessionStorage.setItem(key, JSON.stringify(original));
  let retryTarget;
  assert.equal(await checkout.startCheckout('prod_yearly', undefined, {
    fallbackToPricingPage: false, onAttemptSaved: attempt => { retryTarget = attempt; },
  }), false);
  assert.equal(globalThis.__xvHarness.fetchCalls, 1);
  assert.deepEqual(JSON.parse(sessionStorage.getItem(key)!), original);
  assert.deepEqual(retryTarget, original);
});

it('keeps retry ownership on the last saved attempt when a storage write fails', async (t) => {
  resetHarness('unreadable');
  const checkout = await loadCheckoutModule();
  const key = 'wm-last-checkout-attempt';
  sessionStorage.setItem(key, 'previous');
  const write = t.mock.method(sessionStorage, 'setItem', () => { throw new Error('Quota exceeded'); });
  const onAttemptSaved = t.mock.fn();
  const behavior = { fallbackToPricingPage: false, onAttemptSaved };
  assert.equal(await checkout.startCheckout('prod_monthly', undefined, behavior), false);
  assert.equal(globalThis.__xvHarness.fetchCalls, 1);
  assert.equal(sessionStorage.getItem(key), 'previous');
  assert.equal(onAttemptSaved.mock.callCount(), 0);
  write.mock.restore();
  assert.equal(await checkout.startCheckout('prod_monthly', undefined, behavior), false);
  assert.equal(onAttemptSaved.mock.callCount(), 1);
  assert.equal(sessionStorage.getItem(key), JSON.stringify(onAttemptSaved.mock.calls[0].arguments[0]));
});

describe('create-checkout 200 with an unparsable body (WORLDMONITOR-XV)', () => {
  it('reports the contract violation instead of letting the parse error escape', async () => {
    // An HTML interstitial served with 200 — the shape a middlebox or edge
    // challenge produces, and what a bare resp.json() choked on.
    resetHarness('<!DOCTYPE html><html>Attention Required</html>', {
      'cf-ray': 'a00d6f7b7b9bfb0a-IAD',
      server: 'cloudflare',
    });
    const checkout = await loadCheckoutModule();

    assert.equal(await checkout.startCheckout('prod_monthly'), false);
    // The graceful surface for this behavior is the pricing page; what must
    // never happen is navigating somewhere derived from the broken payload.
    assert.deepEqual(globalThis.__xvHarness.assignedUrls, ['https://worldmonitor.app/pro']);

    const report = soleReport();
    // The decisive assertion: `exception` here means the DOMException escaped
    // to the generic catch again, which is the bug.
    assert.equal(report.tags?.action, 'unparsable-success-body');
    assert.notEqual(report.tags?.action, 'exception');
    assert.equal(report.tags?.code, 'service_unavailable');
    assert.equal(report.extra?.httpStatus, 200);
    assert.equal(report.extra?.serverMessage, 'Server returned 200 with a non-JSON body');
  });

  it('attaches the upstream snapshot so the next occurrence names its emitter', async () => {
    // Without this the event says only "a parse failed" — not whether the
    // 200 was HTML, empty or truncated, nor which layer produced it. That
    // blindness is what made the original event unresolvable.
    resetHarness('<!DOCTYPE html><html>Attention Required</html>', {
      'cf-ray': 'a00d6f7b7b9bfb0a-IAD',
      server: 'cloudflare',
      'x-vercel-id': 'iad1::xyz789',
    });
    const checkout = await loadCheckoutModule();
    await checkout.startCheckout('prod_monthly');

    const report = soleReport();
    const upstream = report.extra?.upstream as Record<string, unknown> | undefined;
    assert.ok(upstream, 'upstream snapshot missing from the report');
    assert.equal(upstream.cfRay, 'a00d6f7b7b9bfb0a-IAD');
    assert.equal(upstream.server, 'cloudflare');
    assert.equal(upstream.vercelId, 'iad1::xyz789');
    assert.ok(
      String(upstream.bodySnippet).includes('Attention Required'),
      'body snippet must show what the 200 actually contained',
    );
    // cf-ray and server are promoted to tags so the emitter is filterable
    // without opening the event (WORLDMONITOR-RN).
    assert.equal(report.tags?.cfRay, 'a00d6f7b7b9bfb0a-IAD');
    assert.equal(report.tags?.upstreamServer, 'cloudflare');
  });

  it('never ships anonymous_claim_token to Sentry, even from a truncated body', async () => {
    // A body cut mid-transit still parses as unparsable and still gets
    // snapshotted — so the claim token the success payload carries (bearer
    // proof persisted to localStorage) must be redacted on the way out.
    resetHarness('{"anonymous_claim_token":"tok_live_SECRET123","checkout_url":"https://checkout.dod');
    const checkout = await loadCheckoutModule();
    await checkout.startCheckout('prod_monthly');

    const snippet = String((soleReport().extra?.upstream as Record<string, unknown>).bodySnippet);
    assert.ok(!snippet.includes('tok_live_SECRET123'), 'claim token leaked to Sentry');
    assert.ok(snippet.includes('[redacted]'));
    assert.ok(snippet.includes('anonymous_claim_token'), 'field presence is still diagnostic');
  });

  it('empty 200 body is reported, not swallowed', async () => {
    resetHarness('');
    const checkout = await loadCheckoutModule();

    assert.equal(await checkout.startCheckout('prod_monthly'), false);
    const report = soleReport();
    assert.equal(report.tags?.action, 'unparsable-success-body');
    // No snippet for an empty body — undefined is filterable in Sentry, and
    // its absence alongside the headers is itself the "body was empty" signal.
    assert.equal((report.extra?.upstream as Record<string, unknown>).bodySnippet, undefined);
  });

  it('a well-formed 200 missing checkout_url keeps its own distinct action tag', async () => {
    // Control: the two contract violations must stay separable, because one
    // points at the transport and the other at the relay payload.
    resetHarness('{"ok":true}', { server: 'Vercel' });
    const checkout = await loadCheckoutModule();

    assert.equal(await checkout.startCheckout('prod_monthly'), false);
    const report = soleReport();
    assert.equal(report.tags?.action, 'missing-checkout-url');
    assert.equal(report.extra?.serverMessage, 'Server returned 200 without a usable checkout_url');
    assert.equal((report.extra?.upstream as Record<string, unknown>).server, 'Vercel');
  });

  it('a parsed 200 reports key names only — no payload values reach Sentry', async () => {
    // The highest-exposure path: safeHostedCheckoutUrl rejected an untrusted
    // host, so the body is a COMPLETE successful payload. Its field set comes
    // from the Dodo SDK, which we do not control, so nothing value-level may
    // ship — not the claim token, not the session id.
    resetHarness(
      JSON.stringify({
        session_id: 'cks_live_9f2b7c1d4e',
        checkout_url: 'https://unexpected-host.example/pay/abc',
        anonymous_claim_token: 'tok_live_SECRET123',
      }),
    );
    const checkout = await loadCheckoutModule();

    assert.equal(await checkout.startCheckout('prod_monthly'), false);
    const report = soleReport();
    assert.equal(report.tags?.action, 'missing-checkout-url');
    const upstream = report.extra?.upstream as Record<string, unknown>;
    assert.deepEqual(upstream.bodyKeys, ['anonymous_claim_token', 'checkout_url', 'session_id']);
    assert.equal(upstream.bodySnippet, undefined);
    const serialized = JSON.stringify(report);
    assert.ok(!serialized.includes('tok_live_SECRET123'), 'claim token leaked to Sentry');
    assert.ok(!serialized.includes('cks_live_9f2b7c1d4e'), 'session id leaked to Sentry');
    assert.ok(!serialized.includes('unexpected-host.example'), 'rejected URL leaked to Sentry');
  });

  it('distinguishes an empty body from one that is merely unparseable', async () => {
    // Two different upstream faults; a shared message would erase which.
    resetHarness('');
    let checkout = await loadCheckoutModule();
    await checkout.startCheckout('prod_monthly');
    assert.equal(soleReport().extra?.serverMessage, 'Server returned 200 with an empty body');

    resetHarness('<html>nope</html>');
    checkout = await loadCheckoutModule();
    await checkout.startCheckout('prod_monthly');
    assert.equal(soleReport().extra?.serverMessage, 'Server returned 200 with a non-JSON body');
  });

  it('does not call valid-but-non-object JSON a non-JSON body', async () => {
    resetHarness('[]');
    const checkout = await loadCheckoutModule();
    await checkout.startCheckout('prod_monthly');

    const report = soleReport();
    assert.equal(report.tags?.action, 'unparsable-success-body');
    assert.equal(
      report.extra?.serverMessage,
      'Server returned 200 with a JSON body that is not an object',
    );
  });

  it('preserves the original exception when the response body cannot be read', async () => {
    // A response whose stream dies mid-read is not an empty response. The
    // original error, stack, and cause must reach the exception reporter.
    resetHarness('');
    globalThis.__xvHarness.failBodyRead = true;
    const checkout = await loadCheckoutModule();

    assert.equal(await checkout.startCheckout('prod_monthly'), false);
    const report = soleReport();
    assert.equal(report.tags?.action, 'exception');
    assert.equal(report.message, 'network error');
    assert.equal(report.extra?.serverMessage, 'network error');
    assert.equal(report.extra?.upstream, undefined);
  });

  it('a valid success payload still navigates and reports nothing', async () => {
    // Guards against the fix turning a working checkout into an error path.
    resetHarness('{"checkout_url":"https://checkout.dodopayments.com/session/cks_ok0000000000000000000"}');
    const checkout = await loadCheckoutModule();

    assert.equal(await checkout.startCheckout('prod_monthly'), true);
    assert.deepEqual(globalThis.__xvHarness.assignedUrls, [
      'https://checkout.dodopayments.com/session/cks_ok0000000000000000000',
    ]);
    assert.equal(globalThis.__xvHarness.reports.length, 0);
  });

  it('still persists the anonymous claim token on a successful checkout', async () => {
    // The token read moved behind the null check; prove it did not regress.
    resetHarness(
      '{"checkout_url":"https://checkout.dodopayments.com/session/cks_ok0000000000000000000","anonymous_claim_token":"tok_live_KEEP"}',
    );
    const checkout = await loadCheckoutModule();

    assert.equal(await checkout.startCheckout('prod_monthly'), true);
    assert.equal(
      (globalThis.localStorage as unknown as MemoryStorage).getItem('wm-anon-claim-token'),
      'tok_live_KEEP',
    );
  });
});

describe('create-checkout provider cooldown', () => {
  it('keeps Retry-After in the typed error and blocks repeated provider calls', async () => {
    resetHarness(
      JSON.stringify({
        error: 'CHECKOUT_RATE_LIMITED',
        message: 'Checkout is temporarily rate limited. Retry shortly.',
      }),
      { 'retry-after': '10' },
      { id: 'user_1', email: 'pro@example.com' },
      429,
    );
    const checkout = await loadCheckoutModule();

    assert.equal(
      await checkout.startCheckout(
        'prod_monthly',
        undefined,
        { fallbackToPricingPage: false },
      ),
      false,
    );
    assert.equal(globalThis.__xvHarness.fetchCalls, 1);
    assert.match(globalThis.__xvHarness.toastMessages.at(-1) ?? '', /wait 10 seconds/i);
    const report = soleReport();
    assert.equal(report.tags?.code, 'rate_limited');
    assert.equal(report.level, 'info');
    assert.equal(report.extra?.retryAfterSeconds, 10);

    assert.equal(
      await checkout.startCheckout(
        'prod_monthly',
        undefined,
        { fallbackToPricingPage: false },
      ),
      false,
    );
    assert.equal(globalThis.__xvHarness.fetchCalls, 1, 'cooldown click must stay local');
    assert.match(globalThis.__xvHarness.toastMessages.at(-1) ?? '', /wait 10 seconds/i);
  });

  it('honours the idempotency conflict cooldown without calling the buyer rate limited', async () => {
    // The transport replays with the SAME Idempotency-Key, so a retry that
    // races a still-running first attempt gets 409 `idempotency_conflict` with
    // `Retry-After: 2`. That wait was previously discarded: the classifier
    // populated retryAfterSeconds only for 429, so the caller had nothing to
    // set a cooldown from and an immediate re-click went back into the same
    // lock. The Cloudflare 52x widening makes the race reachable, since those
    // statuses mean the origin DID receive the request.
    resetHarness(
      JSON.stringify({
        error: 'idempotency_conflict',
        message: 'A request with this Idempotency-Key is still being processed. Retry shortly.',
      }),
      { 'retry-after': '2' },
      { id: 'user_1', email: 'pro@example.com' },
      409,
    );
    const checkout = await loadCheckoutModule();

    assert.equal(
      await checkout.startCheckout('prod_monthly', undefined, { fallbackToPricingPage: false }),
      false,
    );
    assert.equal(globalThis.__xvHarness.fetchCalls, 1);

    const report = soleReport();
    assert.equal(report.tags?.code, 'service_unavailable');
    assert.equal(report.extra?.retryAfterSeconds, 2, 'the wait must survive classification');

    // Copy stays honest: a conflict is not a rate limit, and the buyer is not
    // told the product is unavailable either.
    const toast = globalThis.__xvHarness.toastMessages.at(-1) ?? '';
    assert.doesNotMatch(toast, /rate limited/i);
    assert.doesNotMatch(toast, /isn't available/i);

    // The cooldown holds: a second click is absorbed locally rather than
    // hitting the edge and drawing the same conflict again.
    assert.equal(
      await checkout.startCheckout('prod_monthly', undefined, { fallbackToPricingPage: false }),
      false,
    );
    assert.equal(globalThis.__xvHarness.fetchCalls, 1, 'cooldown click must stay local');

    // And the blocked click must not acquire rate-limit wording on the way out.
    // The pre-flight gate replays a synthesized error to explain the wait, and
    // it synthesized a 429 unconditionally — so honouring the conflict's
    // Retry-After would have reintroduced the false message one click later,
    // in the one place the first assertion above cannot see.
    const blockedToast = globalThis.__xvHarness.toastMessages.at(-1) ?? '';
    assert.doesNotMatch(blockedToast, /rate limited/i);
    assert.match(blockedToast, /temporarily unavailable/i);
  });
});

/**
 * #10342: a desktop "Upgrade to Pro" hands checkout to the OS browser, where
 * /pro creates it with the BROWSER's Clerk session. When that session is a
 * different account from the desktop app's, the purchase used to unlock the
 * browser account while the return page told the buyer the app would update.
 *
 * The handoff now names the desktop account (a digest of its Clerk id), and
 * /pro must not start that checkout until the buyer either switches to the
 * desktop account or confirms upgrading the browser account instead.
 *
 * Drives the real `startCheckout` and `tryResumeCheckoutFromUrl` with the same
 * esbuild + happy-dom fixture as `pro-checkout-feedback.test.mts`.
 */
import assert from 'node:assert/strict';
import { deriveActivationAccountKey } from '../shared/activation-account-key';
import { createHash } from 'node:crypto';
import { afterEach, before, it, mock } from 'node:test';
import { build } from 'esbuild';
import { Window } from 'happy-dom';

const DESKTOP_USER = 'user_desktop_a';
const BROWSER_USER = 'user_browser_b';

function digest(userId: string): string {
  return createHash('sha256').update(`wm-desktop-checkout:${userId}`).digest('hex').slice(0, 16);
}

let moduleUrl: string;
let browser: Window;
const originalGlobals = new Map<string, PropertyDescriptor | undefined>();

before(async () => {
  const result = await build({
    entryPoints: ['pro-test/src/services/checkout.ts'],
    define: { 'import.meta.env': '{"VITE_CHECKOUT_AUTH_EXPERIMENT":"on"}' },
    bundle: true, write: false, format: 'esm', platform: 'browser',
    plugins: [{ name: 'checkout-fixtures', setup(builder) {
      builder.onResolve({ filter: /^(\.\/clerk|@sentry\/react)$/ }, args => ({ path: args.path, namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({
        contents: args.path === './clerk'
          ? `export class SiteDataBlockedError extends Error { name = 'SiteDataBlockedError'; }
             export const SITE_DATA_BLOCKED_MESSAGE = 'site data blocked';
             export const ensureClerk = () => globalThis.__checkoutFixture.clerk();
             export const setAuthReturnUrls = (urls) => { globalThis.__checkoutFixture.authReturnUrls.push(urls); };
             export const registerSignUpEscapeFunnel = () => {};`
          : 'export const captureException = () => {}; export const captureMessage = () => {};',
      }));
    } }],
  });
  moduleUrl = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
});

afterEach(async () => {
  mock.timers.reset();
  await browser?.happyDOM.abort();
  mock.restoreAll();
  for (const [key, descriptor] of originalGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  originalGlobals.clear();
});

async function fixture(options: {
  browserUser: string | null;
  href?: string;
  responses?: Response[];
  onGetToken?: (state: { user: unknown }) => void;
  failSignIn?: boolean;
  createdAt?: Date;
}) {
  mock.method(console, 'error', () => {});
  mock.timers.enable({ apis: ['setTimeout'] });
  const href = options.href ?? 'https://www.worldmonitor.app/pro#pricing';
  browser = new Window({ url: href });
  const state = {
    user: options.browserUser
      ? { id: options.browserUser, primaryEmailAddress: { emailAddress: 'b@example.com' }, createdAt: options.createdAt }
      : null,
  };
  const navigations: string[] = [];
  const signIns: Array<{ forceRedirectUrl?: string; signUpForceRedirectUrl?: string }> = [];
  const authReturnUrls: unknown[] = [];
  const signUps: Array<{ forceRedirectUrl?: string; signInForceRedirectUrl?: string }> = [];
  const bodies: Array<Record<string, unknown>> = [];
  let signOuts = 0;
  const replacedUrls: string[] = [];
  const analyticsEvents: Array<{ event: string; data?: Record<string, unknown> }> = [];
  const globals: Record<string, unknown> = {
    document: browser.document,
    sessionStorage: browser.sessionStorage,
    requestAnimationFrame: (callback: () => void) => { callback(); return 1; },
    window: {
      innerWidth: 390,
      localStorage: browser.localStorage,
      navigator: { locks: { request: async (_key: string, _options: unknown, fn: (lock: object) => unknown) => fn({}) } },
      addEventListener: () => {},
      removeEventListener: () => {},
      location: {
        href,
        search: new URL(href).search,
        pathname: new URL(href).pathname,
        hash: new URL(href).hash,
        assign: (url: string) => navigations.push(url),
      },
      history: { replaceState: (_s: unknown, _t: string, url: string) => { replacedUrls.push(url); } },
      sessionStorage: browser.sessionStorage,
      umami: { track: (event: string, data?: Record<string, unknown>) => { analyticsEvents.push({ event, data }); } },
      setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
      clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
      setInterval: browser.setInterval.bind(browser), clearInterval: browser.clearInterval.bind(browser),
    },
    fetch: async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return options.responses?.shift() ?? Response.json({ checkout_url: 'https://checkout.dodopayments.com/test' });
    },
    __checkoutFixture: { authReturnUrls, clerk: async () => ({
      get user() { return state.user; },
      session: { getToken: async () => { options.onGetToken?.(state); return 'synthetic-token'; } },
      openSignIn: (intent: { forceRedirectUrl?: string; signUpForceRedirectUrl?: string }) => {
        signIns.push(intent);
        if (options.failSignIn) throw new Error('sign-in unavailable');
      },
      openSignUp: (intent: { forceRedirectUrl?: string; signInForceRedirectUrl?: string }) => { signUps.push(intent); },
      // Clerk navigates to its after-sign-out URL unless given a callback.
      signOut: async (callback?: () => void) => {
        signOuts++;
        state.user = null;
        if (callback) callback();
        else navigations.push('/after-sign-out');
      },
    }) },
  };
  for (const [key, value] of Object.entries(globals)) {
    originalGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const checkout = await import(`${moduleUrl}#${Math.random()}`);
  return { checkout, navigations, signIns, signUps, bodies, signOuts: () => signOuts, state, replacedUrls, analyticsEvents, authReturnUrls };
}

const dialog = () => document.querySelector('[role="dialog"]');
const button = (label: RegExp) => [...document.querySelectorAll('[role="dialog"] button')]
  .find((el) => label.test(el.textContent ?? '')) as HTMLButtonElement | undefined;

// crypto.subtle.digest settles on the libuv thread pool, and setTimeout is
// mocked here, so poll with setImmediate under a wall-clock deadline: a busy
// CI runner can take more event-loop turns than any fixed count allows.
async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = performance.now() + 5_000;
  while (!condition() && performance.now() < deadline) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(condition(), label);
}

const proProduct = 'pdt_0Nbtt71uObulf7fGXhQup';

it('opens signup directly once assigned and carries the same plan through the sign-in alternative', async () => {
  const f = await fixture({ browserUser: null });
  const draw = mock.method(Math, 'random', () => 0.9);
  await f.checkout.startCheckout(proProduct, { discountCode: 'SAVE' });
  assert.equal(f.signUps.length, 1);
  assert.equal(f.signUps[0]!.forceRedirectUrl, f.signUps[0]!.signInForceRedirectUrl);
  assert.deepEqual(f.analyticsEvents.map(e => e.event), ['checkout-start', 'checkout-auth-assigned', 'checkout-auth-shown']);
  assert.equal(f.analyticsEvents[1]!.data?.authArm, 'signup');
  assert.equal(f.bodies.length, 0);
  draw.mock.mockImplementation(() => 0.1);
  await f.checkout.startCheckout(proProduct, { discountCode: 'SAVE' });
  assert.equal(f.signUps.length, 2);
  assert.equal(f.analyticsEvents.filter(e => e.event === 'checkout-auth-assigned').length, 1);
  window.location.search = new URL(f.signUps[1]!.signInForceRedirectUrl!).search;
  f.state.user = { id: BROWSER_USER, primaryEmailAddress: { emailAddress: 'test@example.com' }, createdAt: undefined };
  await f.checkout.tryResumeCheckoutFromUrl();
  assert.equal(f.bodies[0]?.productId, proProduct);
  assert.equal(f.bodies[0]?.discountCode, 'SAVE');
  assert.deepEqual(f.bodies[0]?.authExperiment, JSON.parse(browser.localStorage.getItem('wm-checkout-auth-v1')!));
  assert.equal(f.replacedUrls[0]?.includes('wm_checkout_attempt'), false);
  const attemptId = new URL(f.signUps[1]!.forceRedirectUrl!).searchParams.get('wm_checkout_attempt');
  assert.ok(attemptId);
  assert.equal(JSON.stringify(f.bodies[0]).includes(attemptId), false);
  const signedIn = f.analyticsEvents.filter(e => e.data?.surface === 'pro-resume' || e.event === 'checkout-handoff');
  assert.deepEqual(signedIn.map(e => e.event), ['checkout-start', 'checkout-handoff']);
  assert.ok(signedIn.every(e => !Object.hasOwn(e.data!, 'authArm')));
});

for (const stale of ['older', 'missing']) {
  it(`resumes checkout with an ID that is ${stale} without binding the newer same-plan modal`, async () => {
    const f = await fixture({ browserUser: null });
    mock.method(Math, 'random', () => 0.9);
    await f.checkout.startCheckout(proProduct);
    await f.checkout.startCheckout(proProduct);
    const pending = browser.sessionStorage.getItem('wm-checkout-auth-v1');
    const url = new URL(f.signUps[0]!.forceRedirectUrl!);
    if (stale === 'missing') url.searchParams.delete('wm_checkout_attempt');
    window.location.search = url.search;
    f.state.user = { id: BROWSER_USER, primaryEmailAddress: { emailAddress: 'test@example.com' }, createdAt: undefined };
    await f.checkout.tryResumeCheckoutFromUrl();
    assert.equal(f.bodies[0]?.productId, proProduct);
    assert.equal(f.bodies[0]?.authExperiment, undefined);
    assert.equal(browser.sessionStorage.getItem('wm-checkout-auth-v1'), pending);
  });
}

for (const retry of ['matching', 'different account', 'different plan', 'expired']) {
  it(`bounds attribution after a rate-limited sign-in return: ${retry}`, async () => {
    const f = await fixture({ browserUser: null, responses: [Response.json({}, { status: 429 })] });
    mock.method(Math, 'random', () => 0.9);
    await f.checkout.startCheckout(proProduct);
    window.location.search = new URL(f.signUps[0]!.forceRedirectUrl!).search;
    f.state.user = { id: BROWSER_USER, primaryEmailAddress: { emailAddress: 'test@example.com' }, createdAt: undefined };
    await f.checkout.tryResumeCheckoutFromUrl();
    const assigned = JSON.parse(browser.localStorage.getItem('wm-checkout-auth-v1')!);
    assert.deepEqual(f.bodies[0]?.authExperiment, assigned);
    if (retry === 'different account') f.state.user.id = DESKTOP_USER;
    const later = Date.now() + (retry === 'expired' ? 3_600_000 : 600_000);
    mock.method(Date, 'now', () => later);
    await f.checkout.startCheckout(retry === 'different plan' ? 'another-plan' : proProduct);
    assert.equal(f.bodies.length, 2);
    assert.deepEqual(f.bodies[1]?.authExperiment, retry === 'matching' ? assigned : undefined);
    if (retry === 'matching') assert.equal(browser.sessionStorage.getItem('wm-checkout-auth-v1'), null);
  });
}

for (const failSignIn of [false, true]) {
  it(`preserves a pending web retry when desktop sign-in ${failSignIn ? 'fails' : 'opens'}`, async () => {
    const f = await fixture({ browserUser: null, failSignIn });
    const key = 'wm-checkout-auth-v1';
    const pending = JSON.stringify({ productId: proProduct, userId: BROWSER_USER, started: Date.now(), arm: 'signup' });
    browser.sessionStorage.setItem(key, pending);
    const attempt = f.checkout.startCheckout(proProduct, { desktopHandoff: { account: digest(DESKTOP_USER) } });
    await waitFor(() => !!button(/sign in/i), 'desktop chooser');
    button(/sign in/i)!.click();
    await attempt;
    assert.equal(f.signIns.length, 1);
    assert.equal(browser.sessionStorage.getItem(key), pending);
  });
}

for (const cancel of [false, true]) {
  it(`omits the arm after sign-in during the chooser on ${cancel ? 'cancel' : 'selection'}`, async () => {
    const f = await fixture({ browserUser: null });
    mock.method(Math, 'random', () => 0.1);
    const attempt = f.checkout.startCheckout(proProduct);
    await waitFor(() => !!button(/sign in/i), 'chooser');
    assert.equal(f.analyticsEvents.at(-1)?.data?.authArm, 'chooser');
    const before = f.analyticsEvents.length;
    f.state.user = { id: BROWSER_USER, primaryEmailAddress: { emailAddress: 'test@example.com' }, createdAt: undefined };
    button(cancel ? /cancel/i : /sign in/i)!.click();
    await attempt;
    assert.ok(f.analyticsEvents.slice(before).every(e => !e.data?.authArm));
    assert.equal(f.signIns.length + f.signUps.length, 0);
    assert.equal(f.bodies.length, cancel ? 0 : 1);
    assert.equal(f.bodies[0]?.authExperiment, undefined);
  });
}

it('keeps sign-in available without assigning an arm when Web Locks are unavailable', async () => {
  const f = await fixture({ browserUser: null });
  Reflect.deleteProperty(window.navigator, 'locks');
  const attempt = f.checkout.startCheckout(proProduct);
  await waitFor(() => !!button(/sign in/i), 'chooser without Web Locks');
  button(/sign in/i)!.click();
  await attempt;
  assert.equal(f.signIns.length, 1);
  assert.equal(browser.localStorage.getItem('wm-checkout-auth-v1'), null);
  assert.ok(f.analyticsEvents.every(e => !e.data?.authArm));
});

it('does not flush a saved arm after sign-in when the tracker loads late', async () => {
  const f = await fixture({ browserUser: null });
  browser.localStorage.setItem('wm-checkout-auth-v1', JSON.stringify({ arm: 'signup', assignedAt: Date.now(), vw: 'phone' }));
  const tracker = Object.getOwnPropertyDescriptor(window, 'umami')!;
  Reflect.deleteProperty(window, 'umami');
  let flush = () => {};
  Object.assign(window, { setInterval: (fn: () => void) => { flush = fn; return 1; }, clearInterval: () => {} });
  await f.checkout.startCheckout(proProduct);
  assert.equal(f.signUps.length, 1);
  f.state.user = { id: BROWSER_USER, primaryEmailAddress: { emailAddress: 'test@example.com' }, createdAt: undefined };
  Object.defineProperty(window, 'umami', tracker);
  flush();
  assert.ok(f.analyticsEvents.some(e => e.event === 'checkout-auth-shown'));
  assert.ok(f.analyticsEvents.every(e => !e.data?.authArm));
});

it('retains the chooser without enrollment if storage contains an expired assignment', async () => {
  const f = await fixture({ browserUser: null });
  const stale = JSON.stringify({ arm: 'signup', assignedAt: Date.now() - 15 * 86400000, vw: 'phone' });
  browser.localStorage.setItem('wm-checkout-auth-v1', stale);
  const attempt = f.checkout.startCheckout(proProduct);
  await waitFor(() => !!button(/cancel/i), 'chooser');
  button(/cancel/i)!.click();
  await attempt;
  assert.equal(f.analyticsEvents.some(e => e.event === 'checkout-auth-assigned'), false);
  assert.equal(browser.localStorage.getItem('wm-checkout-auth-v1'), stale);
  assert.equal(f.bodies.length, 0);
});

it('keeps the control chooser and never attributes a return after opt-out', async () => {
  const f = await fixture({ browserUser: null });
  mock.method(Math, 'random', () => 0.1);
  const attempt = f.checkout.startCheckout(proProduct);
  await waitFor(() => !!document.querySelector('#wm-pro-auth-form-dialog'), 'chooser');
  const buttons = document.querySelectorAll<HTMLButtonElement>('#wm-pro-auth-form-dialog button');
  [...buttons].find(b => /sign in/i.test(b.textContent ?? ''))!.click();
  await attempt;
  assert.equal(f.analyticsEvents.find(e => e.event === 'checkout-auth-choice')?.data?.authArm, 'chooser');
  browser.localStorage.setItem('wm-analytics-opt-out', '1');
  window.location.search = new URL(f.signIns[0]!.forceRedirectUrl!).search;
  f.state.user = { id: BROWSER_USER, primaryEmailAddress: { emailAddress: 'test@example.com' }, createdAt: undefined };
  await f.checkout.tryResumeCheckoutFromUrl();
  assert.equal(f.bodies[0]?.productId, proProduct);
  assert.equal(f.bodies[0]?.authExperiment, undefined);
});

it('does not start checkout for the browser account when the desktop app uses another one', async () => {
  const f = await fixture({ browserUser: BROWSER_USER });
  const attempt = f.checkout.startCheckout('synthetic-product', {
    desktopHandoff: { account: digest(DESKTOP_USER) },
  });
  await waitFor(() => dialog() !== null, 'the account dialog opens');
  assert.deepEqual(f.bodies, [], 'no checkout may be created before the buyer decides');
  assert.ok(dialog(), 'the buyer must be told which account the purchase would upgrade');
  assert.match(dialog()?.textContent ?? '', /b@example\.com/);
  button(/cancel/i)?.click();
  assert.equal(await attempt, false);
  assert.equal(dialog(), null);
  assert.deepEqual(f.bodies, []);
});

it('switches to the desktop account and resumes the same checkout after sign-in', async () => {
  const f = await fixture({ browserUser: BROWSER_USER });
  const attempt = f.checkout.startCheckout('synthetic-product', {
    desktopHandoff: { account: digest(DESKTOP_USER) },
  });
  await waitFor(() => dialog() !== null, 'the account dialog opens');
  button(/switch account/i)?.click();
  assert.equal(await attempt, false);
  assert.equal(f.signOuts(), 1);
  assert.deepEqual(f.navigations, [], 'sign-out must not navigate away from /pro before sign-in opens');
  assert.equal(f.signIns.length, 1);
  assert.deepEqual(f.signUps, [], 'switching to an existing desktop account is a sign-in, not a sign-up');
  const { forceRedirectUrl, signUpForceRedirectUrl } = f.signIns[0]!;
  const resume = new URL(forceRedirectUrl!);
  assert.equal(resume.searchParams.get('wm_checkout_product'), 'synthetic-product');
  assert.equal(resume.searchParams.get('wm_checkout_handoff'), 'desktop');
  assert.equal(resume.searchParams.get('wm_checkout_account'), digest(DESKTOP_USER));
  assert.equal(signUpForceRedirectUrl, forceRedirectUrl, 'a sign-up from that form resumes the same desktop checkout');
  // A sign-up escape from that sign-in still resumes this checkout.
  assert.deepEqual(f.authReturnUrls, [{ afterSignInUrl: forceRedirectUrl, afterSignUpUrl: signUpForceRedirectUrl }]);
  assert.deepEqual(f.bodies, []);
});

it('upgrades the browser account only after the buyer confirms, without the desktop return copy', async () => {
  const f = await fixture({ browserUser: BROWSER_USER });
  const attempt = f.checkout.startCheckout('synthetic-product', {
    desktopHandoff: { account: digest(DESKTOP_USER) },
  });
  await waitFor(() => dialog() !== null, 'the account dialog opens');
  button(/upgrade this account/i)?.click();
  assert.equal(await attempt, true);
  assert.equal(f.bodies.length, 1);
  assert.doesNotMatch(String(f.bodies[0]!.returnUrl), /wm_src=desktop/,
    'the return page must not promise the desktop app will update');
  const saved = JSON.parse(browser.sessionStorage.getItem('wm-last-checkout-attempt')!);
  assert.equal(saved.buyerKey, deriveActivationAccountKey(BROWSER_USER));
  assert.ok(saved.returnId);
  const url = new URL(String(f.bodies[0]!.returnUrl));
  assert.equal(url.searchParams.get('wm_checkout_attempt'), saved.returnId);
  assert.ok(!url.href.includes(BROWSER_USER));
});

it('starts checkout straight away when the browser is signed in to the desktop account', async () => {
  const f = await fixture({ browserUser: DESKTOP_USER });
  assert.equal(await f.checkout.startCheckout('synthetic-product', {
    desktopHandoff: { account: digest(DESKTOP_USER) },
  }), true);
  assert.equal(dialog(), null);
  assert.match(String(f.bodies[0]!.returnUrl), /wm_src=desktop/);
});

it('keeps the old behaviour for a handoff that names no desktop account', async () => {
  const f = await fixture({ browserUser: BROWSER_USER });
  assert.equal(await f.checkout.startCheckout('synthetic-product', { desktopHandoff: {} }), true);
  assert.equal(dialog(), null);
  assert.match(String(f.bodies[0]!.returnUrl), /wm_src=desktop/);
});

it('carries the desktop account through the auth detour of a signed-out browser', async () => {
  const f = await fixture({ browserUser: null });
  const attempt = f.checkout.startCheckout('synthetic-product', {
    desktopHandoff: { account: digest(DESKTOP_USER) },
  });
  await waitFor(() => dialog()?.id === 'wm-pro-auth-form-dialog', 'the sign-up or sign-in chooser opens');
  button(/sign in/i)?.click();
  assert.equal(await attempt, false);
  const resume = new URL(f.signIns[0]!.forceRedirectUrl!);
  assert.equal(resume.searchParams.get('wm_checkout_account'), digest(DESKTOP_USER));
});

it('checks the account again when checkout resumes after a sign-in to the wrong account', async () => {
  const f = await fixture({
    browserUser: BROWSER_USER,
    href: 'https://www.worldmonitor.app/pro?wm_checkout_product=synthetic-product'
      + `&wm_checkout_handoff=desktop&wm_checkout_account=${digest(DESKTOP_USER)}#pricing`,
  });
  const resumed = f.checkout.tryResumeCheckoutFromUrl();
  await waitFor(() => dialog() !== null, 'the account dialog opens');
  assert.deepEqual(f.bodies, []);
  assert.ok(dialog());
  button(/cancel/i)?.click();
  assert.equal(await resumed, false);
});

it('asks again when the browser account changes while the dialog is open', async () => {
  const f = await fixture({ browserUser: BROWSER_USER });
  const attempt = f.checkout.startCheckout('synthetic-product', {
    desktopHandoff: { account: digest(DESKTOP_USER) },
  });
  await waitFor(() => dialog() !== null, 'the account dialog opens');
  f.state.user = { id: 'user_other_c', primaryEmailAddress: { emailAddress: 'c@example.com' } };
  button(/upgrade this account/i)?.click();
  await waitFor(() => /c@example\.com/.test(dialog()?.textContent ?? ''), 'the dialog asks again for the current account');
  assert.deepEqual(f.bodies, [], 'approval for one account must not check out another');
  button(/cancel/i)?.click();
  assert.equal(await attempt, false);
});

it('keeps the desktop handoff on the page after a canceled resume, so a retry checks again', async () => {
  const f = await fixture({
    browserUser: BROWSER_USER,
    href: 'https://www.worldmonitor.app/pro?wm_checkout_product=synthetic-product'
      + `&wm_checkout_handoff=desktop&wm_checkout_account=${digest(DESKTOP_USER)}#pricing`,
  });
  const resumed = f.checkout.tryResumeCheckoutFromUrl();
  await waitFor(() => dialog() !== null, 'the account dialog opens');
  button(/cancel/i)?.click();
  assert.equal(await resumed, false);
  const kept = new URL(f.replacedUrls[0]!, 'https://www.worldmonitor.app');
  assert.equal(kept.searchParams.get('wm_checkout_product'), null);
  assert.equal(kept.searchParams.get('wm_checkout_account'), digest(DESKTOP_USER));
});

it('keeps keyboard focus inside the dialog', async () => {
  const f = await fixture({ browserUser: BROWSER_USER });
  const attempt = f.checkout.startCheckout('synthetic-product', {
    desktopHandoff: { account: digest(DESKTOP_USER) },
  });
  await waitFor(() => dialog() !== null, 'the account dialog opens');
  const buttons = [...document.querySelectorAll('[role="dialog"] button')];
  assert.equal(document.activeElement, buttons.at(-1));
  document.dispatchEvent(new browser.KeyboardEvent('keydown', { key: 'Tab' }));
  assert.equal(document.activeElement, buttons[0], 'Tab from the last button wraps to the first');
  document.dispatchEvent(new browser.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true }));
  assert.equal(document.activeElement, buttons.at(-1), 'Shift+Tab from the first button wraps to the last');
  document.dispatchEvent(new browser.KeyboardEvent('keydown', { key: 'Escape' }));
  assert.equal(await attempt, false);
});

it('asks which account to upgrade when the desktop app could not read its own session', async () => {
  const f = await fixture({ browserUser: BROWSER_USER });
  const attempt = f.checkout.startCheckout('synthetic-product', {
    desktopHandoff: { account: 'unknown' },
  });
  await waitFor(() => dialog() !== null, 'the account dialog opens');
  assert.deepEqual(f.bodies, [], 'no checkout may be created before the buyer confirms');
  assert.match(dialog()?.textContent ?? '', /confirm the account to upgrade/i);
  assert.match(dialog()?.textContent ?? '', /b@example\.com/);
  assert.doesNotMatch(dialog()?.textContent ?? '', /uses a different account/i,
    'an unread desktop session is not known to differ');
  button(/upgrade this account/i)?.click();
  assert.equal(await attempt, true);
  assert.equal(f.bodies.length, 1);
});

it('does not reuse a pending-payment approval after the browser account changes', async () => {
  const f = await fixture({
    browserUser: DESKTOP_USER,
    responses: [Response.json({ error: 'PAYMENT_IN_PROGRESS', pendingPayment: { planKey: 'pro_monthly' } }, { status: 409 })],
  });
  assert.equal(await f.checkout.startCheckout('synthetic-product', {
    desktopHandoff: { account: digest(DESKTOP_USER) },
  }), false);
  const confirm = () => document.getElementById('wm-pro-pending-payment-dialog-confirm') as HTMLButtonElement | null;
  await waitFor(() => confirm() !== null, 'the pending-payment dialog opens');
  f.state.user = { id: BROWSER_USER, primaryEmailAddress: { emailAddress: 'b@example.com' } };
  confirm()?.click();
  await waitFor(() => dialog()?.id === 'wm-pro-desktop-account-dialog', 'the account check runs for the new account');
  assert.equal(f.bodies.length, 1, 'no checkout for the new account before it is confirmed');
  button(/upgrade this account/i)?.click();
  await waitFor(() => f.bodies.length === 2, 'checkout restarts for the confirmed account');
  assert.equal(f.bodies[1]!.bypassPendingGuard, undefined,
    'the new account never approved skipping its own pending-payment guard');
});

for (const action of ['dismiss', 'confirm'] as const) {
  it(`retains the web payment until the buyer chooses how to proceed (${action})`, async () => {
    const f = await fixture({
      browserUser: BROWSER_USER,
      responses: [Response.json({ error: 'PAYMENT_IN_PROGRESS', pendingPayment: { planKey: 'pro_monthly' } }, { status: 409 })],
    });
    const key = 'wm-last-checkout-attempt';
    const original = {
      version: 2, productId: 'original', returnId: 'original-id', buyerKey: deriveActivationAccountKey(BROWSER_USER),
      startedAt: Date.now() - 1000, context: { eventSurface: 'dashboard', origin: { kind: 'dashboard' } },
    };
    browser.sessionStorage.setItem(key, JSON.stringify(original));
    await f.checkout.startCheckout('synthetic-product');
    const choice = document.getElementById(`wm-pro-pending-payment-dialog-${action}`);
    assert.ok(choice);
    const saved = () => JSON.parse(browser.sessionStorage.getItem(key)!);
    assert.deepEqual(saved(), original);
    choice.click();
    if (action === 'dismiss') {
      assert.equal(f.bodies.length, 1);
      assert.deepEqual(saved(), original);
    } else {
      await waitFor(() => f.bodies.length === 2, 'replacement checkout starts');
      assert.equal(f.bodies[1]!.bypassPendingGuard, true);
      assert.notEqual(saved().returnId, original.returnId);
      assert.equal(saved().returnId, new URL(String(f.bodies[1]!.returnUrl)).searchParams.get('wm_checkout_attempt'));
    }
  });
}

it('keeps the pending-payment approval for the account that gave it', async () => {
  const f = await fixture({
    browserUser: DESKTOP_USER,
    responses: [Response.json({ error: 'PAYMENT_IN_PROGRESS', pendingPayment: { planKey: 'pro_monthly' } }, { status: 409 })],
  });
  await f.checkout.startCheckout('synthetic-product', { desktopHandoff: { account: digest(DESKTOP_USER) } });
  const confirm = () => document.getElementById('wm-pro-pending-payment-dialog-confirm') as HTMLButtonElement | null;
  await waitFor(() => confirm() !== null, 'the pending-payment dialog opens');
  confirm()?.click();
  await waitFor(() => f.bodies.length === 2, 'checkout retries');
  assert.equal(f.bodies[1]!.bypassPendingGuard, true);
});

it('checks the account again when another tab switches it while checkout fetches its token', async () => {
  let switched = false;
  const f = await fixture({
    browserUser: DESKTOP_USER,
    onGetToken: (state) => {
      if (switched) return;
      switched = true;
      state.user = { id: BROWSER_USER, primaryEmailAddress: { emailAddress: 'b@example.com' } };
    },
  });
  assert.equal(await f.checkout.startCheckout('synthetic-product', {
    desktopHandoff: { account: digest(DESKTOP_USER) },
  }), false);
  await waitFor(() => dialog() !== null, 'the account dialog opens for the new account');
  assert.deepEqual(f.bodies, [], 'the new account token must not create the desktop checkout');
  button(/upgrade this account/i)?.click();
  await waitFor(() => f.bodies.length === 1, 'checkout continues once the new account is confirmed');
  assert.doesNotMatch(String(f.bodies[0]!.returnUrl), /wm_src=desktop/);
});

for (const [name, createdAt, expected] of [
  ['an account created a minute ago', new Date(Date.now() - 60_000), true],
  ['an account created a day ago', new Date(Date.now() - 86_400_000), false],
  ['an account with no creation time', undefined, false],
] as const) {
  it(`marks the resumed checkout newAccount:${expected} for ${name}`, async () => {
    const f = await fixture({
      browserUser: BROWSER_USER,
      createdAt,
      href: 'https://www.worldmonitor.app/pro?wm_checkout_product=synthetic-product#pricing',
    });
    assert.equal(await f.checkout.tryResumeCheckoutFromUrl(), true);
    const resume = f.analyticsEvents.find((item) => item.event === 'checkout-start');
    assert.equal(resume?.data?.surface, 'pro-resume');
    assert.equal(resume?.data?.newAccount, expected);
  });
}
